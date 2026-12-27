"""Form and JSON editor for executable inference graphs."""

import hashlib
import json
import math
import os
import tempfile
from threading import Lock

from . import inference_models, test_models, workflow_templates, inference_runtime


_lock = Lock()

# Only literal, existing recipe inputs. Other nodes/inputs remain editable in
# the API JSON. This is not a graph interpreter or a second recipe format.
_FIELDS = {
    "UNETLoader": {"unet_name": ("Diffusion model", "text", True)},
    "CLIPLoader": {"clip_name": ("Text encoder", "text", True)},
    "VAELoader": {"vae_name": ("VAE", "text", True)},
    "CheckpointLoaderSimple": {"ckpt_name": ("Checkpoint", "text", True)},
    "LoraLoader": {
        "lora_name": ("Workflow LoRA", "text", True),
        "strength_model": ("Model strength", "number", False),
        "strength_clip": ("CLIP strength", "number", False),
    },
    "LoraLoaderModelOnly": {
        "lora_name": ("Workflow LoRA", "text", True),
        "strength_model": ("Model strength", "number", False),
    },
    "KSamplerSelect": {"sampler_name": ("Sampler", "text", True)},
    "BasicScheduler": {
        "scheduler": ("Scheduler", "text", True),
        "steps": ("Steps", "integer", False),
        "denoise": ("Denoise", "number", False),
    },
    "ManualSigmas": {"sigmas": ("Sigmas", "sigmas", False)},
    "ClownsharKSampler_Beta": {
        "sampler_name": ("Sampler", "text", True),
        "scheduler": ("Scheduler", "text", True),
        "steps": ("Steps", "integer", False),
        "denoise": ("Denoise", "number", False),
    },
}


def _catalog():
    entries = {}
    surfaces = [
        ("Generate / Studio", inference_models.supported_models()),
        ("Test Generations", [test_models.get_test_model(i) for i in test_models.supported_profile_ids()]),
    ]
    for surface, models in surfaces:
        for model in models:
            modes = getattr(model.adapter, "WORKFLOW_FILES", None)
            for mode in (sorted(modes, key=lambda mode: mode != "classic") if modes else (None,)):
                if mode == "turbo":  # PDMD is retired from active workflow choices.
                    continue
                path = model.template_path(mode)
                entry = entries.setdefault(path.name, {
                    "id": path.name, "label": model.profile["label"] + (f" — {'Pika HD' if mode == 'pika' else 'Pika Flex' if mode == 'pika_flex' else 'LightX2V' if mode == 'lightx2v' else mode.title()}" if mode else ""),
                    "models": [], "surfaces": [],
                })
                entry["models"].append((model, mode))
                entry["surfaces"].append(surface)
    return entries


def catalog():
    return [
        {"id": e["id"], "label": e["label"] + " (" + ", ".join(e["surfaces"]) + ")"}
        for e in _catalog().values()
    ]


def _entry(workflow_id):
    entry = _catalog().get(workflow_id)
    if entry is None:
        raise ValueError("Unknown inference workflow: " + str(workflow_id))
    return entry


def _local_path(entry):
    return workflow_templates.inference_workflows_root() / entry["id"]


def _load(entry):
    # Validate every registered use of this graph, including shared recipes.
    model, mode = entry["models"][0]
    graph = model.load_template(mode)
    for other, _ in entry["models"][1:]:
        workflow_templates.require_bindings(graph, other.adapter.WORKFLOW_BINDINGS)
    return graph


def _revision(graph):
    return hashlib.sha256(json.dumps(graph, separators=(",", ":")).encode()).hexdigest()


def _fields(entry, graph):
    # The standard LoRA loader used as an explicit task binding is a candidate
    # slot, not a fixed/acceleration LoRA. Other existing loaders are recipe.
    candidates = {
        node_id for model, _ in entry["models"]
        for node_id, node_type, _ in model.adapter.WORKFLOW_BINDINGS
        if node_type == "LoraLoader"
    }
    fields = []

    def add(node_id, title, path, value, spec, source=None):
        label, kind, choices = spec
        # Links and unknown widget shapes must be edited in the native graph.
        if isinstance(value, (dict, list)) or value is None:
            return
        fields.append({
            "id": ".".join((node_id, *path)), "node": node_id, "path": path,
            "group": title, "label": label, "kind": kind, "value": value,
            "choices": list(source) if choices and source else None,
        })

    asset_types = ("UNETLoader", "CheckpointLoaderSimple", "CLIPLoader", "VAELoader")
    lora_types = ("LoraLoader", "LoraLoaderModelOnly", "Power Lora Loader (rgthree)")
    def order(item):
        node_type = item[1]["class_type"]
        if node_type in asset_types:
            return asset_types.index(node_type)
        return len(asset_types) if node_type in lora_types else len(asset_types) + 1

    for node_id, node in sorted(graph.items(), key=order):
        if node_id in candidates:
            continue
        node_type = node["class_type"]
        inputs = node["inputs"]
        metadata = node.get("_meta")
        title = (metadata.get("title") if isinstance(metadata, dict) else None) or node_type
        title = f"{title} (#{node_id})"
        for key, spec in _FIELDS.get(node_type, {}).items():
            if key in inputs:
                group = title
                if node_type in asset_types:
                    group = "Model assets"
                    label = title if node_type == "VAELoader" else f"{spec[0]} (#{node_id})"
                    spec = (label, *spec[1:])
                add(node_id, group, [key], inputs[key], spec, (node_type, key))
        if node_type == "Power Lora Loader (rgthree)":
            for key, slot in inputs.items():
                if not key.startswith("lora_") or not isinstance(slot, dict) or not slot.get("lora"):
                    continue
                group = f"Workflow LoRA (#{node_id}, {key})"
                for field, spec in (
                    ("lora", ("Workflow LoRA", "text", True)),
                    ("strength", ("Strength", "number", False)),
                    ("on", ("Enabled", "boolean", False)),
                ):
                    if field in slot:
                        add(node_id, group, [key, field], slot[field], spec, ("LoraLoader", "lora_name"))
    return fields


