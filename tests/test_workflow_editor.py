import copy
import json

import pytest

from tool.server import workflow_defaults, workflow_templates, inference_runtime
from tool.server.inference_models import get_inference_model
from tool.server.test_models import get_test_model


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(workflow_templates, "inference_workflows_root", lambda: tmp_path / "workflows")
    return tmp_path / "workflows"


def fields(details):
    assert "error" not in details, details
    return {f["id"]: f["value"] for f in details["fields"]}


def test_catalog_includes_only_shared_registered_workflows(local):
    catalog = workflow_defaults.catalog()
    assert len(catalog) == 6
    assert len({e["id"] for e in catalog}) == 6
    assert not any("single_api" in e["id"] for e in catalog)
    assert sum("Pika HD" in e["label"] for e in catalog) == 1
    assert sum("Pika Flex" in e["label"] for e in catalog) == 1
    for entry in catalog:
        assert entry["modelId"] in ("minimax_h3", "krea2_raw")
        data = workflow_defaults.details(entry["id"])
        assert data["kind"] == "factory"
        assert fields(data)
    krea = next(e for e in catalog if "krea2" in e["id"])
    assert krea["modelId"] == "krea2_raw"
    assert not local.exists()


@pytest.mark.parametrize("test_surface", [False, True])
def test_editing_reads_and_changes_executable_graph_without_touching_task_inputs(local, test_surface):
    model = (get_test_model if test_surface else get_inference_model)("minimax_h3")
    workflow_id = "classic"
    original = model.load_template("classic")
    details = workflow_defaults.details(workflow_id)
    values = fields(details)
    assert values["127.unet_name"] == original["127"]["inputs"]["unet_name"]
    assert values["124.steps"] == original["124"]["inputs"]["steps"]
    lora_name = "148.lora_name"
    lora_strength = "148.strength_model"
    assert lora_name in values and lora_strength in values
    assert "148.lora_name" in values
    assert not any(key.startswith(("146.", "129.", "133.", "115.")) for key in values)

    edited = workflow_defaults.save(workflow_id, details["revision"], {
        "127.unet_name": "unpruned.safetensors",
        "124.steps": 12,
        lora_name: "new_acceleration.safetensors",
        lora_strength: 0.7,
    }, name="My Classic")
    assert edited["kind"] == "custom"
    mode_id = edited["id"]
    assert fields(edited)["127.unet_name"] == "unpruned.safetensors"
    expected = copy.deepcopy(original)
    expected["127"]["inputs"]["unet_name"] = "unpruned.safetensors"
    expected["124"]["inputs"]["steps"] = 12
    expected["148"]["inputs"].update(lora_name="new_acceleration.safetensors", strength_model=0.7)
    assert get_inference_model("minimax_h3").load_template(mode_id) == get_test_model("minimax_h3").load_template(mode_id) == expected
    assert json.loads((local / mode_id / "workflow.json").read_text()) == expected
    assert model.load_template("classic", packaged=True) == original
    assert workflow_defaults.delete(mode_id) == {"deleted": mode_id}
    assert model.load_template("classic") == original
    assert not (local / mode_id).exists()


def test_save_preserves_manual_edits_and_rejects_stale_ui(local):
    model = get_inference_model("krea2_raw")
    workflow_id = "krea2"
    initial = workflow_defaults.details(workflow_id)
    graph = model.load_template()
    graph["265"]["inputs"]["eta"] = 0.9
    graph["265"]["_meta"]["title"] = "Custom"
    created = workflow_defaults.save(workflow_id, initial["revision"], {}, name="My Krea")
    workflow_id = created["id"]
    initial = created
    path = local / workflow_id / "workflow.json"
    path.write_text(json.dumps(graph))
    with pytest.raises(ValueError, match="changed since"):
        workflow_defaults.save(workflow_id, initial["revision"], {"265.steps": 7})
    details = workflow_defaults.details(workflow_id)
    assert "334.lora_name" not in fields(details)
    assert {"265.steps", "274.steps", "315.lora_1.lora", "315.lora_2.lora"}.issubset(fields(details))
    workflow_defaults.save(workflow_id, details["revision"], {"265.steps": 7, "315.lora_2.on": False})
    graph["265"]["inputs"]["steps"] = 7
    graph["315"]["inputs"]["lora_2"]["on"] = False
    assert model.load_template(workflow_id) == get_test_model("krea2_raw").load_template(workflow_id) == graph


