import pytest

from tool.server.inference_models import get_inference_model
from tool.server.test_models import get_test_model
from tool.server.h3_sampling import CLASSIC_LORA_NAME, LIGHTX2V_LORA_NAME, PDMD_LORA_NAME, PIKA_LORA_NAME, PIKA_SIGMAS, is_acceleration_lora, normalize_mode, submitted_sampling
from tool.server.inference_models import h3 as inference_h3
from tool.server.test_models import h3 as test_h3


@pytest.mark.parametrize("mode,steps,turbo,sampler,scheduler", [
    ("turbo", 4, 1.0, "euler", "simple"),
    ("lightx2v", 8, 1.0, "er_sde", "simple"),
    ("classic", 8, 1.0, "euler", "beta"),
    ("quality", 20, None, "res_multistep", "simple"),
])
def test_inference_sampling_workflow_is_explicit(mode, steps, turbo, sampler, scheduler):
    model = get_inference_model("minimax_h3")
    workflow = model.load_template(mode)
    assert workflow["124"]["inputs"]["steps"] == steps
    assert workflow["123"]["inputs"]["sampler_name"] == sampler
    assert workflow["124"]["inputs"]["scheduler"] == scheduler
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
        expected_name = {"lightx2v": LIGHTX2V_LORA_NAME, "classic": CLASSIC_LORA_NAME, "turbo": PDMD_LORA_NAME}[mode]
        assert inference_h3.base_loras(workflow) == ["mh3" + chr(92) + expected_name]


@pytest.mark.parametrize("mode,steps,turbo_on,sampler,scheduler", [
    ("turbo", 4, True, "euler", "simple"),
    ("lightx2v", 8, True, "er_sde", "simple"),
    ("classic", 8, True, "euler", "beta"),
    ("quality", 20, False, "res_multistep", "simple"),
])
def test_test_sampling_workflow_keeps_candidate_separate(mode, steps, turbo_on, sampler, scheduler):
    model = get_test_model("minimax_h3")
    template = model.load_template(mode)
    assert template["124"]["inputs"]["steps"] == steps
    assert template["123"]["inputs"]["sampler_name"] == sampler
    assert template["124"]["inputs"]["scheduler"] == scheduler
    assert template["138"]["inputs"]["lora_1"]["on"] is turbo_on
    if turbo_on:
        assert template["138"]["inputs"]["lora_1"]["strength"] == 1
        expected_name = {"lightx2v": LIGHTX2V_LORA_NAME, "classic": CLASSIC_LORA_NAME, "turbo": PDMD_LORA_NAME}[mode]
        assert template["138"]["inputs"]["lora_1"]["lora"] == "mh3" + chr(92) + expected_name
    created = test_h3.build_workflow(
        template, "A prompt", "candidate.safetensors",
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": mode},
        strength_model=0.8,
    )
    assert created["148"]["inputs"]["lora_name"] == "candidate.safetensors"
    assert created["148"]["inputs"]["strength_model"] == 0.8
    assert created["148"]["inputs"]["model"] == (["161", 0] if mode != "quality" else ["127", 0])
    assert ("161" in created) is (mode != "quality")
    assert created["131"]["inputs"]["clip"] == ["138", 1]
    assert created["138"]["inputs"]["lora_1"]["on"] is turbo_on
    assert template["148"]["inputs"]["lora_name"] != "candidate.safetensors"
    without_candidate = test_h3.build_workflow(
        template, "A prompt", None,
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": mode},
    )
    assert "148" not in without_candidate
    assert without_candidate["138"]["inputs"]["model"] == (["161", 0] if mode != "quality" else ["127", 0])
    assert without_candidate["131"]["inputs"]["clip"] == ["138", 1]
    evidence = submitted_sampling(without_candidate, mode)
    assert evidence["steps"] == steps
    assert len(evidence["loras"]) == (1 if turbo_on else 0)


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
    ("no_turbo", "quality"), ("turbo", "turbo"), ("lightx2v", "lightx2v"), ("classic", "classic"), ("quality", "quality"), ("pika", "pika"),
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
    evidence = submitted_sampling(graph, mode)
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
    assert evidence["sampler"] == {"lightx2v": "er_sde", "quality": "res_multistep"}.get(mode, "euler")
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
    evidence = submitted_sampling(graph, mode)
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
    assert evidence["sampler"] == {"lightx2v": "er_sde", "quality": "res_multistep"}.get(mode, "euler")
    assert evidence["scheduler"] == ("beta" if mode == "classic" else "simple")
    assert evidence["turboEnabled"] is has_turbo
    assert evidence["conditioningUsesLoraClip"] is True
    assert evidence["turboStrength"] == (1.0 if has_turbo else None)
    assert len(evidence["loras"]) == (2 if has_turbo else 1)
    assert any(entry["name"] == "candidate.safetensors" and entry["strength"] == 0.8
               for entry in evidence["loras"])


