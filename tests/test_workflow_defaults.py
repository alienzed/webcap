import copy
import json
from pathlib import Path

import pytest

from tool.server import epoch_test_bench, generate_generation, inference_runtime, storyboard_generation, workflow_templates
from tool.server.inference_models import get_inference_model
from tool.server.test_models import get_test_model


@pytest.fixture
def local_workflows(tmp_path, monkeypatch):
    local = tmp_path / "inference-workflows"
    local.mkdir()
    monkeypatch.setattr(workflow_templates, "inference_workflows_root", lambda: local)
    return local


@pytest.mark.parametrize("get_model", [get_inference_model, get_test_model])
@pytest.mark.parametrize("mode", ["classic", "turbo", "lightx2v", "quality", "pika", "pika_flex"])
def test_shipped_h3_workflow_is_unchanged_without_local_copy(get_model, mode, local_workflows):
    model = get_model("minimax_h3")
    assert model.load_template(mode) == json.loads(model.template_path(mode).read_text(encoding="utf-8"))


def write_override(local, model, graph, mode=None):
    path = local / model.template_path(mode).name
    path.write_text(json.dumps(graph), encoding="utf-8")
    return path


@pytest.mark.parametrize("get_model,profile,mode", [
    (get_inference_model, "minimax_h3", "classic"),
    (get_test_model, "minimax_h3", "classic"),
    (get_inference_model, "krea2_raw", None),
    (get_test_model, "krea2_raw", None),
])
def test_local_copy_is_authoritative_and_invalid_copy_fails(get_model, profile, mode, local_workflows):
    model = get_model(profile)
    shipped = model.load_template(mode)
    modified = copy.deepcopy(shipped)
    asset_id = "127" if profile == "minimax_h3" else "316"
    modified[asset_id]["inputs"]["unet_name"] = "another-model.safetensors"
    path = write_override(local_workflows, model, modified, mode)
    local_mode = shipped.definition["id"] + "-local"
    assert model.load_template(local_mode) == modified
    assert model.load_template(mode) == shipped
    assert model.load_template(mode, packaged=True) == shipped
    path.write_text("not JSON", encoding="utf-8")
    with pytest.raises(ValueError, match=path.name):
        model.load_template(local_mode)
    path.write_text(json.dumps({"nodes": []}), encoding="utf-8")
    with pytest.raises(ValueError, match="API-format"):
        model.load_template(local_mode)
    del modified["146" if profile == "minimax_h3" else "332"]
    path.write_text(json.dumps(modified), encoding="utf-8")
    with pytest.raises(ValueError, match="missing WebCap binding"):
        model.load_template(local_mode)
    path.unlink()
    assert model.load_template(mode) == shipped


def test_concurrent_reset_reads_factory_instead_of_missing_override(local_workflows, monkeypatch):
    model = get_inference_model("minimax_h3")
    factory = model.load_template("classic")
    override = copy.deepcopy(factory)
    override["124"]["inputs"]["steps"] = 10
    path = write_override(local_workflows, model, override, "classic")
    read_text = type(path).read_text

    def reset_before_open(candidate, *args, **kwargs):
        if candidate == path:
            candidate.unlink()
        return read_text(candidate, *args, **kwargs)

    monkeypatch.setattr(type(path), "read_text", reset_before_open)
    assert model.load_template("classic") == factory


def test_unreadable_override_does_not_fall_back(local_workflows, monkeypatch):
    model = get_inference_model("minimax_h3")
    override = write_override(local_workflows, model, model.load_template("classic"), "classic")
    read_text = type(override).read_text

    def deny_override(candidate, *args, **kwargs):
        if candidate == override:
            raise PermissionError("Access denied")
        return read_text(candidate, *args, **kwargs)

    monkeypatch.setattr(type(override), "read_text", deny_override)
    with pytest.raises(ValueError, match="Access denied"):
        model.load_template("classic-local")


def edit_h3_defaults(template):
    template["127"]["inputs"]["unet_name"] = "unpruned.safetensors"
    template["148"]["inputs"].update(lora_name="acceleration.safetensors", strength_model=0.75)
    template["124"]["inputs"].update(steps=11, scheduler="simple")
    template["123"]["inputs"]["sampler_name"] = "er_sde"
    return template