@pytest.mark.parametrize("changes", [
    {"146.wildcard_text": "not editable"},
    {"148.strength_model": float("inf")},
])
def test_unrepresentable_changes_do_not_create_override(local, changes):
    details = workflow_defaults.details("classic")
    with pytest.raises(ValueError):
        workflow_defaults.save("classic", details["revision"], changes, name="Broken")
    assert not local.exists()


@pytest.mark.parametrize("changes", [
    {"124.steps": 0}, {"124.steps": 2.5}, {"124.steps": "8"},
    {"124.denoise": 1.1}, {"127.unet_name": ""}, {"124.steps": None},
])
def test_invalid_form_values_are_editable_with_warning(local, changes):
    details = workflow_defaults.details("classic")
    draft = workflow_defaults.preview("classic", changes, details["json"], details["bindings"])
    assert "error" in draft
    key, value = next(iter(changes.items()))
    node, field = key.split(".")
    assert json.loads(draft["json"])[node]["inputs"][field] == value
    saved = workflow_defaults.save("classic", details["revision"], {}, draft["json"], draft["bindings"], name="Broken")
    assert saved["error"]
    assert json.loads(saved["json"])[node]["inputs"][field] == value


def test_manual_sigmas_and_corrupt_override_reset(local):
    model = get_inference_model("minimax_h3")
    workflow_id = "pika"
    factory = workflow_defaults.details(workflow_id)
    assert fields(factory)["124.steps"] == 8
    assert fields(factory)["148.strength_clip"] == 1.0
    graph = json.loads(factory["json"])
    graph["124"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "1, 0"}}
    details = workflow_defaults.save(workflow_id, factory["revision"], {}, json.dumps(graph), name="Manual Pika")
    workflow_id = details["id"]
    assert "124.sigmas" in fields(details)
    assert "124.steps" not in fields(details)
    for bad in ("1, huh, 0", "1", "1, nan, 0"):
        assert workflow_defaults.preview(workflow_id, {"124.sigmas": bad}, details["json"])["error"]
    workflow_defaults.save(workflow_id, details["revision"], {"124.sigmas": "1, 0.5, 0"})
    assert model.load_template(workflow_id)["124"]["inputs"]["sigmas"] == "1, 0.5, 0"
    (local / workflow_id / "workflow.json").write_text("broken JSON")
    broken = workflow_defaults.details(workflow_id)
    assert broken["kind"] == "custom" and broken["error"] and not broken["fields"]
    assert workflow_defaults.delete(workflow_id)["deleted"] == workflow_id
    assert fields(workflow_defaults.details("pika")) == fields(factory)


def test_comfyui_choices_are_on_demand_and_use_existing_metadata(local, monkeypatch):
    calls = []
    monkeypatch.setattr(inference_runtime, "available_names", lambda *args: calls.append(args) or ["new.safetensors"])
    workflow_id = "classic"
    workflow_defaults.details(workflow_id)
    assert not calls
    assert workflow_defaults.choices(workflow_id, "LoraLoader", "lora_name") == ["new.safetensors"]
    assert calls[0][:2] == ("LoraLoader", "lora_name")
    with pytest.raises(ValueError):
        workflow_defaults.choices(workflow_id, "LoraLoader", "strength_model")
    with pytest.raises(ValueError):
        workflow_defaults.delete("../config.json")


def test_workflow_routes_round_trip(local):
    from tool.server.app import app
    client = app.test_client()
    entries = client.get("/app/workflows").get_json()["workflows"]
    url = "/app/workflows/" + entries[0]["id"]
    detail = client.get(url).get_json()
    response = client.post(url, json={"action": "save", "revision": detail["revision"], "changes": {"124.steps": 9}, "name": "Custom Classic"})
    assert response.status_code == 200
    assert fields(response.get_json())["124.steps"] == 9
    custom_url = "/app/workflows/" + response.get_json()["id"]
    assert client.post(custom_url, json={"action": "save", "revision": detail["revision"], "changes": {"124.steps": 10}}).status_code == 400
    assert client.post(custom_url, json={"action": "delete"}).get_json()["deleted"] == response.get_json()["id"]
    assert client.get("/app/workflows/not-a-workflow.json").status_code == 400

