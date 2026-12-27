import json
from pathlib import Path

import pytest

LEGACY_FIXTURES = Path(__file__).parent / "fixtures" / "comfyui"

from tool.server.inference_models import get_inference_model
from tool.server.test_models import get_test_model
from tool.server.h3_sampling import fixed_lora_slots, is_acceleration_lora, normalize_mode, submitted_sampling

# Exact stock recipes are tested here, not imposed on edited workflows at runtime.
CLASSIC_LORA_NAME = "minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors"
PDMD_LORA_NAME = "minimax_h3_pdmd_4nfe_comfyui_v6.safetensors"
LIGHTX2V_LORA_NAME = "minimax_h3_fl2v_turbo_8step_v1.2_768p_comfyui_bf16.safetensors"
LIGHTX2V_LORA_PATH = "mh3" + chr(92) + "turbo" + chr(92) + LIGHTX2V_LORA_NAME
PIKA_LORA_NAME = "pika_h3_flex_turbo_8step_hd_fl2va.safetensors"
PIKA_LORA_PATH = "mh3" + chr(92) + "turbo" + chr(92) + PIKA_LORA_NAME
from tool.server.inference_models import h3 as inference_h3
from tool.server.test_models import h3 as test_h3


@pytest.mark.parametrize("mode,steps,turbo,sampler,scheduler", [
    ("turbo", 4, 1.0, "euler", "simple"),
    ("lightx2v", 8, 1.0, "euler", "simple"),
    ("classic", 8, 1.0, "euler", "beta"),
    ("quality", 20, None, "res_multistep", "simple"),
])
def test_inference_sampling_workflow_is_explicit(mode, steps, turbo, sampler, scheduler):
    model = get_inference_model("minimax_h3")
    workflow = model.load_template(mode)
    assert workflow["124"]["inputs"]["steps"] == steps
    assert workflow["123"]["inputs"]["sampler_name"] == sampler
    assert workflow["124"]["inputs"]["scheduler"] == scheduler
    assert workflow["127"]["inputs"]["unet_name"] == "mh3" + chr(92) + (
        "minimax_h3_fl2va_int8_convrot.safetensors" if mode == "lightx2v" else "minimax_h3_fl2va_pruned_int8_convrot.safetensors")
    power = workflow["138"]["inputs"]
    assert not any(isinstance(v, dict) and v.get("on") is True and
                   "turbo" in str(v.get("lora", "")).lower() for v in power.values())
    if turbo is None:
        assert "148" not in workflow
        assert "161" not in workflow
        assert power["model"] == ["127", 0]
        assert power["clip"] == ["128", 0]
        assert inference_h3.base_loras(workflow) == []
    else:
        assert workflow["161"]["inputs"]["sage_attention"] == "auto"
        assert workflow["161"]["inputs"]["model"] == ["127", 0]
        assert workflow["148"]["inputs"]["strength_model"] == turbo
        assert power["model"] == ["148", 0]
        expected_path = LIGHTX2V_LORA_PATH if mode == "lightx2v" else "mh3" + chr(92) + {"classic": CLASSIC_LORA_NAME, "turbo": PDMD_LORA_NAME}[mode]
        assert inference_h3.base_loras(workflow) == [expected_path]