def test_submitted_graph_rejects_wrong_strength_double_turbo_and_steps():
    import copy
    template = get_inference_model("minimax_h3").load_template("turbo")
    assert submitted_sampling(template, "turbo")["turboStrength"] == 1.0
    weak = copy.deepcopy(template)
    weak["148"]["inputs"]["strength_model"] = 0.9
    with pytest.raises(ValueError, match="exactly one Turbo"):
        submitted_sampling(weak, "turbo")
    doubled = copy.deepcopy(template)
    doubled["138"]["inputs"]["lora_1"] = {
        "on": True, "lora": template["148"]["inputs"]["lora_name"], "strength": 1,
    }
    with pytest.raises(ValueError, match="exactly one Turbo"):
        submitted_sampling(doubled, "turbo")
    wrong_steps = copy.deepcopy(template)
    wrong_steps["124"]["inputs"]["steps"] = 20
    with pytest.raises(ValueError, match="requires 4 steps"):
        submitted_sampling(wrong_steps, "turbo")
    disconnected = copy.deepcopy(template)
    disconnected["138"]["inputs"]["model"] = ["161", 0]
    with pytest.raises(ValueError, match="not connected"):
        submitted_sampling(disconnected, "turbo")
    quality = get_inference_model("minimax_h3").load_template("quality")
    quality["138"]["inputs"]["lora_1"] = {
        "on": True, "lora": template["148"]["inputs"]["lora_name"], "strength": 1,
    }
    with pytest.raises(ValueError, match="must not load a Turbo"):
        submitted_sampling(quality, "quality")


@pytest.mark.parametrize("mode,wrong_sampler,wrong_scheduler", [
    ("turbo", "res_multistep", "beta"),
    ("classic", "res_multistep", "simple"),
    ("lightx2v", "euler", "beta"),
    ("quality", "euler", "beta"),
])
def test_submitted_graph_rejects_wrong_sampler_and_scheduler(mode, wrong_sampler, wrong_scheduler):
    import copy
    original = get_inference_model("minimax_h3").load_template(mode)
    bad_sampler = copy.deepcopy(original)
    bad_sampler["123"]["inputs"]["sampler_name"] = wrong_sampler
    with pytest.raises(ValueError, match="requires sampler"):
        submitted_sampling(bad_sampler, mode)
    bad_scheduler = copy.deepcopy(original)
    bad_scheduler["124"]["inputs"]["scheduler"] = wrong_scheduler
    with pytest.raises(ValueError, match="requires scheduler"):
        submitted_sampling(bad_scheduler, mode)


def test_quality_rejects_accidentally_reintroduced_sage_patch():
    import copy
    quality = get_inference_model("minimax_h3").load_template("quality")
    bad = copy.deepcopy(quality)
    bad["161"] = copy.deepcopy(get_inference_model("minimax_h3").load_template("turbo")["161"])
    with pytest.raises(ValueError, match="must bypass Sage Attention"):
        submitted_sampling(bad, "quality")


