"""Catalogue, task binding, and attention selector contract tests."""
import copy
import json
import shutil
from pathlib import Path

import pytest

from tool.server import workflow_defaults, workflow_templates, generate_generation, storyboard_generation
from tool.server.h3_sampling import fixed_lora_slots, submitted_sampling
from tool.server.inference_models import get_inference_model
from tool.server.test_models import get_test_model


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(workflow_templates, "inference_workflows_root", lambda: tmp_path)
    return tmp_path


def write_mode(root, graph, definition, mode_id):
    directory = root / mode_id
    directory.mkdir()
    definition = copy.deepcopy(definition)
    for key in ("default", "retired", "order"):
        definition.pop(key, None)
    definition.update(id=mode_id, label=mode_id.title())
    for filename, content in (("workflow.json", graph), ("bindings.json", definition)):
        (directory / filename).write_text(json.dumps(content))
    return directory


def renumber(graph, definition):
    ids = {key: str(index + 1000) for index, key in enumerate(graph)}
    remapped = copy.deepcopy(dict(graph))
    for node in remapped.values():
        for key, value in node["inputs"].items():
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and value[0] in ids:
                node["inputs"][key] = [ids[value[0]], value[1]]
    definition = copy.deepcopy(definition)
    definition["nodes"] = {key: ids[value] for key, value in definition["nodes"].items()}
    return {ids[key]: value for key, value in remapped.items()}, definition


def test_renumbered_h3_is_shared_across_all_surfaces_and_frozen_after_delete(root):
    model = get_inference_model("minimax_h3")
    factory = model.load_template("classic")
    graph, binding = renumber(factory, factory.definition)
    directory = write_mode(root, graph, binding, "renumbered")
    assert "renumbered" in [m["id"] for m in model.mode_options()]
    settings = {"samplingMode": "renumbered", "aspectRatio": "4:3 (Standard)", "megapixels": .2, "duration": 6, "seed": 11}
    loras = [{"name": "subject.safetensors", "strength": .8}, {"name": "style.safetensors", "strength": .6}]
    prompt = "A {red|blue} object."
    req = generate_generation.prepare_request({"modelId": model.PROFILE_ID, "prompt": prompt, "settings": settings, "loras": loras})
    studio = storyboard_generation._storyboard_request({**settings, "prompt": prompt, "loras": loras})
    test = get_test_model(model.PROFILE_ID)
    assert test.load_template("renumbered") == req["workflow"] == studio["workflow"]
    # Simulate JSON queue persistence, then remove the source folder.
    req = json.loads(json.dumps(req))
    studio = json.loads(json.dumps(studio))
    shutil.rmtree(directory)
    assert "renumbered" not in [m["id"] for m in model.mode_options()]
    for request in (req, studio):
        template = workflow_templates.frozen_workflow(model, request)
        from tool.server.inference_models.h3 import bind_task_inputs
        result = bind_task_inputs(copy.deepcopy(template), request["prompt"], request["settings"], loras, {"first_frame": "image.png"}, "render")
        b = template.definition["nodes"]
        assert result[b["prompt"]]["inputs"]["wildcard_text"] == request["prompt"]
        assert result[b["contentLoras"]]["inputs"]["lora_2"]["lora"] == "style.safetensors"
        assert result[b["seed"]]["inputs"]["noise_seed"] == 11
        refs = result[b["conditioning"]]["inputs"]["first_frame"]
        assert result[refs[0]]["inputs"]["image"] == "image.png"
        assert submitted_sampling(result, "renumbered", fixed_slots=fixed_lora_slots(template))["steps"] == 8
    req["workflowBindings"]["nodes"]["prompt"] = "wrong"
    with pytest.raises(ValueError, match="fingerprint"):
        workflow_templates.frozen_workflow(model, req)
    with pytest.raises(ValueError, match="Unsupported"):
        model.load_template("renumbered")


@pytest.mark.parametrize("choice", [1, 2, 3, 4])
def test_attention_export_selector_is_native_and_does_not_load_an_extra_lora(root, choice):
    example = workflow_templates.TEMPLATE_ROOT / "examples" / "classic-attention"
    shutil.copytree(example, root / "classic-attention")
    model = get_inference_model("minimax_h3")
    d = workflow_defaults.details("classic-attention")
    field = next(f for f in d["fields"] if f["id"] == "164.select")
    assert field["kind"] == "enum"
    assert field["value"] == 2
    workflow_defaults.save("classic-attention", d["revision"], {"164.select": choice})
    template = model.load_template("classic-attention")
    assert template["164"]["inputs"]["select"] == choice
    from tool.server.inference_models.h3 import bind_task_inputs
    settings = model.normalize_settings(template, lambda: 17, {})
    graph = bind_task_inputs(copy.deepcopy(template), "A {red|blue} ball.", settings, [{"name": "subject.safetensors", "strength": .8}], {}, "render")
    submitted = submitted_sampling(graph, "classic-attention", fixed_slots=fixed_lora_slots(template))
    assert submitted["steps"] == 8
    assert [item["role"] for item in submitted["loras"]] == ["content", "workflow"]
    assert graph["148"]["inputs"]["model"] == ["164", 0]
    factory = model.load_template("classic")
    # Disabling the optional switch changes only the added nodes and connection.
    stripped = dict(template)
    for node in ("163", "164", "166"):
        stripped.pop(node)
    stripped["148"]["inputs"]["model"] = ["161", 0]
    assert stripped == factory


def test_custom_mode_duplicate_delete_and_invalid_modes_cannot_shadow_factory(root):
    d = workflow_defaults.details("classic")
    first = workflow_defaults.save("classic", d["revision"], {"124.steps": 10}, name="Custom")
    second = workflow_defaults.save(first["id"], first["revision"], {}, name="Custom", duplicate=True)
    assert second["id"] != first["id"]
    assert workflow_defaults.details("classic")["revision"] == d["revision"]
    graph = get_inference_model("minimax_h3").load_template("classic")
    write_mode(root, graph, graph.definition, "classic")
    assert workflow_defaults.details("classic")["kind"] == "factory"
    assert any(item.get("error") for item in workflow_defaults.catalog())
    assert workflow_defaults.delete(second["id"])["deleted"] == second["id"]
    assert workflow_defaults.details(first["id"])["kind"] == "custom"


def test_krea_modes_keep_candidate_separate_and_freeze_identity(root):
    model = get_inference_model("krea2_raw")
    template = model.load_template()
    graph, bindings = renumber(template, template.definition)
    write_mode(root, graph, bindings, "krea-custom")
    test = get_test_model("krea2_raw")
    loaded = test.load_template("krea-custom")
    assert model.load_template("krea-custom") == loaded
    settings = test.normalize_settings(loaded, lambda: 17, {"samplingMode": "krea-custom"})
    assert settings["samplingMode"] == "krea-custom"
    b = loaded.definition["nodes"]
    from tool.server.test_models.krea2 import build_workflow
    output = build_workflow(loaded, "A cat.", "candidate.safetensors", settings, filename_prefix="render")
    assert output[b["candidate"]]["inputs"]["lora_name"] == "candidate.safetensors"
    assert output[b["prompt"]]["inputs"]["wildcard_text"] == "A cat."
    assert output[b["output"]]["inputs"]["filename_prefix"] == "render"
