import copy

from ..h3_sampling import normalize_mode as normalize_sampling_mode, sampling_steps, lora_slots
from ..workflow_templates import definition_of, node_id, optional_node, inputs as bound_inputs

from .common import normalize_name, validate_seed, resolve_graph_assets, workflow_lora_names


OUTPUT_EXTENSIONS = (".mp4",)
ASPECT_RATIO_OPTIONS = (
    "1:1 (Square)",
    "2:3 (Portrait Photo)",
    "3:2 (Photo)",
    "3:4 (Portrait Standard)",
    "4:3 (Standard)",
    "9:16 (Portrait Widescreen)",
    "16:9 (Widescreen)",
    "21:9 (Ultrawide)",
)


def default_prompt(workflow):
    inputs = bound_inputs(workflow, "prompt")
    prompt = str(inputs.get("wildcard_text") or inputs.get("populated_text") or "").strip()
    if not prompt:
        raise ValueError("MiniMax H3 workflow has no default prompt.")
    return prompt


def template_settings(workflow):
    resolution = bound_inputs(workflow, "resolution")
    duration = bound_inputs(workflow, "duration")
    return {
        "aspectRatio": str(resolution.get("aspect_ratio") or "").strip(),
        "megapixels": float(resolution.get("megapixels") or 0),
        "duration": float(duration.get("value") or 0),
        "samplingMode": definition_of(workflow)["id"],
    }


def normalize_settings(workflow, new_seed, values=None):
    defaults = template_settings(workflow)
    selected = values if isinstance(values, dict) else {}
    aspect = str(selected.get("aspectRatio") or defaults["aspectRatio"]).strip()
    if aspect not in ASPECT_RATIO_OPTIONS:
        raise ValueError("Unsupported MiniMax H3 aspect ratio: " + aspect)
    try:
        megapixels = float(defaults["megapixels"] if selected.get("megapixels") in (None, "") else selected.get("megapixels"))
        duration = float(defaults["duration"] if selected.get("duration") in (None, "") else selected.get("duration"))
        seed = selected.get("seed")
        seed = validate_seed(new_seed() if seed is None or str(seed).strip() in ("", "-1") else seed)
    except (TypeError, ValueError) as exc:
        raise ValueError("H3 resolution, duration, and seed must be numeric.") from exc
    if megapixels <= 0:
        raise ValueError("H3 resolution must be greater than zero megapixels.")
    if duration < 3 or duration > 15:
        raise ValueError("MiniMax H3 duration must be between 3 and 15 seconds.")
    return {
        "aspectRatio": aspect,
        "megapixels": megapixels,
        "duration": duration,
        "samplingMode": normalize_sampling_mode(selected.get("samplingMode"), workflow=workflow),
        "seed": seed,
    }


def setting_options(_workflow, _available_names):
    return {"aspectRatio": list(ASPECT_RATIO_OPTIONS)}


def available_lora_names(available_names):
    return available_names("LoraLoader", "lora_name", "LoRA")


def resolve_assets(template, available_names, resolve_name, *, candidate_node=None):
    return resolve_graph_assets(template, available_names, resolve_name, candidate_node=candidate_node)


def base_loras(workflow):
    return workflow_lora_names(workflow)


def build_workflow(template, prompt, settings, loras, uploaded_references, filename_prefix, available_names, resolve_name):
    workflow = resolve_assets(template, available_names, resolve_name)
    available_loras = available_lora_names(available_names)
    resolved_loras = [
        {**item, "name": resolve_name(item.get("name"), available_loras, "LoRA")}
        for item in loras or []
    ]
    return bind_task_inputs(workflow, prompt, settings, resolved_loras, uploaded_references, filename_prefix)