@pytest.fixture
def mocked_runtime(monkeypatch):
    submitted = []
    monkeypatch.setattr(inference_runtime, "available_names", lambda *_: [])
    monkeypatch.setattr(inference_runtime, "resolve_name", lambda name, *_: name)
    monkeypatch.setattr(inference_runtime, "queue_managed_workflow", lambda job, graph: submitted.append(copy.deepcopy(graph)) or "provider-id")
    def wait(_provider, _job, find):
        graph = submitted[-1]
        from tool.server.workflow_templates import node_id
        profile = "minimax_h3" if any(n["class_type"] == "VHS_VideoCombine" for n in graph.values()) else "krea2_raw"
        output = node_id(graph, "output", profile)
        filename = "render.mp4" if profile == "minimax_h3" else "render.png"
        ref = find({"preview": {"files": [{"filename": "preview" + Path(filename).suffix}]},
                    output: {"files": [{"filename": filename}]}})
        assert ref["filename"] == filename
        return ref
    monkeypatch.setattr(inference_runtime, "wait_for_output", wait)
    monkeypatch.setattr(inference_runtime, "download_output", lambda *_: b"video")
    monkeypatch.setattr(inference_runtime, "cleanup_saved_output", lambda *_: None)
    monkeypatch.setattr(inference_runtime, "cleanup_uploaded_inputs", lambda *_, **__: None)
    monkeypatch.setattr(inference_runtime, "resolve_wildcard_prompt", lambda *_: "A red ball.")
    return submitted


@pytest.mark.parametrize("surface", ["generate", "studio"])
def test_rendering_uses_frozen_local_graph_and_captures_effective_graph(surface, local_workflows, mocked_runtime, monkeypatch):
    model = get_inference_model("minimax_h3")
    edited = edit_h3_defaults(model.load_template("classic"))
    path = write_override(local_workflows, model, edited, "classic")
    loras = [{"name": "subject.safetensors", "strength": 0.5}, {"name": "style.safetensors", "strength": 0.8}]
    prompt = "A {red|blue} ball."
    settings = {"samplingMode": "classic-local", "seed": 13, "duration": 6, "aspectRatio": "4:3 (Standard)", "megapixels": 0.2}
    if surface == "generate":
        request = generate_generation.prepare_request({"modelId": model.PROFILE_ID, "prompt": prompt, "settings": settings, "loras": loras})
    else:
        request = storyboard_generation._storyboard_request({**settings, "prompt": prompt, "loras": loras})
    # Further edits cannot change the pending job or resolve through the current file.
    path.write_text("invalid future edit", encoding="utf-8")
    captured = {}
    if surface == "generate":
        monkeypatch.setattr(generate_generation, "persist_result", lambda job, data, *_: captured.update(data))
        generate_generation.execute("job", request)
        assert captured["resolvedPrompt"] == "A red ball."
    else:
        monkeypatch.setattr(storyboard_generation, "execution_update_job", lambda *_, **__: None)
        def persist(*_, **kwargs):
            captured.update(kwargs["generated_provenance"])
            return {}, {"id": "take"}
        monkeypatch.setattr(storyboard_generation, "add_take_upload", persist)
        storyboard_generation.execute_inference("job", request, {"storyId": "story", "sceneId": "scene"})

    assert len(mocked_runtime) == 1
    graph = mocked_runtime[0]
    assert graph["127"]["inputs"]["unet_name"] == "unpruned.safetensors"
    assert graph["148"]["inputs"]["lora_name"] == "acceleration.safetensors"
    assert graph["148"]["inputs"]["strength_model"] == 0.75
    assert graph["124"]["inputs"]["steps"] == 11
    assert graph["146"]["inputs"]["wildcard_text"] == prompt
    assert graph["138"]["inputs"]["lora_1"]["lora"] == "subject.safetensors"
    assert graph["138"]["inputs"]["lora_2"]["lora"] == "style.safetensors"
    assert captured["effectiveWorkflow"] == graph
    assert (captured["workflow"] if surface == "generate" else captured["workflowTemplate"]) == edited
    assert captured["submittedSampling"]["steps"] == 11
    assert captured["submittedSampling"]["turboStrength"] == 0.75
    assert {item["name"]: item["role"] for item in captured["submittedSampling"]["loras"]} == {
        "acceleration.safetensors": "workflow", "subject.safetensors": "content", "style.safetensors": "content"
    }


