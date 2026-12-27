import logging

_logger = logging.getLogger(__name__)

SEED_MAX = (2 ** 32) - 1


def validate_seed(seed):
    try:
        value = int(seed)
    except (TypeError, ValueError) as exc:
        raise ValueError("Inference seed must be numeric.") from exc
    if value < 0 or value > SEED_MAX:
        raise ValueError("Inference seed must be between 0 and " + str(SEED_MAX) + ".")
    return value


def normalize_name(value):
    return str(value or "").replace("\\", "/").casefold()


def resolve_graph_assets(template, available_names, resolve_name, *, candidate_node=None):
    """Resolve filenames by loader class, never by a ComfyUI node number."""
    import copy
    graph = copy.deepcopy(template)
    specs = {
        "UNETLoader": ("unet_name", "diffusion model"),
        "CLIPLoader": ("clip_name", "CLIP model"),
        "VAELoader": ("vae_name", "VAE"),
        "CheckpointLoaderSimple": ("ckpt_name", "checkpoint"),
        "LoraLoader": ("lora_name", "LoRA"),
        "LoraLoaderModelOnly": ("lora_name", "LoRA"),
    }
    cache = {}
    def resolve(inputs, field, cls, name, label):
        literal = inputs.get(field)
        if not isinstance(literal, str) or not literal:
            return
        key = (cls, name)
        try:
            if key not in cache:
                cache[key] = available_names(cls, name, label)
            inputs[field] = resolve_name(literal, cache[key], label)
        except RuntimeError as exc:
            # The graph may contain inactive branches. No substitute is
            # chosen; ComfyUI validates the exact literal if it needs it.
            _logger.warning("Preserving workflow asset %r for ComfyUI validation: %s", literal, exc)

    for key, node in graph.items():
        if key == candidate_node:
            continue
        cls, inputs = node["class_type"], node["inputs"]
        if cls in specs:
            field, label = specs[cls]
            # Standard and model-only LoRAs share the same filename library.
            source_cls = "LoraLoader" if cls == "LoraLoaderModelOnly" else cls
            resolve(inputs, field, source_cls, field, label)
        elif cls == "Power Lora Loader (rgthree)":
            for field, slot in inputs.items():
                if field.startswith("lora_") and isinstance(slot, dict) and slot.get("on") is True and slot.get("lora"):
                    resolve(slot, "lora", "LoraLoader", "lora_name", "LoRA")
    return graph


def workflow_lora_names(workflow, *, candidate_node=None):
    from ..h3_sampling import lora_slots
    return [item["name"] for (node, _), item in lora_slots(workflow).items() if node != candidate_node]