@pytest.mark.parametrize("node,input_name", [
    ("KSamplerSelect", "sampler_name"), ("BasicScheduler", "scheduler"),
    ("UNETLoader", "unet_name"), ("LoraLoader", "lora_name"),
])
@pytest.mark.parametrize("spec", [
    [["first", "second"], {}],
    ["COMBO", {"options": ["first", "second"]}],
])
def test_comfyui_choices_read_both_combo_formats(monkeypatch, node, input_name, spec):
    def object_info(url, timeout):
        assert url.endswith("/object_info/" + node)
        return {node: {"input": {"required": {input_name: spec}}}}
    monkeypatch.setattr(inference_runtime, "_read_json_response", object_info)
    assert inference_runtime.available_names(node, input_name, "Choice") == ["first", "second"]


@pytest.mark.parametrize("spec", [
    ["COMBO", {}], ["COMBO", {"options": []}], ["STRING", {"options": ["no"]}],
])
def test_unavailable_comfyui_choices_report_failure(monkeypatch, spec):
    monkeypatch.setattr(inference_runtime, "_read_json_response", lambda *a, **kw: {
        "KSamplerSelect": {"input": {"required": {"sampler_name": spec}}}
    })
    with pytest.raises(RuntimeError, match="KSamplerSelect"):
        inference_runtime.available_names("KSamplerSelect", "sampler_name", "Sampler")


def test_json_and_form_share_an_unsaved_draft_and_atomic_save(local):
    model = get_inference_model("minimax_h3")
    workflow_id = "classic"
    from tool.server.app import app
    client = app.test_client()
    url = "/app/workflows/" + workflow_id
    initial = client.get(url).get_json()
    original = model.load_template("classic")
    assert json.loads(initial["json"]) == original
    # Form -> raw JSON without a disk write.
    draft = client.post(url, json={"action": "preview", "json": initial["json"],
                                   "changes": {"124.steps": 11}}).get_json()
    graph = json.loads(draft["json"])
    assert graph["124"]["inputs"]["steps"] == 11
    assert not local.exists()
    # Raw JSON -> form, including an unexposed input and a large native seed.
    graph["127"]["inputs"]["unet_name"] = "new.safetensors"
    graph["129"]["inputs"]["noise_seed"] = 18446744073709551615
    draft = client.post(url, json={"action": "preview", "json": json.dumps(graph), "changes": {}}).get_json()
    assert fields(draft)["127.unet_name"] == "new.safetensors"
    assert not local.exists()
    saved = client.post(url, json={"action": "save", "revision": initial["revision"],
                                   "json": draft["json"], "changes": {"124.steps": 12}, "name": "Edited"})
    assert saved.status_code == 200
    graph["124"]["inputs"]["steps"] = 12
    custom_id = saved.get_json()["id"]
    assert model.load_template(custom_id) == graph
    assert json.loads(saved.get_json()["json"]) == graph
    assert model.load_template("classic", packaged=True) == original
    # Stale raw edits are protected by the same revision check.
    custom_url = "/app/workflows/" + custom_id
    assert client.post(custom_url, json={"action": "save", "revision": initial["revision"],
                                  "json": initial["json"], "changes": {}}).status_code == 400
    assert client.post(custom_url, json={"action": "delete"}).get_json()["deleted"] == custom_id
    assert model.load_template("classic") == original


@pytest.mark.parametrize("bad_json", ["{", "[]", '{"nodes": []}', '{"1": {"class_type": "Foo", "inputs": {}}}'])
def test_invalid_raw_json_is_editable_and_only_objects_can_be_saved(local, bad_json):
    initial = workflow_defaults.details("classic")
    saved = workflow_defaults.save("classic", initial["revision"], {"124.steps": 9}, name="Custom")
    workflow_id = saved["id"]
    path = local / workflow_id / "workflow.json"
    before = path.read_bytes()
    draft = workflow_defaults.preview(workflow_id, {}, bad_json)
    assert draft["error"] and draft["json"] == bad_json and draft["bindings"] == saved["bindings"]
    if bad_json in ("{", "[]"):
        with pytest.raises(ValueError):
            workflow_defaults.save(workflow_id, saved["revision"], {}, bad_json)
        assert path.read_bytes() == before
    else:
        broken = workflow_defaults.save(workflow_id, saved["revision"], {}, bad_json)
        assert broken["error"]
        assert workflow_id not in {m["id"] for m in workflow_templates.mode_options("minimax_h3")}
        saved = broken
    # Repair even raw invalid JSON introduced outside WebCap.
    path.write_text("{")
    broken = workflow_defaults.details(workflow_id)
    assert broken["json"] == "{" and broken["bindings"] and broken["error"]
    repaired = workflow_defaults.save(workflow_id, broken["revision"], {}, initial["json"])
    assert "error" not in repaired
    assert workflow_id in {m["id"] for m in workflow_templates.mode_options("minimax_h3")}


