import copy

from ..h3_sampling import normalize_mode as normalize_sampling_mode, sampling_steps

from .common import normalize_name, validate_seed


WORKFLOW_FILES = {"turbo": "minimax_h3_inference_single_api.json", "lightx2v": "minimax_h3_inference_lightx2v_api.json", "classic": "minimax_h3_inference_classic_api.json", "quality": "minimax_h3_inference_no_turbo_api.json", "pika": "minimax_h3_inference_pika_api.json", "pika_flex": "minimax_h3_inference_pika_flex_api.json"}

# These are the existing task input boundaries, not rendering policy.
WORKFLOW_BINDINGS = (
    ("146", "ImpactWildcardProcessor", ("wildcard_text", "populated_text", "mode", "seed")),
    ("115", "ResolutionSelector", ("aspect_ratio", "megapixels")),
    ("133", "PrimitiveFloat", ("value",)),
    ("129", "RandomNoise", ("noise_seed",)),
    ("138", "Power Lora Loader (rgthree)", ("model", "clip")),
    ("131", "MiniMaxH3ImageToVideo", ("prompt", "clip")),
    ("141", "VHS_VideoCombine", ("filename_prefix",)),
)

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
    inputs = ((workflow.get("146") or {}).get("inputs") or {})
    prompt = str(inputs.get("wildcard_text") or inputs.get("populated_text") or "").strip()
    if not prompt:
        raise ValueError("MiniMax H3 workflow has no default prompt.")
    return prompt


def template_settings(workflow):
    resolution = ((workflow.get("115") or {}).get("inputs") or {})
    duration = ((workflow.get("133") or {}).get("inputs") or {})
    return {
        "aspectRatio": str(resolution.get("aspect_ratio") or "").strip(),
        "megapixels": float(resolution.get("megapixels") or 0),
        "duration": float(duration.get("value") or 0),
        "samplingMode": "classic",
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
        "samplingMode": normalize_sampling_mode(selected.get("samplingMode")),
        "seed": seed,
    }


def setting_options(_workflow, _available_names):
    return {"aspectRatio": list(ASPECT_RATIO_OPTIONS)}


def available_lora_names(available_names):
    return available_names("LoraLoader", "lora_name", "LoRA")


def resolve_assets(template, available_names, resolve_name, *, candidate_node=None):
    workflow = copy.deepcopy(template)
    specs = (
        ("127", "UNETLoader", "unet_name", "diffusion model"),
        ("128", "CLIPLoader", "clip_name", "CLIP model"),
        ("119", "VAELoader", "vae_name", "video VAE"),
        ("120", "VAELoader", "vae_name", "audio VAE"),
    )
    cache = {}
    try:
        for node_id, node_type, input_name, label in specs:
            inputs = workflow[node_id]["inputs"]
            key = (node_type, input_name)
            if key not in cache:
                cache[key] = available_names(node_type, input_name, label)
            inputs[input_name] = resolve_name(inputs[input_name], cache[key], label)
        fixed_nodes = [
            workflow[node_id]["inputs"] for node_id in ("148", "164")
            if node_id in workflow and node_id != candidate_node
        ]
        fixed_power = [
            value for value in workflow["138"]["inputs"].values()
            if isinstance(value, dict) and value.get("on") is True and str(value.get("lora") or "").strip()
        ]
        if fixed_nodes or fixed_power:
            available_loras = available_lora_names(available_names)
            for inputs in fixed_nodes:
                inputs["lora_name"] = resolve_name(inputs["lora_name"], available_loras, "LoRA")
            for entry in fixed_power:
                entry["lora"] = resolve_name(entry["lora"], available_loras, "LoRA")
    except (KeyError, TypeError) as exc:
        raise ValueError("MiniMax H3 workflow is missing required model inputs.") from exc
    return workflow