def _describe(entry, graph):
    fields = _fields(entry, graph)
    for field in fields:
        _validated(field, field["value"])
    # Keep even 64-bit workflow integers exact: browsers receive JSON as text.
    return {"json": json.dumps(graph, ensure_ascii=False, indent=2, allow_nan=False),
            "fields": fields}


def details(workflow_id):
    entry = _entry(workflow_id)
    path = _local_path(entry)
    result = {"id": workflow_id, "path": str(path), "override": path.exists()}
    model, mode = entry["models"][0]
    if model.PROFILE_ID == "minimax_h3":
        old_name = test_models.get_test_model(model.PROFILE_ID).LEGACY_WORKFLOW_FILES.get(mode)
        old_path = path.with_name(old_name) if old_name else None
        if old_path is not None and old_path.exists():
            # A separate Test override may not be equivalent to production.
            # Keep it for manual review instead of guessing or overwriting.
            result["previousTestOverride"] = str(old_path)
    try:
        graph = _load(entry)
        return {**result, "revision": _revision(graph), **_describe(entry, graph)}
    except (ValueError, OSError) as exc:
        # A broken local file must still be resettable, never silently ignored.
        return {**result, "error": str(exc), "fields": []}


def choices(workflow_id, node_type, input_name):
    _entry(workflow_id)
    # The source pair comes from the extracted draft field, not the saved graph:
    # JSON edits can add or move nodes before the user saves.
    spec = _FIELDS.get(node_type, {}).get(input_name)
    if not spec or not spec[2]:
        raise ValueError("This workflow input does not have ComfyUI choices.")
    return inference_runtime.available_names(node_type, input_name, spec[0])


def _validated(field, value):
    kind = field["kind"]
    valid = False
    if kind == "boolean":
        valid = type(value) is bool
    elif kind == "integer":
        valid = type(value) is int and value > 0
    elif kind == "number":
        valid = type(value) in (int, float) and math.isfinite(value)
        if field["path"][-1] == "denoise":
            valid = valid and 0 <= value <= 1
    elif isinstance(value, str) and value.strip():
        valid = True
        if kind == "sigmas":
            try:
                sigmas = [float(s) for s in value.split(",")]
                valid = len(sigmas) >= 2 and all(math.isfinite(s) and s >= 0 for s in sigmas)
            except ValueError:
                valid = False
    if not valid:
        raise ValueError("Invalid value for " + field["group"] + " — " + field["label"])
    return value


def _edited_graph(entry, graph, changes, json_text):
    if json_text is not None or graph is None:
        if not isinstance(json_text, str):
            raise ValueError("Workflow JSON must be text.")
        graph = workflow_templates.validate_workflow(json.loads(json_text))
        for model, _ in entry["models"]:
            workflow_templates.require_bindings(graph, model.adapter.WORKFLOW_BINDINGS)
    if not isinstance(changes, dict):
        raise ValueError("Workflow changes must be an object.")
    allowed = {f["id"]: f for f in _fields(entry, graph)}
    for key, value in changes.items():
        if key not in allowed:
            raise ValueError("Not an editable workflow input: " + key)
        field = allowed[key]
        value = _validated(field, value)
        target = graph[field["node"]]["inputs"]
        for part in field["path"][:-1]:
            target = target[part]
        target[field["path"][-1]] = value
    return graph


def preview(workflow_id, changes, json_text):
    entry = _entry(workflow_id)
    return _describe(entry, _edited_graph(entry, None, changes, json_text))


def save(workflow_id, revision, changes, json_text=None):
    entry = _entry(workflow_id)
    with _lock:
        graph = _load(entry)
        if revision != _revision(graph):
            raise ValueError("Workflow changed since it was opened. Reload before saving.")
        graph = _edited_graph(entry, graph, changes, json_text)
        _describe(entry, graph)
        if _revision(graph) != revision:
            path = _local_path(entry)
            path.parent.mkdir(parents=True, exist_ok=True)
            # Atomic replace means a new render sees the old or new graph, never
            # a half-written JSON file. Never edit packaged templates.
            tmp = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
                    tmp = handle.name
                    json.dump(graph, handle, ensure_ascii=False, indent=2, allow_nan=False)
                    handle.write("\n")
                os.replace(tmp, path)
            finally:
                if tmp is not None and os.path.exists(tmp):
                    os.unlink(tmp)
        return details(workflow_id)


def reset(workflow_id):
    entry = _entry(workflow_id)
    with _lock:
        _local_path(entry).unlink(missing_ok=True)
        return details(workflow_id)