def test_submitted_graph_rejects_conditioning_bypass_and_preserves_verified_legacy_wiring():
    import copy
    turbo = get_inference_model("minimax_h3").load_template("turbo")
    bypass = copy.deepcopy(turbo)
    bypass["131"]["inputs"]["clip"] = ["128", 0]
    with pytest.raises(ValueError, match="conditioning bypasses"):
        submitted_sampling(bypass, "turbo")
    old_evidence = submitted_sampling(bypass, "turbo", allow_legacy_test_clip=True)
    assert old_evidence["conditioningUsesLoraClip"] is False
    assert old_evidence["turboStrength"] == 1.0
    wrong = copy.deepcopy(turbo)
    wrong["126"]["inputs"]["model"] = ["161", 0]
    with pytest.raises(ValueError, match="guider"):
        submitted_sampling(wrong, "turbo")

def test_turbo_rejects_spark_bypass_and_wrong_method():
    import copy
    turbo = get_inference_model("minimax_h3").load_template("turbo")
    bypass = copy.deepcopy(turbo)
    bypass["124"]["inputs"]["model"] = ["138", 0]
    with pytest.raises(ValueError, match="scheduler"):
        submitted_sampling(bypass, "turbo")
    bad = copy.deepcopy(turbo)
    bad["163"]["inputs"]["selection"] = "vsa"
    with pytest.raises(ValueError, match="requires Spark Attention"):
        submitted_sampling(bad, "turbo")
    bad = copy.deepcopy(turbo)
    bad["163"]["inputs"]["model"] = ["148", 0]
    with pytest.raises(ValueError, match="requires Spark Attention"):
        submitted_sampling(bad, "turbo")


def test_verified_frozen_legacy_test_preserves_original_sampling():
    import json
    model = get_test_model("minimax_h3")
    legacy_template = json.loads(
        model.TEMPLATE_PATH.with_name("minimax_h3_test_api.json").read_text(encoding="utf-8")
    )
    legacy = test_h3.build_workflow(
        legacy_template, "A prompt", "candidate.safetensors",
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": "turbo"},
        strength_model=0.8,
    )
    with pytest.raises(ValueError, match="scheduler"):
        submitted_sampling(legacy, "turbo", allow_legacy_test_clip=True)
    evidence = submitted_sampling(
        legacy, "turbo", allow_legacy_test_clip=True, allow_legacy_turbo=True,
    )
    assert evidence["steps"] == 8
    assert evidence["scheduler"] == "beta"
    assert evidence["turboStrength"] == 1.0
    assert not evidence["conditioningUsesLoraClip"]


def test_lightx2v_rejects_pdmd_and_double_acceleration():
    import copy
    model = get_inference_model("minimax_h3")
    graph = model.load_template("lightx2v")
    assert submitted_sampling(graph, "lightx2v")["steps"] == 8
    assert is_acceleration_lora("mh3/" + LIGHTX2V_LORA_NAME)
    assert is_acceleration_lora("mh3/" + PDMD_LORA_NAME)
    assert not is_acceleration_lora("my-authored-style.safetensors")
    pdmd = copy.deepcopy(graph)
    pdmd["148"]["inputs"]["lora_name"] = "mh3/" + PDMD_LORA_NAME
    with pytest.raises(ValueError, match="requires the pruned-compatible"):
        submitted_sampling(pdmd, "lightx2v")
    doubled = copy.deepcopy(graph)
    doubled["138"]["inputs"]["lora_1"] = {"on": True, "lora": PDMD_LORA_NAME, "strength": 1}
    with pytest.raises(ValueError, match="exactly one Turbo"):
        submitted_sampling(doubled, "lightx2v")
    quality = model.load_template("quality")
    quality["138"]["inputs"]["lora_1"] = {"on": True, "lora": LIGHTX2V_LORA_NAME, "strength": 1}
    with pytest.raises(ValueError, match="must not load a Turbo"):
        submitted_sampling(quality, "quality")

def test_classic_is_exact_pre_upgrade_workflow():
    import hashlib
    historical_blobs = {
        get_inference_model("minimax_h3").template_path("classic"): "cd009c729779d47df7a93182e25a685a6337f9d7",
        get_test_model("minimax_h3").template_path("classic"): "5506fff0193bbcb1ba481e42c46464c980c3828a",
    }
    for path, expected in historical_blobs.items():
        data = path.read_bytes()
        assert hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest() == expected


