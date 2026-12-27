"""Read sampling provenance from the executable H3 graph.

The mode identifies a workflow; the workflow owns the actual recipe.
"""

import math


TURBO_LORA_PREFIXES = ("minimax_h3_fl2v_turbo_", "minimax_h3_pdmd_", "pika_h3_flex_")


def normalize_mode(value):
    mode = str(value or "classic").strip().lower()
    mode = {"current": "turbo", "single": "turbo", "no_turbo": "quality"}.get(mode, mode)
    if mode not in ("turbo", "lightx2v", "classic", "quality", "pika", "pika_flex"):
        raise ValueError("Unsupported H3 sampling mode: " + mode)
    return mode


def lora_basename(name):
    return str(name).replace(chr(92), "/").split("/")[-1].casefold()


def is_acceleration_lora(name):
    # Legacy library classification, not a rendering policy.
    return lora_basename(name).startswith(TURBO_LORA_PREFIXES)


def sampling_steps(workflow):
    node = workflow["124"]
    if node.get("class_type") == "ManualSigmas":
        return len(str(node["inputs"]["sigmas"]).split(",")) - 1
    return int(node["inputs"]["steps"])


def lora_slots(workflow):
    """The fixed and content slots use the same native loaders."""
    slots = {}
    for node_id, node in workflow.items():
        inputs = node["inputs"]
        node_type = node.get("class_type")
        if node_type in ("LoraLoader", "LoraLoaderModelOnly"):
            slots[(node_id, "lora_name")] = {
                "name": str(inputs["lora_name"]),
                "strength": float(inputs["strength_model"]),
                "strengthClip": float(inputs.get("strength_clip", 0.0)),
                "source": node_type,
            }
        elif node_type == "Power Lora Loader (rgthree)":
            for key, entry in inputs.items():
                if key.startswith("lora_") and isinstance(entry, dict) and entry.get("on") is True:
                    strength = float(entry["strength"])
                    clip_value = entry.get("strengthTwo")
                    slots[(node_id, key)] = {
                        "name": str(entry["lora"]),
                        "strength": strength,
                        "strengthClip": strength if clip_value is None else float(clip_value),
                        "source": "Power Lora Loader",
                    }
    return slots


def fixed_lora_slots(template, *, candidate_node=None):
    return {key for key in lora_slots(template) if key[0] != candidate_node}


def _model_chain(workflow, link):
    # Follow the existing model input chain, including optional attention patches.
    visited = set()
    while isinstance(link, list) and len(link) == 2 and link[1] == 0:
        node_id = link[0]
        if node_id not in workflow or node_id in visited:
            break
        visited.add(node_id)
        link = workflow.get(node_id, {}).get("inputs", {}).get("model")
    return visited


def submitted_sampling(workflow, mode, *, fixed_slots, allow_legacy_test_clip=False):
    """Describe the actual submitted graph, checking required task bindings.

    ComfyUI validates node types, enum choices and rendering dependencies.
    WebCap checks that its inserted prompt/LoRAs/noise reach the existing
    sampling boundary. It must not enforce a particular recipe for a mode.
    """
    mode = normalize_mode(mode)
    try:
        scheduler = workflow["124"]["inputs"]
        sampler = workflow["123"]["inputs"]["sampler_name"]
        steps = sampling_steps(workflow)
        manual = workflow["124"].get("class_type") == "ManualSigmas"
        sigmas = [float(value) for value in scheduler["sigmas"].split(",")] if manual else None
        if steps <= 0 or (manual and not all(math.isfinite(value) for value in sigmas)):
            raise ValueError("H3 workflow has invalid sampling steps or sigmas.")
        scheduler_name = "manual" if manual else scheduler["scheduler"]
        conditioning = workflow["131"]["inputs"]
        if conditioning["prompt"] != ["146", 0]:
            raise ValueError("H3 conditioning bypasses the wildcard processor output.")
        clip_through_lora = conditioning["clip"] == ["138", 1]
        if not clip_through_lora and not (allow_legacy_test_clip and conditioning["clip"] == ["128", 0]):
            raise ValueError("H3 conditioning bypasses the effective LoRA CLIP chain.")
        sample = workflow["125"]["inputs"]
        if any(sample[key] != [node_id, 0] for key, node_id in
               (("noise", "129"), ("sampler", "123"), ("sigmas", "124"), ("guider", "126"))):
            raise ValueError("H3 sampler bypasses a required noise, sampler, schedule or guider binding.")
        model = workflow["126"]["inputs"]["model"]
        model_chain = _model_chain(workflow, model)
        if "138" not in model_chain:
            raise ValueError("H3 guider bypasses the content LoRA loader.")
        if not manual and scheduler["model"] != model:
            raise ValueError("H3 scheduler is not connected to the effective model.")
        slots = lora_slots(workflow)
        if not fixed_slots.issubset(slots):
            raise ValueError("H3 workflow lost a fixed workflow LoRA.")
        sources = []
        seen = set()
        for slot, item in slots.items():
            name = item["name"].replace(chr(92), "/").casefold()
            if not name or not math.isfinite(item["strength"]) or not math.isfinite(item.get("strengthClip", 0.0)):
                raise ValueError("H3 workflow has an invalid LoRA name or strength.")
            if name in seen:
                raise ValueError("H3 workflow loads the same LoRA more than once: " + item["name"])
            seen.add(name)
            if slot[0] not in model_chain:
                raise ValueError("H3 LoRA loader is not connected to the effective model: " + item["name"])
            fixed = slot in fixed_slots
            if not fixed and is_acceleration_lora(item["name"]):
                raise ValueError("H3 acceleration LoRAs belong in the workflow, not content LoRAs.")
            sources.append({**item, "role": "workflow" if fixed else "content"})
        fixed_loras = [item for item in sources if item["role"] == "workflow"]
    except (KeyError, TypeError, OverflowError) as exc:
        raise ValueError("H3 submitted workflow has invalid sampling inputs.") from exc
    return {
        "mode": mode,
        "steps": steps,
        "sampler": sampler,
        "scheduler": scheduler_name,
        "turboEnabled": bool(fixed_loras),
        "conditioningUsesLoraClip": clip_through_lora,
        "turboStrength": fixed_loras[0]["strength"] if len(fixed_loras) == 1 else None,
        "loras": sources,
        **({"sigmas": sigmas} if manual else {}),
    }
