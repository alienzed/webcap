import copy

from .common import normalize_name, validate_seed, resolve_graph_assets, workflow_lora_names
from ..workflow_templates import node_id, inputs as bound_inputs, definition_of, normalize_mode


IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")


def default_prompt(workflow):
    inputs = bound_inputs(workflow, "prompt", "krea2_raw")
    prompt = str(inputs.get("wildcard_text") or inputs.get("populated_text") or "").strip()
    if not prompt:
        raise ValueError("Krea2 workflow has no default prompt.")
    return prompt


def template_settings(workflow):
    dimensions = str(bound_inputs(workflow, "dimensions", "krea2_raw").get("dimensions") or "")
    if not dimensions.strip():
        raise ValueError("Krea2 workflow has no dimensions.")
    return {"dimensions": dimensions}


def normalize_settings(workflow, new_seed, values=None):
    defaults = template_settings(workflow)
    selected = values if isinstance(values, dict) else {}
    dimensions = str(selected.get("dimensions") or defaults["dimensions"])
    if not dimensions.strip():
        raise ValueError("Krea2 dimensions are required.")
    seed = selected.get("seed")
    seed = validate_seed(new_seed() if seed is None or str(seed).strip() in ("", "-1") else seed)
    result = {"dimensions": dimensions, "seed": seed}
    if selected.get("samplingMode") or definition_of(workflow, "krea2_raw")["id"] != "krea2":
        result["samplingMode"] = normalize_mode("krea2_raw", selected.get("samplingMode"), workflow)
    return result


def setting_options(workflow, available_names):
    choices = available_names("SDXL Empty Latent Image (rgthree)", "dimensions", "dimensions")
    selected = template_settings(workflow)["dimensions"]
    if selected not in choices:
        choices = [selected] + [item for item in choices if item != selected]
    return {"dimensions": choices}


def available_lora_names(available_names):
    return available_names("LoraLoader", "lora_name", "LoRA")


def resolve_assets(template, available_names, resolve_name):
    return resolve_graph_assets(template, available_names, resolve_name,
                                candidate_node=node_id(template, "candidate", "krea2_raw"))


def base_loras(workflow):
    return workflow_lora_names(workflow, candidate_node=node_id(workflow, "candidate", "krea2_raw"))


def build_workflow(template, prompt, settings, loras, _uploaded_references, filename_prefix, available_names, resolve_name):
    workflow = resolve_assets(template, available_names, resolve_name)
    selected = dict(settings or {})
    prompt_inputs = bound_inputs(workflow, "prompt", "krea2_raw")
    prompt_inputs["wildcard_text"] = prompt
    prompt_inputs["populated_text"] = prompt
    prompt_inputs["seed"] = selected["seed"]
    bound_inputs(workflow, "seed", "krea2_raw")["seed"] = selected["seed"]
    bound_inputs(workflow, "dimensions", "krea2_raw")["dimensions"] = selected["dimensions"]
    bound_inputs(workflow, "output", "krea2_raw")["filename_prefix"] = filename_prefix

    power = bound_inputs(workflow, "contentLoras", "krea2_raw")
    power["model"] = bound_inputs(workflow, "candidate", "krea2_raw")["model"]
    power["clip"] = bound_inputs(workflow, "candidate", "krea2_raw")["clip"]
    workflow.pop(node_id(workflow, "candidate", "krea2_raw"), None)

    available_loras = available_lora_names(available_names)
    existing = {
        normalize_name(value.get("lora"))
        for value in power.values()
        if isinstance(value, dict) and value.get("on") is True and value.get("lora")
    }
    next_index = 1
    for item in loras or []:
        resolved = resolve_name(item.get("name"), available_loras, "LoRA")
        if normalize_name(resolved) in existing:
            raise RuntimeError("Selected LoRA is already part of the base Krea2 workflow: " + resolved)
        while "lora_" + str(next_index) in power:
            next_index += 1
        power["lora_" + str(next_index)] = {
            "on": True,
            "lora": resolved,
            "strength": float(item.get("strength", 1.0)),
        }
        existing.add(normalize_name(resolved))
        next_index += 1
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