def test_classic_rejects_wrong_adapter_strength_and_spark():
    import copy
    classic = get_inference_model("minimax_h3").load_template("classic")
    wrong = copy.deepcopy(classic)
    wrong["148"]["inputs"]["lora_name"] = LIGHTX2V_LORA_NAME
    with pytest.raises(ValueError, match="original LightX2V"):
        submitted_sampling(wrong, "classic")
    wrong = copy.deepcopy(classic)
    wrong["148"]["inputs"]["strength_model"] = 0.9
    with pytest.raises(ValueError, match="exactly one Turbo"):
        submitted_sampling(wrong, "classic")
    wrong = copy.deepcopy(classic)
    wrong["163"] = copy.deepcopy(get_inference_model("minimax_h3").load_template("turbo")["163"])
    with pytest.raises(ValueError, match="bypass Spark"):
        submitted_sampling(wrong, "classic")


def test_lightx2v_rejects_spark_and_preserves_verified_frozen_test_workflow():
    import copy
    model = get_test_model("minimax_h3")
    graph = test_h3.build_workflow(
        model.load_template("lightx2v"), "A prompt", "candidate.safetensors",
        settings={"aspectRatio": "4:3 (Standard)", "megapixels": 0.2,
                  "duration": 6, "seed": 123, "samplingMode": "lightx2v"},
        strength_model=0.8,
    )
    assert submitted_sampling(graph, "lightx2v")["sampler"] == "er_sde"
    old_graph = copy.deepcopy(graph)
    old_graph["163"] = copy.deepcopy(model.load_template("turbo")["163"])
    with pytest.raises(ValueError, match="bypass Spark"):
        submitted_sampling(old_graph, "lightx2v")
    for node in ("124", "126"):
        old_graph[node]["inputs"]["model"] = ["163", 0]
    old_graph["123"]["inputs"]["sampler_name"] = "euler"
    with pytest.raises(ValueError, match="scheduler"):
        submitted_sampling(old_graph, "lightx2v")
    old_evidence = submitted_sampling(old_graph, "lightx2v", allow_legacy_turbo=True)
    assert old_evidence["sampler"] == "euler"
    assert old_evidence["scheduler"] == "simple"
    assert old_evidence["turboStrength"] == 1.0
    assert old_evidence["steps"] == 8


def test_classic_default_matches_both_template_paths_without_changing_legacy_choices():
    for model in (get_inference_model("minimax_h3"), get_test_model("minimax_h3")):
        assert model.TEMPLATE_PATH == model.template_path("classic")
        assert model.load_template() == model.load_template("classic")
        assert model.template_settings(model.load_template())["samplingMode"] == "classic"
        assert model.normalize_settings(model.load_template(), lambda: 4, {"samplingMode": "turbo"})["samplingMode"] == "turbo"
        assert model.normalize_settings(model.load_template(), lambda: 4, {"samplingMode": "current"})["samplingMode"] == "turbo"


def _assert_pika_reference_graph(graph):
    assert graph["123"]["inputs"]["sampler_name"] == "lcm"
    assert graph["124"]["class_type"] == "ManualSigmas"
    assert graph["124"]["inputs"]["sigmas"] == "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"
    assert graph["125"]["inputs"]["sigmas"] == ["124", 0]
    assert graph["126"]["inputs"]["model"] == ["164", 0]
    assert graph["164"]["class_type"] == "LoraLoaderModelOnly"
    assert graph["164"]["inputs"]["model"] == ["138", 0]
    assert graph["164"]["inputs"]["lora_name"].replace(chr(92), "/").split("/")[-1] == PIKA_LORA_NAME
    assert graph["164"]["inputs"]["strength_model"] == 1.0
    assert graph["131"]["inputs"]["clip"] == ["138", 1]
    assert graph["146"]["class_type"] == "ImpactWildcardProcessor"
    assert graph["131"]["inputs"]["prompt"] == ["146", 0]
    assert graph["119"]["inputs"]["vae_name"] == "minimax_h3_video_vae_int8_convrot.safetensors"
    assert graph["128"]["inputs"]["clip_name"] == "qwen3vl_32b_minimax_h3_int8_convrot.safetensors"
    assert "161" not in graph and "163" not in graph