def base_loras(workflow):
    names = [
        str(inputs["lora_name"]).strip()
        for node_id in ("148", "164")
        if (inputs := (workflow.get(node_id) or {}).get("inputs") or {}).get("lora_name")
    ]
    names.extend(
        str(value["lora"]) for value in workflow["138"]["inputs"].values()
        if isinstance(value, dict) and value.get("on") is True and value.get("lora")
    )
    return names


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
    prompt_inputs = workflow["146"]["inputs"]
    prompt_inputs["wildcard_text"] = prompt
    prompt_inputs["populated_text"] = prompt
    prompt_inputs["seed"] = selected["seed"]
    workflow["115"]["inputs"]["aspect_ratio"] = selected["aspectRatio"]
    workflow["115"]["inputs"]["megapixels"] = selected["megapixels"]
    workflow["133"]["inputs"]["value"] = selected["duration"]
    workflow["129"]["inputs"]["noise_seed"] = selected["seed"]
    if filename_prefix is not None:
        workflow["141"]["inputs"]["filename_prefix"] = filename_prefix

    power = workflow["138"]["inputs"]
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

    for role, node_id in {"first_frame": "190", "last_frame": "191"}.items():
        image_name = str((uploaded_references or {}).get(role) or "").strip()
        if not image_name:
            continue
        if node_id in workflow:
            raise ValueError("H3 workflow occupies reserved reference insertion node " + node_id)
        workflow[node_id] = {
            "inputs": {"image": image_name},
            "class_type": "LoadImage",
            "_meta": {"title": "Generate " + role.replace("_", " ")},
        }
        workflow["131"]["inputs"][role] = [node_id, 0]
    return workflow


def effective_input(workflow, *, fixed_slots=None):
    prompt_inputs = ((workflow.get("146") or {}).get("inputs") or {})
    resolution = ((workflow.get("115") or {}).get("inputs") or {})
    duration = ((workflow.get("133") or {}).get("inputs") or {})
    noise = ((workflow.get("129") or {}).get("inputs") or {})
    power = ((workflow.get("138") or {}).get("inputs") or {})

    references = {}
    for role, node_id in {"first_frame": "190", "last_frame": "191"}.items():
        inputs = ((workflow.get(node_id) or {}).get("inputs") or {})
        image = str(inputs.get("image") or "").strip()
        if image:
            references[role] = image

    loras = []
    fixed_power_loras = []
    for key, value in power.items():
        if not isinstance(value, dict) or value.get("on") is not True:
            continue
        name = str(value.get("lora") or "").strip()
        if not name:
            continue
        strength = value.get("strength", 1.0)
        strength = 1.0 if strength in (None, "") else float(strength)
        clip_value = value.get("strengthTwo")
        strength_clip = strength if clip_value is None else float(clip_value)
        if fixed_slots is not None and ("138", key) in fixed_slots:
            fixed_power_loras.append({"name": name, "strengthModel": strength, "strengthClip": strength_clip})
        else:
            loras.append({"name": name, "strength": strength, **({"strengthClip": strength_clip} if strength_clip != strength else {})})

    turbo = ((workflow.get("148") or {}).get("inputs") or {})
    required_loras = ([{
        "name": str(turbo.get("lora_name") or ""),
        "strengthModel": float(turbo.get("strength_model", 1.0)),
        "strengthClip": float(turbo.get("strength_clip", 1.0)),
    }] if turbo.get("lora_name") else [])

    pika = ((workflow.get("164") or {}).get("inputs") or {})
    if pika.get("lora_name"):
        required_loras.append({
            "name": str(pika["lora_name"]),
            "strengthModel": float(pika["strength_model"]),
            "strengthClip": 0.0,
        })

    required_loras.extend(fixed_power_loras)
    assets = {}
    for node_id, key, label in (
        ("127", "unet_name", "diffusion"),
        ("128", "clip_name", "textEncoder"),
        ("119", "vae_name", "videoVae"),
        ("120", "vae_name", "audioVae"),
    ):
        value = ((workflow.get(node_id) or {}).get("inputs") or {}).get(key)
        if value:
            assets[label] = str(value)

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
    if "124" in workflow:
        effective["samplingSteps"] = sampling_steps(workflow)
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
