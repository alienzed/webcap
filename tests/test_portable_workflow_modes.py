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
    for control in definition.get("controls", []):
        control["node"] = ids[control["node"]]
    return {ids[key]: value for key, value in remapped.items()}, definition


def test_renumbered_h3_is_shared_across_all_surfaces_and_frozen_after_delete(root):
    model = get_inference_model("minimax_h3")
    factory = model.load_template("classic")
    graph, binding = renumber(factory, factory.definition)
    switch = binding["controls"][0]["node"]
    graph[switch]["inputs"]["select"] = 4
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
        assert template.definition["controls"][0]["node"] == switch
        assert result[switch]["inputs"]["select"] == 4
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
    # The example now has the same graph as factory Classic, except for the
    # edited selector. Changing the choice must not mutate any other field.
    expected = copy.deepcopy(dict(factory))
    expected["164"]["inputs"]["select"] = choice
    assert dict(template) == expected
    assert factory["164"]["inputs"]["select"] == 2


@pytest.mark.parametrize("choice", [1, 2, 3, 4])
@pytest.mark.parametrize("mode,default,steps", [
    ("classic", 2, 8), ("lightx2v", 2, 8), ("quality", 1, 20),
    ("pika", 2, 8), ("pika_flex", 1, 6),
])
def test_factory_attention_choices_save_and_bind_across_all_surfaces(root, mode, default, steps, choice):
    from tool.server.inference_models.h3 import bind_task_inputs

    model = get_inference_model("minimax_h3")
    test = get_test_model("minimax_h3")
    factory = model.load_template(mode)
    control, = factory.definition["controls"]
    switch = control["node"]
    field_id = switch + ".select"
    d = workflow_defaults.details(mode)
    field = next(f for f in d["fields"] if f["id"] == field_id)
    assert field["kind"] == "enum" and field["value"] == default
    assert field["enumOptions"] == control["options"]

    # Preview/save change only the native field, never inject attention code.
    expected = copy.deepcopy(dict(factory))
    expected[switch]["inputs"]["select"] = choice
    draft = workflow_defaults.preview(mode, {field_id: choice}, d["json"], d["bindings"])
    assert "error" not in draft
    assert json.loads(draft["json"]) == expected
    assert json.loads(draft["bindings"]) == factory.definition
    saved = workflow_defaults.save(mode, d["revision"], {}, draft["json"], draft["bindings"], name="Attention trial")
    assert "error" not in saved
    selected = saved["id"]
    assert model.load_template(selected) == test.load_template(selected) == expected
    assert selected in {m["id"] for m in model.mode_options()}
    assert model.load_template(mode) == factory

    settings = {"samplingMode": selected, "aspectRatio": "4:3 (Standard)", "megapixels": .2, "duration": 6, "seed": 17}
    prompt = "A {red|blue} ball."
    loras = [{"name": "candidate.safetensors", "strength": .8}]
    requests = [
        generate_generation.prepare_request({"modelId": model.PROFILE_ID, "prompt": prompt, "settings": settings, "loras": loras}),
        storyboard_generation._storyboard_request({**settings, "prompt": prompt, "loras": loras}),
    ]
    for request in requests:
        frozen = workflow_templates.frozen_workflow(model, json.loads(json.dumps(request)))
        assert frozen == expected
        assert frozen.definition["controls"] == factory.definition["controls"]
        graph = bind_task_inputs(copy.deepcopy(frozen), request["prompt"], request["settings"], loras,
                                 {"first_frame": "first.png", "last_frame": "last.png"}, "render")
        assert graph[switch]["inputs"]["select"] == choice
        assert graph["138"]["inputs"]["lora_1"]["lora"] == "candidate.safetensors"
        assert graph["146"]["inputs"]["wildcard_text"] == request["prompt"]
        assert graph["131"]["inputs"]["first_frame"] == ["190", 0]
        assert graph["131"]["inputs"]["last_frame"] == ["191", 0]
        receipt = submitted_sampling(graph, selected, fixed_slots=fixed_lora_slots(frozen))
        assert receipt["steps"] == steps
        assert len(receipt["loras"]) == len(fixed_lora_slots(frozen)) + 1

    template = test.load_template(selected)
    graph = test.build_workflow(template, "A red ball.", "candidate.safetensors",
                                settings=settings, strength_model=.8, filename_prefix="render")
    assert graph[switch]["inputs"]["select"] == choice
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["138"]["inputs"]["lora_1"]["lora"] == "candidate.safetensors"
    receipt = submitted_sampling(graph, selected, fixed_slots=fixed_lora_slots(template))
    assert receipt["steps"] == steps
    assert len(receipt["loras"]) == len(fixed_lora_slots(template)) + 1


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


@pytest.mark.parametrize("family,extension", [("minimax_h3", ".mp4"), ("krea2_raw", ".png")])
def test_output_binding_never_selects_another_preview(root, family, extension):
    model = get_inference_model(family)
    factory = model.load_template()
    graph, bindings = renumber(factory, factory.definition)
    write_mode(root, graph, bindings, "output-custom")
    selected = model.load_template("output-custom")
    finder = workflow_templates.output_finder(model, selected)
    output_id = bindings["nodes"]["output"]
    history = {"preview": {"files": [{"filename": "preview" + extension}]},
               output_id: {"files": [{"filename": "final" + extension}]}}
    assert finder(history)["filename"] == "final" + extension
    del history[output_id]
    with pytest.raises(RuntimeError, match=f"bound node #{output_id}"):
        finder(history)


def test_custom_discovery_does_not_validate_factory_assets(root, monkeypatch):
    model = get_inference_model("minimax_h3")
    factory = model.load_template()
    graph, binding = renumber(factory, factory.definition)
    graph[binding["nodes"]["diffusion"]]["inputs"]["unet_name"] = "independent.safetensors"
    write_mode(root, graph, binding, "independent")
    calls = []
    def names(node, field, label):
        calls.append((node, field))
        assert (node, field) == ("LoraLoader", "lora_name"), "Discovery must not query factory assets"
        return ["content.safetensors"]
    monkeypatch.setattr(generate_generation.inference_runtime, "available_names", names)
    assert "independent" in {m["id"] for m in generate_generation._public_model(model)["modes"]}
    assert "independent" in {m["id"] for m in storyboard_generation.generation_capabilities()["modes"]}
    assert calls
    assert "independent" in {m["id"] for m in get_test_model("minimax_h3").mode_options()}


def test_recipe_metadata_is_optional_and_linked_values_are_not_guessed(root):
    from tool.server.inference_models.h3 import effective_input
    model = get_inference_model("minimax_h3")
    template = model.load_template()
    graph, binding = renumber(template, template.definition)
    # Extra rendering nodes and a linked sampler name remain provider-owned.
    sampler = binding["nodes"]["sampler"]
    graph["9999"] = {"class_type": "CustomSamplerChoice", "inputs": {}}
    graph[sampler]["inputs"]["sampler_name"] = ["9999", 0]
    for role in ("scheduler", "diffusion", "textEncoder", "videoVae", "audioVae", "sample", "guider"):
        binding["nodes"].pop(role, None)
    write_mode(root, graph, binding, "linked-recipe")
    selected = model.load_template("linked-recipe")
    evidence = submitted_sampling(selected, "linked-recipe", fixed_slots=fixed_lora_slots(selected))
    assert evidence["steps"] is None and evidence["sampler"] is None
    assert "samplingSteps" not in effective_input(selected)
    assert effective_input(selected)["assets"] == {}
    assert selected[sampler]["inputs"]["sampler_name"] == ["9999", 0]