@pytest.mark.parametrize("mode,steps,turbo_on,sampler,scheduler", [
    ("turbo", 4, True, "euler", "simple"),
    ("lightx2v", 8, True, "euler", "simple"),
    ("classic", 8, True, "euler", "beta"),
    ("quality", 20, False, "res_multistep", "simple"),
])
def test_test_sampling_workflow_keeps_candidate_separate(mode, steps, turbo_on, sampler, scheduler):
    model = get_test_model("minimax_h3")
    template = model.load_template(mode)
    assert template["124"]["inputs"]["steps"] == steps
    assert template["123"]["inputs"]["sampler_name"] == sampler
    assert template["124"]["inputs"]["scheduler"] == scheduler
    assert template["127"]["inputs"]["unet_name"] == "mh3" + chr(92) + (
        "minimax_h3_fl2va_int8_convrot.safetensors" if mode == "lightx2v" else "minimax_h3_fl2va_pruned_int8_convrot.safetensors")
    assert template == get_inference_model("minimax_h3").load_template(mode)
    settings = {"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                "duration": 6, "seed": 123, "samplingMode": mode}
    created = test_h3.build_workflow(template, "A prompt", "candidate.safetensors",
                                     settings=settings, strength_model=0.8)
    assert created["138"]["inputs"]["lora_1"] == {
        "on": True, "lora": "candidate.safetensors", "strength": 0.8,
    }
    assert "lora_1" not in template["138"]["inputs"]
    without_candidate = test_h3.build_workflow(template, "A prompt", None, settings=settings)
    assert without_candidate["138"] == template["138"]
    assert without_candidate.get("148") == template.get("148")
    assert created.get("148") == template.get("148")
    assert created["131"]["inputs"]["clip"] == ["138", 1]
    evidence = submitted_sampling(without_candidate, mode, fixed_slots=fixed_lora_slots(template))
    assert evidence["steps"] == steps
    assert len(evidence["loras"]) == (1 if turbo_on else 0)

    # For the same explicit prompt, settings, strengths and output prefix, both
    # paths produce exactly the same executable graph, including LoRA ordering.
    generation = get_inference_model("minimax_h3")
    for candidate in (None, "candidate.safetensors"):
        loras = [{"name": candidate, "strength": 0.8}] if candidate else []
        test_graph = model.build_workflow(template, "A prompt", candidate, settings=settings,
                                         strength_model=0.8, filename_prefix="render")
        generation_graph = generation.build_workflow(template, "A prompt", settings, loras, {},
                                                    "render", lambda *_: [], lambda name, *_: name)
        assert test_graph == generation_graph


def test_invalid_modes_fail_loudly_and_default_is_classic():
    model = get_inference_model("minimax_h3")
    legacy = model.normalize_settings(model.load_template(), lambda: 5,
                                      {"duration": 6})
    assert legacy["samplingMode"] == "classic"
    with pytest.raises(ValueError, match="sampling mode"):
        model.normalize_settings(model.load_template(), lambda: 5,
                                 {"samplingMode": "typo"})
    with pytest.raises(ValueError, match="sampling mode"):
        get_test_model("minimax_h3").load_template("typo")


@pytest.mark.parametrize("raw,expected", [
    (None, "classic"), ("current", "turbo"), ("single", "turbo"),
    ("no_turbo", "quality"), ("turbo", "turbo"), ("lightx2v", "lightx2v"), ("classic", "classic"), ("quality", "quality"), ("pika", "pika"), ("pika_flex", "pika_flex"),
])
def test_legacy_aliases_preserve_existing_execution_modes(raw, expected):
    assert normalize_mode(raw) == expected
    assert get_inference_model("minimax_h3").template_path(raw) == get_inference_model("minimax_h3").template_path(expected)
    assert get_test_model("minimax_h3").template_path(raw) == get_test_model("minimax_h3").template_path(expected)


@pytest.mark.parametrize("mode,steps,has_turbo", [
    ("turbo", 4, True), ("lightx2v", 8, True), ("classic", 8, True), ("quality", 20, False),
])
def test_actual_generate_graph_contains_correct_turbo(mode, steps, has_turbo):
    model = get_inference_model("minimax_h3")
    template = model.load_template(mode)
    values = model.normalize_settings(template, lambda: 99, {"samplingMode": mode})
    graph = inference_h3.build_workflow(
        template, "H3 sample", values, [{"name": "my-candidate.safetensors", "strength": 0.7}],
        {}, "test", lambda *_: [], lambda name, *_: name,
    )
    evidence = submitted_sampling(graph, mode, fixed_slots=fixed_lora_slots(template))
    assert evidence["steps"] == steps
    assert ("161" in graph) is (mode != "quality")
    assert ("163" in graph) is (mode == "turbo")
    if mode == "turbo":
        assert graph["163"]["inputs"]["model"] == ["138", 0]
        assert graph["163"]["inputs"]["selection"] == "spark-attn"
        assert graph["163"]["inputs"]["selection.keep_percent"] == 20.0
        assert graph["163"]["inputs"]["sink_conditioning"] == "exact_kv_and_rows"
        assert graph["124"]["inputs"]["model"] == graph["126"]["inputs"]["model"] == ["163", 0]
    else:
        assert graph["124"]["inputs"]["model"] == graph["126"]["inputs"]["model"] == ["138", 0]
    assert evidence["sampler"] == ("res_multistep" if mode == "quality" else "euler")
    assert evidence["scheduler"] == ("beta" if mode == "classic" else "simple")
    assert evidence["turboEnabled"] is has_turbo
    assert evidence["conditioningUsesLoraClip"] is True
    assert evidence["turboStrength"] == (1.0 if has_turbo else None)
    assert len(evidence["loras"]) == (2 if has_turbo else 1)
    assert any(entry["name"] == "my-candidate.safetensors" and entry["strength"] == 0.7
               for entry in evidence["loras"])


@pytest.mark.parametrize("mode,steps,has_turbo", [
    ("turbo", 4, True), ("lightx2v", 8, True), ("classic", 8, True), ("quality", 20, False),
])
def test_actual_test_graph_contains_candidate_separate_from_turbo(mode, steps, has_turbo):
    model = get_test_model("minimax_h3")
    template = model.load_template(mode)
    settings = model.normalize_settings(template, lambda: 3, {"samplingMode": mode})
    graph = test_h3.build_workflow(
        template, "H3 sample", "candidate.safetensors",
        settings=settings, strength_model=0.8,
    )
    evidence = submitted_sampling(graph, mode, fixed_slots=fixed_lora_slots(template))
    assert evidence["steps"] == steps
    assert ("161" in graph) is (mode != "quality")
    assert ("163" in graph) is (mode == "turbo")
    if mode == "turbo":
        assert graph["163"]["inputs"]["model"] == ["138", 0]
        assert graph["163"]["inputs"]["selection"] == "spark-attn"
        assert graph["163"]["inputs"]["selection.keep_percent"] == 20.0
        assert graph["163"]["inputs"]["sink_conditioning"] == "exact_kv_and_rows"
        assert graph["124"]["inputs"]["model"] == graph["126"]["inputs"]["model"] == ["163", 0]
    else:
        assert graph["124"]["inputs"]["model"] == graph["126"]["inputs"]["model"] == ["138", 0]
    assert evidence["sampler"] == ("res_multistep" if mode == "quality" else "euler")
    assert evidence["scheduler"] == ("beta" if mode == "classic" else "simple")
    assert evidence["turboEnabled"] is has_turbo
    assert evidence["conditioningUsesLoraClip"] is True
    assert evidence["turboStrength"] == (1.0 if has_turbo else None)
    assert len(evidence["loras"]) == (2 if has_turbo else 1)
    assert any(entry["name"] == "candidate.safetensors" and entry["strength"] == 0.8
               for entry in evidence["loras"])


def test_workflow_defaults_are_authoritative_but_injected_duplicate_loras_fail():
    import copy
    graph = get_inference_model("minimax_h3").load_template("turbo")
    graph["148"]["inputs"]["lora_name"] = "custom-acceleration.safetensors"
    graph["148"]["inputs"]["strength_model"] = 0.9
    graph["124"]["inputs"]["steps"] = 12
    graph["123"]["inputs"]["sampler_name"] = "res_multistep"
    graph["124"]["inputs"]["scheduler"] = "beta"
    slots = fixed_lora_slots(graph)
    evidence = submitted_sampling(graph, "turbo", fixed_slots=slots)
    assert evidence["steps"] == 12
    assert evidence["sampler"] == "res_multistep"
    assert evidence["scheduler"] == "beta"
    assert evidence["turboStrength"] == 0.9
    assert evidence["loras"][0]["name"] == "custom-acceleration.safetensors"
    assert evidence["loras"][0]["role"] == "workflow"

    doubled = copy.deepcopy(graph)
    doubled["138"]["inputs"]["lora_1"] = {
        "on": True, "lora": "custom-acceleration.safetensors", "strength": 1,
    }
    with pytest.raises(ValueError, match="same LoRA more than once"):
        submitted_sampling(doubled, "turbo", fixed_slots=slots)
    disconnected = copy.deepcopy(graph)
    disconnected["138"]["inputs"]["model"] = ["161", 0]
    with pytest.raises(ValueError, match="not connected"):
        submitted_sampling(disconnected, "turbo", fixed_slots=slots)


def test_submitted_graph_rejects_conditioning_and_sampler_binding_bypass():
    import copy
    turbo = get_inference_model("minimax_h3").load_template("turbo")
    slots = fixed_lora_slots(turbo)
    bypass = copy.deepcopy(turbo)
    bypass["131"]["inputs"]["clip"] = ["128", 0]
    with pytest.raises(ValueError, match="conditioning bypasses"):
        submitted_sampling(bypass, "turbo", fixed_slots=slots)
    old_evidence = submitted_sampling(bypass, "turbo", fixed_slots=slots, allow_legacy_test_clip=True)
    assert old_evidence["conditioningUsesLoraClip"] is False
    bad = copy.deepcopy(turbo)
    bad["126"]["inputs"]["model"] = ["161", 0]
    with pytest.raises(ValueError, match="guider"):
        submitted_sampling(bad, "turbo", fixed_slots=slots)
    bad = copy.deepcopy(turbo)
    bad["124"]["inputs"]["model"] = ["138", 0]
    with pytest.raises(ValueError, match="scheduler"):
        submitted_sampling(bad, "turbo", fixed_slots=slots)
    bad = copy.deepcopy(turbo)
    bad["163"]["inputs"]["model"] = ["148", 0]
    with pytest.raises(ValueError, match="guider"):
        submitted_sampling(bad, "turbo", fixed_slots=slots)


def test_verified_frozen_legacy_test_preserves_original_sampling():
    import json
    model = get_test_model("minimax_h3")
    legacy_template = json.loads(
        (LEGACY_FIXTURES / "minimax_h3_test_api.json").read_text(encoding="utf-8")
    )
    legacy = test_h3.build_legacy_workflow(
        legacy_template, "A prompt", "candidate.safetensors",
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": "turbo"},
        strength_model=0.8,
    )
    slots = fixed_lora_slots(legacy_template, candidate_node="148")
    with pytest.raises(ValueError, match="conditioning bypasses"):
        submitted_sampling(legacy, "turbo", fixed_slots=slots)
    evidence = submitted_sampling(legacy, "turbo", fixed_slots=slots, allow_legacy_test_clip=True)
    assert evidence["steps"] == 8
    assert evidence["scheduler"] == "beta"
    assert evidence["turboStrength"] == 1.0
    assert not evidence["conditioningUsesLoraClip"]


def test_workflow_and_content_lora_roles_do_not_depend_on_the_default_filename():
    graph = get_inference_model("minimax_h3").load_template("lightx2v")
    graph["148"]["inputs"]["lora_name"] = "custom.safetensors"
    slots = fixed_lora_slots(graph)
    graph["138"]["inputs"]["lora_1"] = {"on": True, "lora": "style.safetensors", "strength": 0.5}
    evidence = submitted_sampling(graph, "lightx2v", fixed_slots=slots)
    assert {item["name"]: item["role"] for item in evidence["loras"]} == {"style.safetensors": "content", "custom.safetensors": "workflow"}
    assert is_acceleration_lora("mh3/" + LIGHTX2V_LORA_NAME)
    assert is_acceleration_lora("mh3/" + PDMD_LORA_NAME)
    assert not is_acceleration_lora("my-authored-style.safetensors")
    graph["138"]["inputs"]["lora_2"] = {"on": True, "lora": PDMD_LORA_NAME, "strength": 1}
    with pytest.raises(ValueError, match="belong in the workflow"):
        submitted_sampling(graph, "lightx2v", fixed_slots=slots)


def test_classic_is_exact_pre_upgrade_workflow():
    import hashlib
    historical_blobs = {
        get_inference_model("minimax_h3").template_path("classic"): "cd009c729779d47df7a93182e25a685a6337f9d7",
        LEGACY_FIXTURES / "minimax_h3_test_classic_api.json": "5506fff0193bbcb1ba481e42c46464c980c3828a",
    }
    for path, expected in historical_blobs.items():
        data = path.read_bytes()
        assert hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest() == expected


def test_older_frozen_lightx2v_recipe_is_described_without_substitution():
    model = get_test_model("minimax_h3")
    template = json.loads((LEGACY_FIXTURES / "minimax_h3_test_classic_api.json").read_text())
    template["124"]["inputs"]["scheduler"] = "simple"
    template["163"] = model.load_template("turbo")["163"]
    template["127"]["inputs"]["unet_name"] = "mh3" + chr(92) + "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    template["138"]["inputs"]["lora_1"]["lora"] = "mh3" + chr(92) + "minimax_h3_fl2v_turbo_8step_v1.2_768p_pruned_avg_rank_24_bf16.safetensors"
    for node in ("124", "126"):
        template[node]["inputs"]["model"] = ["163", 0]
    template["123"]["inputs"]["sampler_name"] = "euler"
    graph = test_h3.build_legacy_workflow(template, "A prompt", "candidate.safetensors",
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": "lightx2v"})
    evidence = submitted_sampling(graph, "lightx2v", fixed_slots=fixed_lora_slots(template, candidate_node="148"))
    assert evidence["sampler"] == "euler"
    assert evidence["scheduler"] == "simple"
    assert evidence["turboStrength"] == 1.0
    assert evidence["steps"] == 8


def test_classic_default_matches_both_template_paths_without_changing_legacy_choices():
    for model in (get_inference_model("minimax_h3"), get_test_model("minimax_h3")):
        assert model.TEMPLATE_PATH == model.template_path("classic")
        assert model.load_template() == model.load_template("classic")
        assert model.template_settings(model.load_template())["samplingMode"] == "classic"
        assert model.normalize_settings(model.load_template(), lambda: 4, {"samplingMode": "turbo"})["samplingMode"] == "turbo"
        assert model.normalize_settings(model.load_template(), lambda: 4, {"samplingMode": "current"})["samplingMode"] == "turbo"


@pytest.mark.parametrize("get_model", [get_inference_model, get_test_model])
def test_pika_hd_is_classic_with_only_the_documented_recipe_changes(get_model):
    model = get_model("minimax_h3")
    classic = model.load_template("classic", packaged=True)
    pika = model.load_template("pika", packaged=True)
    classic["148"]["inputs"]["lora_name"] = PIKA_LORA_PATH
    classic["124"]["inputs"].update(scheduler="simple", model=["165", 0])
    classic["126"]["inputs"]["model"] = ["165", 0]
    classic["165"] = {"class_type": "MiniMaxH3SigmaShift",
                      "inputs": {"shift_video": 6, "shift_audio": 3, "model": ["138", 0]},
                      "_meta": {"title": "MiniMax H3 Sigma Shift"}}
    assert pika == classic


def _assert_pika_reference_graph(graph):
    assert graph["123"]["inputs"]["sampler_name"] == "euler"
    assert graph["124"]["class_type"] == "BasicScheduler"
    assert graph["124"]["inputs"] == {"scheduler": "simple", "steps": 8, "denoise": 1, "model": ["165", 0]}
    assert graph["125"]["inputs"]["sigmas"] == ["124", 0]
    assert graph["126"]["inputs"]["model"] == ["165", 0]
    assert graph["165"]["class_type"] == "MiniMaxH3SigmaShift"
    assert graph["165"]["inputs"] == {"shift_video": 6, "shift_audio": 3, "model": ["138", 0]}
    assert graph["131"]["inputs"]["clip"] == ["138", 1]
    assert graph["146"]["class_type"] == "ImpactWildcardProcessor"
    assert graph["131"]["inputs"]["prompt"] == ["146", 0]
    assert graph["127"]["inputs"]["unet_name"] == "mh3" + chr(92) + "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    assert graph["119"]["inputs"]["vae_name"] == "minimax_h3_video_vae_fp16.safetensors"
    assert graph["120"]["inputs"]["vae_name"] == "minimax_h3_audio_vae_fp32.safetensors"
    assert graph["128"]["inputs"]["clip_name"] == "qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
    assert graph["161"]["class_type"] == "PathchSageAttentionKJ"
    assert graph["161"]["inputs"] == {"sage_attention": "auto", "allow_compile": False, "model": ["127", 0]}
    assert "163" not in graph


def test_pika_generate_and_studio_keep_reference_recipe_and_wildcard_inputs():
    model = get_inference_model("minimax_h3")
    template = model.load_template("pika")
    settings = model.normalize_settings(template, lambda: 123, {"samplingMode": "pika"})
    prompt = "A {red|green} __subject__ moves."
    def resolve(name, *_):
        return "mh3/turbo/" + PIKA_LORA_NAME if name == PIKA_LORA_PATH else name
    graph = model.build_workflow(
        template, prompt, settings,
        [{"name": "candidate.safetensors", "strength": 0.8}, {"name": "second.safetensors", "strength": 0.4}],
        {"first_frame": "first.png", "last_frame": "last.png"}, "test",
        lambda *_: [], resolve,
    )
    _assert_pika_reference_graph(graph)
    assert graph["148"]["class_type"] == "LoraLoader"
    assert graph["148"]["inputs"]["model"] == ["161", 0]
    assert graph["148"]["inputs"]["clip"] == ["128", 0]
    assert graph["148"]["inputs"]["lora_name"] == "mh3/turbo/" + PIKA_LORA_NAME
    assert graph["148"]["inputs"]["strength_model"] == graph["148"]["inputs"]["strength_clip"] == 1.0
    assert graph["138"]["inputs"]["model"] == ["148", 0]
    assert graph["138"]["inputs"]["clip"] == ["148", 1]
    assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": "candidate.safetensors", "strength": 0.8}
    assert graph["138"]["inputs"]["lora_2"] == {"on": True, "lora": "second.safetensors", "strength": 0.4}
    assert graph["146"]["inputs"]["wildcard_text"] == prompt
    assert graph["146"]["inputs"]["populated_text"] == prompt
    assert graph["146"]["inputs"]["seed"] == graph["129"]["inputs"]["noise_seed"] == 123
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["131"]["inputs"]["first_frame"] == ["190", 0]
    assert graph["131"]["inputs"]["last_frame"] == ["191", 0]
    evidence = submitted_sampling(graph, "pika", fixed_slots=fixed_lora_slots(template))
    assert evidence["steps"] == 8
    assert evidence["scheduler"] == "simple"
    assert evidence["sampler"] == "euler"
    assert "sigmas" not in evidence
    assert evidence["turboStrength"] == 1.0
    assert len(evidence["loras"]) == 3
    assert model.effective_input(graph)["samplingSteps"] == 8
    assert model.effective_input(graph)["requiredLoras"] == [{"name": "mh3/turbo/" + PIKA_LORA_NAME, "strengthModel": 1.0, "strengthClip": 1.0}]
    assert model.base_loras(model.resolve_assets(template, lambda *_: [], resolve)) == ["mh3/turbo/" + PIKA_LORA_NAME]
    assert template["148"]["inputs"]["lora_name"] == PIKA_LORA_PATH
    assert "lora_1" not in template["138"]["inputs"]
    assert is_acceleration_lora("mh3/turbo/" + PIKA_LORA_NAME)


@pytest.mark.parametrize("candidate", [None, "candidate.safetensors"])
def test_pika_test_uses_same_recipe_with_and_without_content_lora(candidate):
    model = get_test_model("minimax_h3")
    template = model.load_template("pika")
    # Test freezes the expanded prompt before binding it to the original wildcard node.
    def resolve(name, *_):
        return "mh3/turbo/" + PIKA_LORA_NAME if name == PIKA_LORA_PATH else name
    resolved = model.resolve_assets(template, lambda *_: [], resolve)
    settings = model.normalize_settings(resolved, lambda: 123, {"samplingMode": "pika"})
    graph = model.build_workflow(resolved, "A red subject moves.", candidate, settings=settings, strength_model=0.8)
    _assert_pika_reference_graph(graph)
    assert graph["148"]["inputs"]["lora_name"] == "mh3/turbo/" + PIKA_LORA_NAME
    assert graph["148"]["inputs"]["strength_model"] == graph["148"]["inputs"]["strength_clip"] == 1.0
    assert graph["138"]["inputs"]["model"] == ["148", 0]
    assert graph["138"]["inputs"]["clip"] == ["148", 1]
    assert graph["146"]["inputs"]["wildcard_text"] == graph["146"]["inputs"]["populated_text"] == "A red subject moves."
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["146"]["inputs"]["seed"] == graph["129"]["inputs"]["noise_seed"] == 123
    if candidate:
        assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": candidate, "strength": 0.8}
    else:
        assert "lora_1" not in graph["138"]["inputs"]
    evidence = submitted_sampling(graph, "pika", fixed_slots=fixed_lora_slots(template))
    assert evidence["steps"] == 8
    assert len(evidence["loras"]) == (2 if candidate else 1)
    generation = get_inference_model("minimax_h3")
    base_graph = generation.build_workflow(template, "A red subject moves.", settings,
        [{"name": candidate, "strength": 0.8}] if candidate else [], {}, None,
        lambda *_: [], resolve)
    assert graph == base_graph


def test_explicit_distinct_content_clip_strength_is_preserved_in_shared_loader():
    model = get_test_model("minimax_h3")
    template = model.load_template("classic")
    settings = model.normalize_settings(template, lambda: 123, {})
    graph = model.build_workflow(template, "Prompt", "candidate.safetensors", settings=settings,
                                 strength_model=0.6, strength_clip=1.0)
    assert graph["138"]["inputs"]["lora_1"]["strengthTwo"] == 1.0
    evidence = submitted_sampling(graph, "classic", fixed_slots=fixed_lora_slots(template))
    candidate = next(item for item in evidence["loras"] if item["role"] == "content")
    assert candidate["strength"] == 0.6
    assert candidate["strengthClip"] == 1.0


@pytest.mark.parametrize("node,key,value,match", [
    ("125", "sigmas", ["other", 0], "sampler bypasses"),
    ("131", "prompt", "bypassed", "wildcard processor output"),
    ("138", "model", ["127", 0], "LoRA loader is not connected"),
])
def test_pika_rejects_disconnected_task_inputs(node, key, value, match):
    graph = get_inference_model("minimax_h3").load_template("pika")
    slots = fixed_lora_slots(graph)
    graph[node]["inputs"][key] = value
    with pytest.raises(ValueError, match=match):
        submitted_sampling(graph, "pika", fixed_slots=slots)


def test_pika_allows_edited_manual_sigmas_and_actual_strength():
    graph = get_inference_model("minimax_h3").load_template("pika")
    graph["124"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "1.0, 0.7, 0.0"}}
    graph["148"]["inputs"]["strength_model"] = 0.85
    evidence = submitted_sampling(graph, "pika", fixed_slots=fixed_lora_slots(graph))
    assert evidence["steps"] == 2
    assert evidence["sigmas"] == [1.0, 0.7, 0.0]
    assert evidence["turboStrength"] == 0.85


def test_pika_missing_required_asset():
    from tool.server.inference_runtime import resolve_name
    model = get_inference_model("minimax_h3")
    template = model.load_template("pika")
    def available(node, field, _label):
        node_by_type = {"UNETLoader": [template["127"]["inputs"]["unet_name"]], "CLIPLoader": [template["128"]["inputs"]["clip_name"]], "VAELoader": [template["119"]["inputs"]["vae_name"], template["120"]["inputs"]["vae_name"]], "LoraLoader": []}
        return node_by_type[node]
    with pytest.raises(RuntimeError, match=PIKA_LORA_NAME):
        model.resolve_assets(template, available, resolve_name)
    with pytest.raises(RuntimeError, match=PIKA_LORA_NAME):
        get_test_model("minimax_h3").resolve_assets(get_test_model("minimax_h3").load_template("pika"), available, resolve_name)


@pytest.mark.parametrize("surface", ["generate", "studio"])
@pytest.mark.parametrize("mode,steps,sampler,scheduler", [("pika", 8, "euler", "simple"), ("pika_flex", 6, "lcm", "manual")])
def test_pika_execution_submits_wildcards_and_persists_sampling(monkeypatch, surface, mode, steps, sampler, scheduler):
    from tool.server import generate_generation, storyboard_generation

    module = generate_generation if surface == "generate" else storyboard_generation
    runtime = module.inference_runtime
    submitted = []
    persisted = {}
    monkeypatch.setattr(runtime, "available_names", lambda *_: [])
    monkeypatch.setattr(runtime, "resolve_name", lambda name, *_: name)
    monkeypatch.setattr(runtime, "queue_managed_workflow", lambda job, graph: submitted.append(graph) or "provider")
    monkeypatch.setattr(runtime, "wait_for_output", lambda *_: {"filename": "render.mp4"})
    monkeypatch.setattr(runtime, "download_output", lambda *_: b"video")
    monkeypatch.setattr(runtime, "cleanup_saved_output", lambda *_: None)
    monkeypatch.setattr(runtime, "cleanup_uploaded_inputs", lambda *_, **__: None)
    monkeypatch.setattr(runtime, "resolve_wildcard_prompt", lambda prompt, seed: "A red subject moves.")
    model = get_inference_model("minimax_h3")
    settings = model.normalize_settings(model.load_template(mode), lambda: 123, {"samplingMode": mode})
    prompt = "A {red|green} __subject__ moves."
    request = {
        "modelId": "minimax_h3",
        "settings": settings,
        "prompt": prompt,
        "loras": [{"name": "candidate.safetensors", "strength": 0.8}],
    }
    if surface == "generate":
        def persist(job, request, *_):
            persisted.update(request)
            return {}
        monkeypatch.setattr(module, "persist_result", persist)
        module.execute("job", request)
        assert persisted["samplingSteps"] == steps
        assert persisted["resolvedPrompt"] == "A red subject moves."
    else:
        def add_take(*_, **kwargs):
            persisted.update(kwargs["generated_provenance"])
            return {}, {"id": "take"}
        monkeypatch.setattr(module, "add_take_upload", add_take)
        monkeypatch.setattr(module, "execution_update_job", lambda *_, **__: None)
        assert module.execute_inference("job", request, {"storyId": "story", "sceneId": "scene"}) == {"takeId": "take"}
        assert persisted["effectiveInput"]["samplingSteps"] == steps
    assert len(submitted) == 1
    (_assert_pika_reference_graph if mode == "pika" else _assert_pika_flex_graph)(submitted[0])
    assert submitted[0]["146"]["inputs"]["wildcard_text"] == prompt
    assert submitted[0]["146"]["inputs"]["seed"] == 123
    assert persisted["submittedSampling"]["steps"] == steps
    assert persisted["submittedSampling"]["sampler"] == sampler
    assert persisted["submittedSampling"]["scheduler"] == scheduler
    assert persisted["workflowFile"] == model.template_path(mode).name
    assert persisted["submittedSampling"]["mode"] == mode


def _assert_pika_flex_graph(graph):
    assert graph["127"]["inputs"]["unet_name"] == "mh3" + chr(92) + "minimax_h3_fl2va_pruned_int8_convrot.safetensors"
    assert graph["128"]["inputs"]["clip_name"] == "qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
    assert graph["119"]["inputs"]["vae_name"] == "minimax_h3_video_vae_int8_convrot.safetensors"
    assert graph["120"]["inputs"]["vae_name"] == "minimax_h3_audio_vae_fp32.safetensors"
    assert graph["123"]["inputs"]["sampler_name"] == "lcm"
    assert graph["124"]["class_type"] == "ManualSigmas"
    assert graph["124"]["inputs"]["sigmas"] == "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"
    assert graph["125"]["inputs"]["sigmas"] == ["124", 0]
    assert graph["138"]["inputs"]["model"] == ["127", 0]
    assert graph["138"]["inputs"]["clip"] == ["128", 0]
    assert graph["164"]["class_type"] == "LoraLoaderModelOnly"
    assert graph["164"]["inputs"]["model"] == ["138", 0]
    assert graph["164"]["inputs"]["strength_model"] == 1.0
    assert graph["164"]["inputs"]["lora_name"].endswith("pika_h3_flex_fl2va_v1_bf16.safetensors")
    assert graph["126"]["inputs"]["model"] == ["164", 0]
    assert graph["131"]["inputs"]["clip"] == ["138", 1]
    assert graph["131"]["inputs"]["prompt"] == ["146", 0]
    assert not {"148", "161", "163", "165"}.intersection(graph)


@pytest.mark.parametrize("candidate", [None, "candidate.safetensors"])
def test_pika_flex_shared_recipe_and_content_bindings(candidate):
    mode = "pika_flex"
    inference = get_inference_model("minimax_h3")
    test = get_test_model("minimax_h3")
    template = inference.load_template(mode)
    assert inference.template_path(mode) == test.template_path(mode)
    assert template == test.load_template(mode)
    _assert_pika_flex_graph(template)
    settings = inference.normalize_settings(template, lambda: 123,
        {"samplingMode": mode, "duration": 15, "megapixels": 0.6, "aspectRatio": "16:9 (Widescreen)"})
    prompt = "A red subject moves."
    def resolve(name, *_):
        return "mh3/turbo/" + name if name.startswith("pika_h3_flex_") else name
    loras = [{"name": candidate, "strength": 0.8, "strengthClip": 1.0}] if candidate else []
    generation = inference.build_workflow(template, prompt, settings, loras, {}, None, lambda *_: [], resolve)
    graph = test.build_workflow(test.resolve_assets(template, lambda *_: [], resolve),
        prompt, candidate, settings=settings, strength_model=0.8, strength_clip=1.0)
    assert graph == generation
    _assert_pika_flex_graph(graph)
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["146"]["inputs"]["populated_text"] == prompt
    assert graph["146"]["inputs"]["seed"] == graph["129"]["inputs"]["noise_seed"] == 123
    assert graph["133"]["inputs"]["value"] == 15
    assert graph["115"]["inputs"]["megapixels"] == 0.6
    assert graph["115"]["inputs"]["aspect_ratio"] == "16:9 (Widescreen)"
    if candidate:
        assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": candidate, "strength": 0.8, "strengthTwo": 1.0}
    evidence = submitted_sampling(graph, mode, fixed_slots=fixed_lora_slots(template))
    assert (evidence["mode"], evidence["steps"], evidence["sampler"], evidence["scheduler"]) == (mode, 6, "lcm", "manual")
    assert evidence["sigmas"] == [1, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0]
    fixed = [item for item in evidence["loras"] if item["role"] == "workflow"]
    assert len(fixed) == 1 and fixed[0]["strength"] == 1.0 and fixed[0]["strengthClip"] == 0.0
    assert len(evidence["loras"]) == (2 if candidate else 1)
    assert inference.effective_input(graph)["requiredLoras"] == [
        {"name": "mh3/turbo/pika_h3_flex_fl2va_v1_bf16.safetensors", "strengthModel": 1.0, "strengthClip": 0.0}]


def test_pika_flex_multi_lora_references_and_wildcards():
    model = get_inference_model("minimax_h3")
    template = model.load_template("pika_flex")
    settings = model.normalize_settings(template, lambda: 123, {"samplingMode": "pika_flex"})
    prompt = "A {red|green} __subject__ moves."
    graph = model.build_workflow(template, prompt, settings,
        [{"name": "subject.safetensors", "strength": 0.8}, {"name": "style.safetensors", "strength": 0.4}],
        {"first_frame": "first.png", "last_frame": "last.png"}, "test", lambda *_: [], lambda name, *_: name)
    _assert_pika_flex_graph(graph)
    assert graph["146"]["inputs"]["wildcard_text"] == prompt
    assert graph["138"]["inputs"]["lora_1"]["lora"] == "subject.safetensors"
    assert graph["138"]["inputs"]["lora_2"]["lora"] == "style.safetensors"
    assert graph["131"]["inputs"]["first_frame"] == ["190", 0]
    assert graph["131"]["inputs"]["last_frame"] == ["191", 0]
    assert graph["190"]["inputs"]["image"] == "first.png"
    assert graph["191"]["inputs"]["image"] == "last.png"
    assert graph["141"]["inputs"]["filename_prefix"] == "test"
    assert len(submitted_sampling(graph, "pika_flex", fixed_slots=fixed_lora_slots(template))["loras"]) == 3
    # A disconnected model-only adapter must fail before submission.
    graph["126"]["inputs"]["model"] = ["138", 0]
    with pytest.raises(ValueError, match="LoRA loader is not connected"):
        submitted_sampling(graph, "pika_flex", fixed_slots=fixed_lora_slots(template))