@pytest.mark.parametrize("legacy", [False, True])
def test_test_session_uses_frozen_recipe_preserving_its_binding_contract(tmp_path, local_workflows, mocked_runtime, monkeypatch, legacy):
    model = get_test_model("minimax_h3")
    edited = edit_h3_defaults(model.load_template("classic"))
    path = write_override(local_workflows, model, edited, "classic")
    candidate = tmp_path / "candidate.safetensors"
    candidate.write_bytes(b"candidate")
    monkeypatch.setattr(epoch_test_bench, "_selected_lora_files_for_set", lambda *_, **__: [candidate])
    monkeypatch.setattr(epoch_test_bench, "_staged_loras_for_set", lambda *_: [candidate])
    monkeypatch.setattr(epoch_test_bench, "_resolve_staged_test_lora", lambda *_: candidate.name)
    monkeypatch.setattr(epoch_test_bench, "resolve_test_wildcards", lambda *_: ("A red ball.", []))
    settings = {"samplingMode": "classic" if legacy else "classic-local", "seed": 13}
    request, _, _ = epoch_test_bench._new_inference_request(tmp_path, "A {red|blue} ball.", settings=settings)
    assert request["workflowBindingsVersion"] == 3
    if legacy:
        # Simulate a real queued snapshot created before the consolidation.
        old_file = Path(__file__).parent / "fixtures" / "comfyui" / "minimax_h3_test_classic_api.json"
        old_graph = json.loads(old_file.read_text())
        old_graph["127"]["inputs"]["unet_name"] = "unpruned.safetensors"
        old_graph["138"]["inputs"]["lora_1"].update(lora="acceleration.safetensors", strength=0.75)
        old_graph["124"]["inputs"].update(steps=11, scheduler="simple")
        old_graph["123"]["inputs"]["sampler_name"] = "er_sde"
        request["workflow"] = old_graph
        request.update(epoch_test_bench._workflow_evidence(model, old_graph, "classic"))
        request["workflowFile"] = old_file.name
        request["workflowBindingsVersion"] = 1
        for key in ("workflowBindings", "workflowLabel", "workflowBindingsSha256"):
            request.pop(key, None)
    path.write_text("invalid future edit", encoding="utf-8")
    session = tmp_path / "session"
    session.mkdir()
    monkeypatch.setattr(epoch_test_bench, "_session_directory", lambda *_: session)
    monkeypatch.setattr(epoch_test_bench, "_session_result_folder", lambda *_: "session")
    monkeypatch.setattr(epoch_test_bench, "execution_update_job", lambda *_, **__: None)
    monkeypatch.setattr(epoch_test_bench, "_candidate_output_prefix", lambda *_: "test/render")
    monkeypatch.setattr(epoch_test_bench, "_move_saved_output", lambda ref, destination, **_: destination.write_bytes(b"video"))
    monkeypatch.setattr(epoch_test_bench, "_queue_test_auto_vl", lambda *_: None)
    monkeypatch.setattr(epoch_test_bench, "_staged_lora_provenance", lambda *_: {})
    context = {"sessionId": "session", "candidateKind": "lora", "candidateFile": candidate.name, "candidateStrength": 0.9}
    epoch_test_bench.execute_inference("job", request, context)
    result = epoch_test_bench._read_status(session)["results"][0]
    graph = mocked_runtime[0]
    assert graph["127"]["inputs"]["unet_name"] == "unpruned.safetensors"
    assert graph["138"]["inputs"]["model"] == ["148", 0]
    if legacy:
        assert graph["148"]["inputs"]["lora_name"] == candidate.name
        assert graph["148"]["inputs"]["strength_model"] == 0.9
        assert graph["148"]["inputs"]["strength_clip"] == 1.0
        assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": "acceleration.safetensors", "strength": 0.75}
    else:
        assert graph["148"]["inputs"]["lora_name"] == "acceleration.safetensors"
        assert graph["148"]["inputs"]["strength_model"] == 0.75
        assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": candidate.name, "strength": 0.9}
    assert graph["146"]["inputs"]["populated_text"] == "A red ball."
    assert result["effectiveWorkflow"] == graph
    assert result["samplingSteps"] == 11
    assert result["submittedSampling"]["turboStrength"] == 0.75
    content = next(item for item in result["submittedSampling"]["loras"] if item["role"] == "content")
    assert content["strength"] == 0.9
    assert content["strengthClip"] == (1.0 if legacy else 0.9)
    assert {item["name"]: item["role"] for item in result["submittedSampling"]["loras"]} == {
        candidate.name: "content", "acceleration.safetensors": "workflow"
    }


def test_old_pending_generate_and_studio_requests_use_packaged_recipe(local_workflows):
    model = get_inference_model("minimax_h3")
    original = model.load_template("classic")
    changed = edit_h3_defaults(copy.deepcopy(original))
    write_override(local_workflows, model, changed, "classic")
    old_request = {"settings": {"samplingMode": "classic"}}
    assert workflow_templates.frozen_workflow(model, old_request) == original


def test_regenerating_take_uses_its_recorded_template_not_current_local_default(local_workflows, monkeypatch):
    from tool.server import inference_runner

    model = get_inference_model("minimax_h3")
    original = edit_h3_defaults(model.load_template("classic"))
    path = write_override(local_workflows, model, original, "classic")
    path.write_text("invalid later edit", encoding="utf-8")
    take = {
        "generated": True,
        "workflowProfile": "minimax_h3_inference_v1",
        "workflowTemplate": original,
        "sourcePrompt": "A ball.",
        "durationSeconds": 6,
        "seed": 13,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "samplingMode": "classic",
    }
    monkeypatch.setattr(storyboard_generation, "reconcile_startup", lambda: None)
    monkeypatch.setattr(storyboard_generation, "load_story", lambda *_: {"scenes": {"scene": {"takes": {"take": take}}}})
    captured = {}
    def enqueue(request, *_args, **_kwargs):
        captured.update(request)
        return {"jobId": "job"}
    monkeypatch.setattr(inference_runner, "enqueue_storyboard", enqueue)
    monkeypatch.setattr(storyboard_generation, "generation_status", lambda job_id: {"jobId": job_id})
    storyboard_generation.regenerate_take("story", "scene", "take")
    assert captured["workflow"] == original