def test_pika_generate_and_studio_keep_reference_recipe_and_wildcard_inputs():
    model = get_inference_model("minimax_h3")
    template = model.load_template("pika")
    settings = model.normalize_settings(template, lambda: 123, {"samplingMode": "pika"})
    prompt = "A {red|green} __subject__ moves."
    def resolve(name, *_):
        return "mh3/turbo/" + name if name == PIKA_LORA_NAME else name
    graph = model.build_workflow(
        template, prompt, settings,
        [{"name": "candidate.safetensors", "strength": 0.8},
         {"name": "motion.safetensors", "strength": 0.4}],
        {"first_frame": "first.png", "last_frame": "last.png"}, "test",
        lambda *_: [], resolve,
    )
    _assert_pika_reference_graph(graph)
    assert graph["138"]["inputs"]["model"] == ["127", 0]
    assert graph["138"]["inputs"]["clip"] == ["128", 0]
    assert graph["138"]["inputs"]["lora_1"] == {"on": True, "lora": "candidate.safetensors", "strength": 0.8}
    assert graph["138"]["inputs"]["lora_2"] == {"on": True, "lora": "motion.safetensors", "strength": 0.4}
    assert graph["146"]["inputs"]["wildcard_text"] == prompt
    assert graph["146"]["inputs"]["populated_text"] == prompt
    assert graph["146"]["inputs"]["seed"] == graph["129"]["inputs"]["noise_seed"] == 123
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["131"]["inputs"]["first_frame"] == ["190", 0]
    assert graph["131"]["inputs"]["last_frame"] == ["191", 0]
    evidence = submitted_sampling(graph, "pika")
    assert evidence["steps"] == 6
    assert evidence["scheduler"] == "manual"
    assert evidence["sampler"] == "lcm"
    assert evidence["sigmas"] == list(PIKA_SIGMAS)
    assert evidence["turboStrength"] == 1.0
    assert [(item["name"], item["strength"]) for item in evidence["loras"]] == [
        ("candidate.safetensors", 0.8), ("motion.safetensors", 0.4), ("mh3/turbo/" + PIKA_LORA_NAME, 1.0),
    ]
    assert model.effective_input(graph)["samplingSteps"] == 6
    assert model.effective_input(graph)["requiredLoras"] == [{"name": "mh3/turbo/" + PIKA_LORA_NAME, "strengthModel": 1.0, "strengthClip": 0.0}]
    assert model.base_loras(graph) == ["mh3/turbo/" + PIKA_LORA_NAME]
    assert template["164"]["inputs"]["lora_name"] == PIKA_LORA_NAME
    assert "lora_1" not in template["138"]["inputs"]
    assert is_acceleration_lora("mh3/turbo/" + PIKA_LORA_NAME)


@pytest.mark.parametrize("candidate", [None, "candidate.safetensors"])
def test_pika_test_uses_same_recipe_with_and_without_content_lora(candidate):
    model = get_test_model("minimax_h3")
    template = model.load_template("pika")
    # Test freezes the expanded prompt before binding it to the original wildcard node.
    def resolve(name, *_):
        return "mh3/turbo/" + name if name == PIKA_LORA_NAME else name
    resolved = model.resolve_assets(template, lambda *_: [], resolve)
    settings = model.normalize_settings(resolved, lambda: 123, {"samplingMode": "pika"})
    graph = model.build_workflow(resolved, "A red subject moves.", candidate, settings=settings, strength_model=0.8)
    _assert_pika_reference_graph(graph)
    assert graph["146"]["inputs"]["wildcard_text"] == graph["146"]["inputs"]["populated_text"] == "A red subject moves."
    assert graph["146"]["inputs"]["mode"] == "fixed"
    assert graph["129"]["inputs"]["noise_seed"] == 123
    if candidate:
        assert graph["148"]["inputs"]["model"] == ["127", 0]
        assert graph["148"]["inputs"]["lora_name"] == candidate
        assert graph["148"]["inputs"]["strength_model"] == 0.8
        assert graph["138"]["inputs"]["model"] == ["148", 0]
    else:
        assert "148" not in graph
        assert graph["138"]["inputs"]["model"] == ["127", 0]
    evidence = submitted_sampling(graph, "pika")
    assert evidence["steps"] == 6
    assert [item["name"] for item in evidence["loras"]] == ([candidate] if candidate else []) + ["mh3/turbo/" + PIKA_LORA_NAME]