def bind_task_inputs(workflow, prompt, settings, loras, uploaded_references, filename_prefix):
    """Bind the same task inputs to an asset-resolved graph on all H3 surfaces."""
    selected = dict(settings or {})
    prompt_inputs = bound_inputs(workflow, "prompt")
    prompt_inputs["wildcard_text"] = prompt
    prompt_inputs["populated_text"] = prompt
    prompt_inputs["seed"] = selected["seed"]
    bound_inputs(workflow, "resolution")["aspect_ratio"] = selected["aspectRatio"]
    bound_inputs(workflow, "resolution")["megapixels"] = selected["megapixels"]
    bound_inputs(workflow, "duration")["value"] = selected["duration"]
    bound_inputs(workflow, "seed")["noise_seed"] = selected["seed"]
    if filename_prefix is not None:
        bound_inputs(workflow, "output")["filename_prefix"] = filename_prefix

    power = bound_inputs(workflow, "contentLoras")
    existing = {normalize_name(name) for name in base_loras(workflow)}
    next_index = 1
    for item in loras or []:
        resolved = item["name"]
        if normalize_name(resolved) in existing:
            raise RuntimeError("Selected LoRA is already part of the required H3 workflow: " + resolved)
        while "lora_" + str(next_index) in power:
            next_index += 1
        slot = {"on": True, "lora": resolved, "strength": float(item.get("strength", 1.0))}
        # rgthree uses strength for both MODEL and CLIP unless strengthTwo
        # is explicitly supplied. Keep the single-strength task contract.
        clip_strength = item.get("strengthClip")
        if clip_strength is not None and float(clip_strength) != slot["strength"]:
            slot["strengthTwo"] = float(clip_strength)
        power["lora_" + str(next_index)] = slot
        existing.add(normalize_name(resolved))
        next_index += 1

    for role in ("first_frame", "last_frame"):
        image_name = str((uploaded_references or {}).get(role) or "").strip()
        if not image_name:
            continue
        ref_id = definition_of(workflow).get("referenceIds", {}).get(role)
        if not ref_id or ref_id in workflow:
            ref_id = str(max((int(k) for k in workflow if k.isdecimal()), default=0) + 1)
        workflow[ref_id] = {
            "inputs": {"image": image_name},
            "class_type": "LoadImage",
            "_meta": {"title": "Generate " + role.replace("_", " ")},
        }
        bound_inputs(workflow, "conditioning")[role] = [ref_id, 0]
    return workflow


def effective_input(workflow, *, fixed_slots=None):
    prompt_inputs = bound_inputs(workflow, "prompt")
    resolution = bound_inputs(workflow, "resolution")
    duration = bound_inputs(workflow, "duration")
    noise = bound_inputs(workflow, "seed")

    references = {}
    for role in ("first_frame", "last_frame"):
        link = bound_inputs(workflow, "conditioning").get(role)
        if isinstance(link, list) and len(link) == 2:
            image = str(workflow.get(link[0], {}).get("inputs", {}).get("image") or "").strip()
            if image:
                references[role] = image

    loras, required_loras = [], []
    power_id = node_id(workflow, "contentLoras")
    for slot, item in lora_slots(workflow).items():
        name, strength, clip_strength = item["name"], item["strength"], item["strengthClip"]
        if slot[0] != power_id or (fixed_slots is not None and slot in fixed_slots):
            required_loras.append({"name": name, "strengthModel": strength, "strengthClip": clip_strength})
        else:
            loras.append({"name": name, "strength": strength, **({"strengthClip": clip_strength} if clip_strength != strength else {})})
    assets = {}
    for role, key in (("diffusion", "unet_name"), ("textEncoder", "clip_name"),
                      ("videoVae", "vae_name"), ("audioVae", "vae_name")):
        value = optional_node(workflow, role).get("inputs", {}).get(key)
        if isinstance(value, str) and value:
            assets[role] = str(value)

    effective = {
        "prompt": str(prompt_inputs.get("populated_text") or prompt_inputs.get("wildcard_text") or ""),
        "promptMode": str(prompt_inputs.get("mode") or ""),
        "seed": noise.get("noise_seed"),
        "aspectRatio": str(resolution.get("aspect_ratio") or ""),
        "megapixels": resolution.get("megapixels"),
        "durationSeconds": duration.get("value"),
        "references": references,
        "requiredLoras": required_loras,
        "assets": assets,
        "loras": loras,
    }
    if (steps := sampling_steps(workflow)) is not None:
        effective["samplingSteps"] = steps
    return effective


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