@pytest.mark.parametrize("get_model", [get_inference_model, get_test_model])
def test_invalid_configured_fixed_asset_is_not_replaced(get_model, local_workflows):
    model = get_model("minimax_h3")
    template = edit_h3_defaults(model.load_template("classic"))
    def names(node, field, _label):
        records = {
            ("UNETLoader", "unet_name"): ["unpruned.safetensors"],
            ("CLIPLoader", "clip_name"): [template["128"]["inputs"]["clip_name"]],
            ("VAELoader", "vae_name"): [template["119"]["inputs"]["vae_name"], template["120"]["inputs"]["vae_name"]],
            ("LoraLoader", "lora_name"): ["a/acceleration.safetensors", "b/acceleration.safetensors"],
        }
        return records[node, field]
    graph = model.resolve_assets(template, names, inference_runtime.resolve_name)
    assert graph["148"]["inputs"]["lora_name"] == template["148"]["inputs"]["lora_name"]


def test_pika_flex_test_session_freezes_and_executes_shared_recipe(tmp_path, local_workflows, mocked_runtime, monkeypatch):
    model = get_test_model("minimax_h3")
    mode = "pika_flex"
    candidate = tmp_path / "candidate.safetensors"
    candidate.write_bytes(b"candidate")
    monkeypatch.setattr(epoch_test_bench, "_selected_lora_files_for_set", lambda *_, **__: [candidate])
    monkeypatch.setattr(epoch_test_bench, "_staged_loras_for_set", lambda *_: [candidate])
    monkeypatch.setattr(epoch_test_bench, "_resolve_staged_test_lora", lambda *_: candidate.name)
    monkeypatch.setattr(epoch_test_bench, "resolve_test_wildcards", lambda *_: ("A red ball.", []))
    request, _, _ = epoch_test_bench._new_inference_request(
        tmp_path, "A {red|blue} ball.", settings={"samplingMode": mode, "seed": 13})
    assert request["workflowBindingsVersion"] == 3
    assert request["workflowFile"] == model.template_path(mode).name
    assert request["workflow"] == get_inference_model("minimax_h3").load_template(mode)
    # The frozen request stays authoritative even after the local file changes.
    (local_workflows / request["workflowFile"]).write_text("invalid future edit")
    session = tmp_path / "session"
    session.mkdir()
    monkeypatch.setattr(epoch_test_bench, "_session_directory", lambda *_: session)
    monkeypatch.setattr(epoch_test_bench, "_session_result_folder", lambda *_: "session")
    monkeypatch.setattr(epoch_test_bench, "execution_update_job", lambda *_, **__: None)
    monkeypatch.setattr(epoch_test_bench, "_candidate_output_prefix", lambda *_: "test/render")
    monkeypatch.setattr(epoch_test_bench, "_move_saved_output", lambda ref, destination, **_: destination.write_bytes(b"video"))
    monkeypatch.setattr(epoch_test_bench, "_queue_test_auto_vl", lambda *_: None)
    monkeypatch.setattr(epoch_test_bench, "_staged_lora_provenance", lambda *_: {})
    context = {"sessionId": "session", "candidateKind": "lora", "candidateFile": candidate.name, "candidateStrength": 0.9}
    epoch_test_bench.execute_inference("job", request, context)
    result = epoch_test_bench._read_status(session)["results"][0]
    assert len(mocked_runtime) == 1
    graph = mocked_runtime[0]
    assert result["effectiveWorkflow"] == graph
    assert graph["138"]["inputs"]["lora_1"]["lora"] == candidate.name
    assert graph["164"]["inputs"]["model"] == ["138", 0]
    assert graph["126"]["inputs"]["model"] == ["164", 0]
    assert graph["146"]["inputs"]["populated_text"] == "A red ball."
    assert result["submittedSampling"]["mode"] == mode
    assert result["submittedSampling"]["steps"] == 6
    assert result["submittedSampling"]["scheduler"] == "manual"
    assert result["submittedSampling"]["sampler"] == "lcm"
    assert result["submittedSampling"]["turboStrength"] == 1.0
    assert {item["name"]: item["role"] for item in result["submittedSampling"]["loras"]} == {
        candidate.name: "content", "pika_h3_flex_fl2va_v1_bf16.safetensors": "workflow"
    }