@pytest.mark.parametrize("node,key,value,match", [
    ("123", "sampler_name", "euler", "requires sampler"),
    ("124", "sigmas", "1.0, 0.5, 0.0", "reference ManualSigmas"),
    ("125", "sigmas", ["other", 0], "reference ManualSigmas"),
    ("131", "prompt", "bypassed", "wildcard processor output"),
    ("164", "strength_model", 0.9, "model-only Flex"),
    ("164", "model", ["other", 0], "model-only Flex"),
    ("138", "model", ["other", 0], "LoRA loader is not connected"),
    ("126", "model", ["138", 0], "guider is not connected"),
    ("164", "model", ["127", 0], "model-only Flex"),
])
def test_pika_rejects_wrong_recipe_and_disconnected_inputs(node, key, value, match):
    graph = get_inference_model("minimax_h3").load_template("pika")
    graph[node]["inputs"][key] = value
    with pytest.raises(ValueError, match=match):
        submitted_sampling(graph, "pika")


def test_pika_rejects_other_acceleration_loras_and_missing_required_asset():
    from tool.server.inference_runtime import resolve_name
    model = get_inference_model("minimax_h3")
    graph = model.load_template("pika")
    graph["138"]["inputs"]["lora_1"] = {"on": True, "lora": PDMD_LORA_NAME, "strength": 1}
    with pytest.raises(ValueError, match="exactly one Turbo"):
        submitted_sampling(graph, "pika")
    template = model.load_template("pika")
    def available(node, field, _label):
        node_by_type = {"UNETLoader": [template["127"]["inputs"]["unet_name"]], "CLIPLoader": [template["128"]["inputs"]["clip_name"]], "VAELoader": [template["119"]["inputs"]["vae_name"], template["120"]["inputs"]["vae_name"]], "LoraLoader": []}
        return node_by_type[node]
    with pytest.raises(RuntimeError, match=PIKA_LORA_NAME):
        model.resolve_assets(template, available, resolve_name)
    with pytest.raises(RuntimeError, match=PIKA_LORA_NAME):
        get_test_model("minimax_h3").resolve_assets(get_test_model("minimax_h3").load_template("pika"), available, resolve_name)


@pytest.mark.parametrize("surface", ["generate", "studio"])
def test_pika_execution_submits_wildcards_and_persists_manual_sampling(monkeypatch, surface):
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
    settings = model.normalize_settings(model.load_template("pika"), lambda: 123, {"samplingMode": "pika"})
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
        assert persisted["samplingSteps"] == 6
        assert persisted["resolvedPrompt"] == "A red subject moves."
    else:
        def add_take(*_, **kwargs):
            persisted.update(kwargs["generated_provenance"])
            return {}, {"id": "take"}
        monkeypatch.setattr(module, "add_take_upload", add_take)
        monkeypatch.setattr(module, "execution_update_job", lambda *_, **__: None)
        assert module.execute_inference("job", request, {"storyId": "story", "sceneId": "scene"}) == {"takeId": "take"}
        assert persisted["effectiveInput"]["samplingSteps"] == 6
    assert len(submitted) == 1
    _assert_pika_reference_graph(submitted[0])
    assert submitted[0]["146"]["inputs"]["wildcard_text"] == prompt
    assert submitted[0]["146"]["inputs"]["seed"] == 123
    assert persisted["submittedSampling"]["steps"] == 6
    assert persisted["submittedSampling"]["sigmas"] == list(PIKA_SIGMAS)
    assert persisted["workflowFile"] == "minimax_h3_inference_pika_api.json"