def test_graph_and_bindings_can_be_changed_in_either_order_and_repaired(local):
    initial = workflow_defaults.details("classic")
    saved = workflow_defaults.save("classic", initial["revision"], {}, name="Custom")
    mode = saved["id"]
    graph, bindings = json.loads(saved["json"]), json.loads(saved["bindings"])
    graph["999"] = graph.pop("141")
    draft = workflow_defaults.preview(mode, {}, json.dumps(graph), saved["bindings"])
    assert draft["error"] and draft["json"] == json.dumps(graph)
    bindings["nodes"]["output"] = "999"
    corrected = workflow_defaults.preview(mode, {}, draft["json"], json.dumps(bindings))
    assert "error" not in corrected
    # Save a missing binding as a repairable custom mode.
    del bindings["nodes"]["prompt"]
    broken = workflow_defaults.save(mode, saved["revision"], {}, draft["json"], json.dumps(bindings))
    assert broken["error"] and broken["label"] == saved["label"]
    assert mode not in {m["id"] for m in workflow_templates.mode_options("minimax_h3")}
    assert workflow_defaults.details(mode)["bindings"] == broken["bindings"]
    with pytest.raises(ValueError, match="Missing WebCap binding: prompt"):
        get_inference_model("minimax_h3").load_template(mode)
    repaired = workflow_defaults.save(mode, broken["revision"], {}, corrected["json"], corrected["bindings"])
    assert "error" not in repaired
    assert get_inference_model("minimax_h3").load_template(mode).definition["nodes"]["output"] == "999"


def test_metadata_choices_for_draft_node_source(local, monkeypatch):
    monkeypatch.setattr(inference_runtime, "available_names", lambda node, name, label: [node + "." + name])
    from tool.server.app import app
    client = app.test_client()
    url = "/app/workflows/" + "classic"
    assert client.get(url + "?node=KSamplerSelect&input=sampler_name").get_json() == {
        "choices": ["KSamplerSelect.sampler_name"]
    }
    assert client.get(url + "?node=KSamplerSelect&input=unknown").status_code == 400
    assert not local.exists()


def test_former_test_override_remains_intact_and_visible(local):
    model = get_test_model("minimax_h3")
    local.mkdir()
    old_path = local / model.LEGACY_WORKFLOW_FILES["classic"]
    old_path.write_text("former Test override")
    workflow_id = "classic"
    initial = workflow_defaults.details(workflow_id)
    assert initial["kind"] == "factory"
    factory = get_inference_model("minimax_h3").load_template("classic")
    assert model.load_template("classic") == factory
    custom = workflow_defaults.save(workflow_id, initial["revision"], {"124.steps": 12}, name="Local Test")
    assert model.load_template(custom["id"])["124"]["inputs"]["steps"] == 12
    workflow_defaults.delete(custom["id"])
    assert old_path.read_text() == "former Test override"
    assert model.load_template("classic") == factory


def test_flex_override_is_independent_of_pika_hd(local):
    model = get_inference_model("minimax_h3")
    test = get_test_model("minimax_h3")
    hd = model.load_template("pika")
    original = model.load_template("pika_flex")
    workflow_id = "pika_flex"
    data = workflow_defaults.details(workflow_id)
    assert "previousTestOverride" not in data
    assert fields(data)["164.strength_model"] == 1
    assert fields(data)["124.sigmas"] == original["124"]["inputs"]["sigmas"]
    updated = workflow_defaults.save(workflow_id, data["revision"], {"164.strength_model": 0.8}, name="Custom Flex")
    assert updated["kind"] == "custom"
    mode_id = updated["id"]
    assert model.load_template(mode_id) == test.load_template(mode_id)
    assert model.load_template(mode_id)["164"]["inputs"]["strength_model"] == 0.8
    assert model.load_template("pika") == test.load_template("pika") == hd
    assert workflow_defaults.delete(mode_id)["deleted"] == mode_id
    assert model.load_template("pika_flex") == original
