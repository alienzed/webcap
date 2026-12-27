import copy

from .common import validate_test_seed
from ..inference_models import h3 as inference_h3
from ..workflow_templates import inputs as bound_inputs
from ..inference_models.h3 import (
    OUTPUT_EXTENSIONS, ASPECT_RATIO_OPTIONS,
    normalize_sampling_mode, default_prompt, available_lora_names, resolve_assets,
)


# Former Test-only filenames identify frozen requests and retained local files.
LEGACY_WORKFLOW_FILES = {
    "current": "minimax_h3_test_api.json",
    "single": "minimax_h3_test_single_api.json",
    "no_turbo": "minimax_h3_test_no_turbo_api.json",
    "turbo": "minimax_h3_test_single_api.json",
    "classic": "minimax_h3_test_classic_api.json",
    "quality": "minimax_h3_test_no_turbo_api.json",
    "lightx2v": "minimax_h3_test_lightx2v_api.json",
    "pika": "minimax_h3_test_pika_api.json",
}


def template_settings(workflow):
    # Candidate strength is a Test task default, not the acceleration LoRA.
    return {**inference_h3.template_settings(workflow), "strength": 0.9}


def normalize_settings(workflow, new_seed, values=None):
    defaults = template_settings(workflow)
    selected = values if isinstance(values, dict) else {}
    selected_aspect = str(selected.get("aspectRatio") or defaults["aspectRatio"]).strip()
    if selected_aspect not in ASPECT_RATIO_OPTIONS:
        raise ValueError("Unsupported Test Generations aspect ratio: " + selected_aspect)
    try:
        selected_megapixels = float(defaults["megapixels"] if selected.get("megapixels") in (None, "") else selected.get("megapixels"))
        selected_duration = float(defaults["duration"] if selected.get("duration") in (None, "") else selected.get("duration"))
        selected_strength = float(defaults["strength"] if selected.get("strength") in (None, "") else selected.get("strength"))
    except (TypeError, ValueError) as exc:
        raise ValueError("Test resolution, duration, and LoRA strength must be numeric.") from exc
    seed = selected.get("seed")
    selected_seed = validate_test_seed(
        new_seed() if seed is None or str(seed).strip() == "" else seed
    )
    if selected_megapixels <= 0:
        raise ValueError("Test resolution must be greater than zero megapixels.")
    if selected_duration <= 0:
        raise ValueError("Test duration must be greater than zero seconds.")
    if selected_strength < -2 or selected_strength > 2:
        raise ValueError("Test LoRA strength must be between -2 and 2.")
    return {
        "aspectRatio": selected_aspect,
        "megapixels": selected_megapixels,
        "duration": selected_duration,
        "strength": selected_strength,
        "samplingMode": normalize_sampling_mode(selected.get("samplingMode"), workflow=workflow),
        "seed": selected_seed,
    }


def workflow_seed(workflow):
    inputs = bound_inputs(workflow, "seed") if isinstance(workflow, dict) else {}
    try:
        return int(inputs.get("noise_seed"))
    except (TypeError, ValueError) as exc:
        raise ValueError("MiniMax H3 Test Bench workflow has no usable seed.") from exc


def build_workflow(template, prompt, comfy_lora_name, settings=None, strength_model=0.9, strength_clip=None, filename_prefix=None):
    selected = dict(settings) if settings is not None else template_settings(template)
    if "seed" not in selected:
        selected["seed"] = workflow_seed(template)
    workflow = copy.deepcopy(template)
    # Test resolves wildcards once for the entire sweep before binding.
    bound_inputs(workflow, "prompt")["mode"] = "fixed"
    loras = [{"name": comfy_lora_name, "strength": strength_model,
              "strengthClip": strength_clip}] if comfy_lora_name else []
    return inference_h3.bind_task_inputs(workflow, prompt, selected, loras, {}, filename_prefix)


# Only frozen requests from the previous Test binding contract use node 148
# as a candidate. New jobs never build from these graphs.
def build_legacy_workflow(template, prompt, comfy_lora_name, settings=None, strength_model=0.9, strength_clip=1, filename_prefix=None):
    workflow = copy.deepcopy(template)
    selected = dict(settings) if settings is not None else template_settings(template)
    if "seed" not in selected:
        selected["seed"] = workflow_seed(template)
    try:
        prompt_inputs = bound_inputs(workflow, "prompt")
        prompt_inputs["wildcard_text"] = prompt
        prompt_inputs["populated_text"] = prompt
        prompt_inputs["mode"] = "fixed"
        if comfy_lora_name:
            lora_inputs = workflow["148"]["inputs"]
            lora_inputs["lora_name"] = comfy_lora_name
            lora_inputs["strength_model"] = strength_model
            lora_inputs["strength_clip"] = strength_clip
        else:
            power_inputs = bound_inputs(workflow, "contentLoras")
            power_inputs["model"] = workflow["148"]["inputs"]["model"]
            power_inputs["clip"] = workflow["148"]["inputs"]["clip"]
            workflow.pop("148", None)
        bound_inputs(workflow, "resolution")["aspect_ratio"] = selected["aspectRatio"]
        bound_inputs(workflow, "resolution")["megapixels"] = selected["megapixels"]
        bound_inputs(workflow, "duration")["value"] = selected["duration"]
        bound_inputs(workflow, "seed")["noise_seed"] = selected["seed"]
        if filename_prefix:
            bound_inputs(workflow, "output")["filename_prefix"] = str(filename_prefix)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("MiniMax H3 Test Bench workflow is missing required test inputs.") from exc
    return workflow


def find_output_ref(value):
    if isinstance(value, dict):
        filename = str(value.get("filename") or "")
        if filename.lower().endswith(OUTPUT_EXTENSIONS):
            return {
                "filename": filename,
                "subfolder": str(value.get("subfolder") or ""),
                "type": str(value.get("type") or "output"),
                "fullpath": str(value.get("fullpath") or ""),
            }
        for child in value.values():
            found = find_output_ref(child)
            if found:
                return found
    elif isinstance(value, list):
        for child in value:
            found = find_output_ref(child)
            if found:
                return found
    return None
