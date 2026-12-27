"""Read sampling provenance from the executable H3 graph.

The mode identifies a workflow; the workflow owns the actual recipe.
"""

import math

from . import workflow_templates
from .workflow_templates import node_id, optional_node, inputs as bound_inputs


TURBO_LORA_PREFIXES = ("minimax_h3_fl2v_turbo_", "minimax_h3_pdmd_", "pika_h3_flex_")


def normalize_mode(value, *, workflow=None):
    mode = str(value or "").strip().lower() or None
    return workflow_templates.normalize_mode("minimax_h3", mode, workflow)


def lora_basename(name):
    return str(name).replace(chr(92), "/").split("/")[-1].casefold()


def is_acceleration_lora(name):
    # Legacy library classification, not a rendering policy.
    return lora_basename(name).startswith(TURBO_LORA_PREFIXES)


def _literal_number(value):
    if type(value) in (int, float) and math.isfinite(value):
        return float(value)
    return None


def sampling_steps(workflow):
    node = optional_node(workflow, "scheduler")
    inputs = node.get("inputs", {})
    if node.get("class_type") == "ManualSigmas":
        sigmas = inputs.get("sigmas")
        if isinstance(sigmas, str):
            try:
                values = [float(value) for value in sigmas.split(",")]
                if len(values) >= 2 and all(math.isfinite(value) for value in values):
                    return len(values) - 1
            except ValueError:
                pass
        return None
    steps = inputs.get("steps")
    return steps if type(steps) is int and steps > 0 else None


def lora_slots(workflow):
    """Describe literal LoRA slots, not which branches the provider executes."""
    slots = {}
    for node_id, node in workflow.items():
        inputs = node["inputs"]
        node_type = node.get("class_type")
        if node_type in ("LoraLoader", "LoraLoaderModelOnly"):
            name = inputs.get("lora_name")
            if not isinstance(name, str) or not name:
                continue
            slots[(node_id, "lora_name")] = {
                "name": name,
                "strength": _literal_number(inputs.get("strength_model")),
                "strengthClip": _literal_number(inputs.get("strength_clip", 0.0)),
                "source": node_type,
            }
        elif node_type == "Power Lora Loader (rgthree)":
            for key, entry in inputs.items():
                if key.startswith("lora_") and isinstance(entry, dict) and entry.get("on") is True:
                    name = entry.get("lora")
                    if not isinstance(name, str) or not name:
                        continue
                    strength = _literal_number(entry.get("strength"))
                    clip_value = entry.get("strengthTwo")
                    slots[(node_id, key)] = {
                        "name": name,
                        "strength": strength,
                        "strengthClip": strength if clip_value is None else _literal_number(clip_value),
                        "source": "Power Lora Loader",
                    }
    return slots


def fixed_lora_slots(template, *, candidate_node=None):
    return {key for key in lora_slots(template) if key[0] != candidate_node}


def submitted_sampling(workflow, mode, *, fixed_slots):
    """Describe the bound sampling metadata and submitted LoRA configuration.

    Only disconnected WebCap task inputs are an application error. Internal
    links, branch selection, sampler compatibility and fixed asset execution
    belong to ComfyUI. A graph receipt is not execution tracing.
    """
    mode = normalize_mode(mode, workflow=workflow)
    if isinstance(workflow, workflow_templates.BoundWorkflow):
        workflow_templates.require_h3_task_connections(workflow, workflow.definition)
    scheduler = optional_node(workflow, "scheduler")
    scheduler_inputs = scheduler.get("inputs", {})
    sampler = optional_node(workflow, "sampler").get("inputs", {}).get("sampler_name")
    steps = sampling_steps(workflow)
    manual = scheduler.get("class_type") == "ManualSigmas"
    sigmas = [float(value) for value in scheduler_inputs["sigmas"].split(",")] if manual and steps is not None else None
    scheduler_name = "manual" if manual else scheduler_inputs.get("scheduler")
    conditioning = bound_inputs(workflow, "conditioning")
    clip = conditioning.get("clip")
    # This is graph connectivity, not a claim that a dynamic branch ran.
    clip_through_lora = (isinstance(clip, list) and len(clip) == 2 and
                         node_id(workflow, "contentLoras") in workflow_templates.upstream_nodes(workflow, clip[0]))
    sources = [{**item, "role": "workflow" if slot in fixed_slots else "content"}
               for slot, item in lora_slots(workflow).items()]
    fixed_loras = [item for item in sources if item["role"] == "workflow"]
    return {
        "mode": mode,
        "steps": steps,
        "sampler": sampler if isinstance(sampler, str) else None,
        "scheduler": scheduler_name if isinstance(scheduler_name, str) else None,
        "turboEnabled": bool(fixed_loras),
        "conditioningUsesLoraClip": clip_through_lora,
        "turboStrength": fixed_loras[0]["strength"] if len(fixed_loras) == 1 else None,
        "loras": sources,
        "scope": "submittedGraph",
        **({"sigmas": sigmas} if sigmas is not None else {}),
    }
