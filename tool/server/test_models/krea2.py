from .common import validate_test_seed
from ..inference_models.krea2 import resolve_assets
from ..workflow_templates import inputs as bound_inputs, node_id, definition_of, normalize_mode

import copy
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")


def default_prompt(workflow):
    inputs = bound_inputs(workflow, "prompt", "krea2_raw")
    prompt = str(inputs.get("wildcard_text") or inputs.get("populated_text") or "").strip()
    if not prompt:
        raise ValueError("Krea Test workflow has no default prompt in node 332.")
    return prompt


def template_settings(workflow):
    dimensions = str((bound_inputs(workflow, "dimensions", "krea2_raw").get("dimensions") or ""))
    if not dimensions.strip():
        raise ValueError("Krea Test workflow has no dimensions in node 328.")
    lora = bound_inputs(workflow, "candidate", "krea2_raw")
    return {
        "dimensions": dimensions,
        "strength": float(lora.get("strength_model") if lora.get("strength_model") is not None else 1),
    }


def normalize_settings(workflow, new_seed, values=None):
    defaults = template_settings(workflow)
    selected = values if isinstance(values, dict) else {}
    selected_dimensions = str(selected.get("dimensions") or defaults["dimensions"])
    if not selected_dimensions.strip():
        raise ValueError("Test dimensions are required.")
    try:
        selected_strength = float(defaults["strength"] if selected.get("strength") in (None, "") else selected.get("strength"))
    except (TypeError, ValueError) as exc:
        raise ValueError("Test LoRA strength must be numeric.") from exc
    if selected_strength < -2 or selected_strength > 2:
        raise ValueError("Test LoRA strength must be between -2 and 2.")
    seed = selected.get("seed")
    selected_seed = validate_test_seed(
        new_seed() if seed is None or str(seed).strip() == "" else seed
    )
    result = {
        "dimensions": selected_dimensions,
        "strength": selected_strength,
        "seed": selected_seed,
    }
    if selected.get("samplingMode") or definition_of(workflow, "krea2_raw")["id"] != "krea2":
        result["samplingMode"] = normalize_mode("krea2_raw", selected.get("samplingMode"), workflow)
    return result


def setting_options(workflow, available_names):
    choices = available_names(
        "SDXL Empty Latent Image (rgthree)",
        "dimensions",
        "dimensions",
    )
    selected = template_settings(workflow)["dimensions"]
    if selected not in choices:
        raise RuntimeError(
            "ComfyUI does not list the workflow's current Krea dimensions value: " + selected
        )
    return {"dimensions": choices}


def available_lora_names(available_names):
    return available_names("LoraLoader", "lora_name", "LoRA")



def workflow_seed(workflow):
    inputs = bound_inputs(workflow, "seed", "krea2_raw") if isinstance(workflow, dict) else {}
    try:
        return int(inputs.get("seed"))
    except (TypeError, ValueError) as exc:
        raise ValueError("Krea Test workflow has no usable seed in node 276.") from exc


def build_workflow(
    template,
    prompt,
    comfy_lora_name,
    settings=None,
    strength_model=1,
    strength_clip=1,
    filename_prefix=None,
):
    workflow = copy.deepcopy(template)
    selected = dict(settings) if settings is not None else template_settings(template)
    if "seed" not in selected:
        selected["seed"] = workflow_seed(template)
    try:
        prompt_inputs = bound_inputs(workflow, "prompt", "krea2_raw")
        prompt_inputs["wildcard_text"] = prompt
        prompt_inputs["populated_text"] = prompt
        prompt_inputs["mode"] = "fixed"

        bound_inputs(workflow, "seed", "krea2_raw")["seed"] = selected["seed"]
        bound_inputs(workflow, "dimensions", "krea2_raw")["dimensions"] = selected["dimensions"]

        if comfy_lora_name:
            candidate_inputs = bound_inputs(workflow, "candidate", "krea2_raw")
            candidate_inputs["lora_name"] = comfy_lora_name
            candidate_inputs["strength_model"] = strength_model
            candidate_inputs["strength_clip"] = strength_clip
        else:
            power_inputs = bound_inputs(workflow, "contentLoras", "krea2_raw")
            power_inputs["model"] = bound_inputs(workflow, "candidate", "krea2_raw")["model"]
            power_inputs["clip"] = bound_inputs(workflow, "candidate", "krea2_raw")["clip"]
            workflow.pop(node_id(workflow, "candidate", "krea2_raw"), None)

        if filename_prefix:
            bound_inputs(workflow, "output", "krea2_raw")["filename_prefix"] = str(filename_prefix)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("Krea Test workflow is missing required Test bindings.") from exc
    return workflow


def find_output_ref(value):
    if isinstance(value, dict):
        filename = str(value.get("filename") or "")
        if filename.lower().endswith(IMAGE_EXTENSIONS):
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
