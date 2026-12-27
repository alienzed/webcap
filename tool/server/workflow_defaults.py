"""Form and JSON editor for executable inference graphs."""

import json
import math
import os
import tempfile
import re
import shutil
from pathlib import Path

from . import workflow_templates, inference_runtime


_lock = workflow_templates.workflow_lock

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
    return [e for e in workflow_templates.catalog_entries() if not e["definition"].get("retired")]


def catalog():
    return [
        {"id": e["definition"]["id"], "label": e["definition"]["label"],
         "modelId": e["definition"].get("modelId"), "kind": e["kind"],
         "custom": e["kind"] != "factory", **({"error": e["error"]} if e.get("error") else {})}
        for e in _catalog()
    ]


def _entry(workflow_id):
    matches = [e for e in _catalog() if e["definition"]["id"] == workflow_id]
    if len(matches) != 1:
        raise ValueError("Unknown or ambiguous inference workflow: " + str(workflow_id))
    return matches[0]


def _revision(graph):
    return workflow_templates.fingerprint(graph, graph.definition)


def _fields(entry, graph):
    # The standard LoRA loader used as an explicit task binding is a candidate
    # slot, not a fixed/acceleration LoRA. Other existing loaders are recipe.
    definition = graph.definition
    candidates = {definition["nodes"].get("candidate")}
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
    # Selector labels/values come from the binding file, not WebCap or a
    # guessed node title. The literal default stays in the executable graph.
    for control in definition.get("controls", []):
        node_id, key = control["node"], control["input"]
        value = graph[node_id]["inputs"][key]
        field_id = node_id + "." + key
        fields = [field for field in fields if field["id"] != field_id]
        fields.append({"id": field_id, "node": node_id, "path": [key],
                       "group": "Workflow controls", "label": control["label"],
                       "kind": "enum", "value": value, "enumOptions": control["options"]})
    return fields


def _describe(entry, graph):
    fields = _fields(entry, graph)
    for field in fields:
        _validated(field, field["value"])
    # Keep even 64-bit workflow integers exact: browsers receive JSON as text.
    return {"json": json.dumps(graph, ensure_ascii=False, indent=2, allow_nan=False),
            "bindings": json.dumps(graph.definition, ensure_ascii=False, indent=2, allow_nan=False),
            "fields": fields}


def details(workflow_id):
    entry = _entry(workflow_id)
    d = entry["definition"]
    result = {"id": workflow_id, "label": d["label"], "kind": entry["kind"],
              "path": str(entry["path"]), "bindingPath": str(entry["bindingPath"])}
    try:
        graph = workflow_templates.load_entry(entry)
        return {**result, "revision": _revision(graph), **_describe(entry, graph)}
    except (ValueError, OSError) as exc:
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
    if kind == "enum":
        valid = any(type(value) is type(o["value"]) and value == o["value"] for o in field["enumOptions"])
    elif kind == "boolean":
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


def _edited_graph(entry, graph, changes, json_text, bindings_text=None):
    if json_text is not None or graph is None:
        if not isinstance(json_text, str):
            raise ValueError("Workflow JSON must be text.")
        graph = workflow_templates.validate_workflow(json.loads(json_text))
    definition = json.loads(bindings_text) if bindings_text is not None else entry["definition"]
    workflow_templates.validate_definition(definition)
    original = entry["definition"]
    if any(definition[k] != original[k] for k in ("id", "modelId")):
        raise ValueError("A mode's ID and model family cannot change in the editor.")
    graph = workflow_templates.bind_workflow(graph, definition)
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


def preview(workflow_id, changes, json_text, bindings=None):
    entry = _entry(workflow_id)
    return _describe(entry, _edited_graph(entry, None, changes, json_text, bindings))


def _new_id(label):
    slug = re.sub(r"[^a-z0-9]+", "-", label.casefold()).strip("-")[:60] or "custom"
    ids = {e["definition"]["id"] for e in workflow_templates.catalog_entries()} | {"current", "single", "no_turbo"}
    root = workflow_templates.inference_workflows_root()
    mode_id = slug
    index = 2
    while mode_id in ids or (root / mode_id).exists():
        mode_id = f"{slug}-{index}"
        index += 1
    return mode_id


def _write_pair(directory, graph, *, new):
    """Validate before touching disk. Publish new pairs as a directory; edit
    existing pairs under the same lock used by readers, retaining old bytes
    for rollback on a failed second replacement."""
    root = directory.parent
    root.mkdir(parents=True, exist_ok=True)
    staged = Path(tempfile.mkdtemp(prefix=".workflow-", dir=root))
    names = ("workflow.json", "bindings.json")
    try:
        for name, value in zip(names, (graph, graph.definition)):
            (staged / name).write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        if new:
            if directory.exists():
                raise ValueError("A workflow with that ID already exists.")
            os.replace(staged, directory)
            return
        before = {name: (directory / name).read_bytes() for name in names}
        written = []
        try:
            for name in names:
                os.replace(staged / name, directory / name)
                written.append(name)
        except OSError:
            for name in written:
                (staged / name).write_bytes(before[name])
                os.replace(staged / name, directory / name)
            raise
    finally:
        if staged.exists():
            shutil.rmtree(staged)


def save(workflow_id, revision, changes, json_text=None, bindings=None, name=None, *, duplicate=False):
    with _lock:
        entry = _entry(workflow_id)
        graph = workflow_templates.load_entry(entry)
        if revision != _revision(graph):
            raise ValueError("Workflow changed since it was opened. Reload before saving.")
        graph = _edited_graph(entry, graph, changes, json_text, bindings)
        create = entry["kind"] != "custom" or duplicate
        if create:
            label = str(name or "").strip()
            if not label:
                raise ValueError("Enter a name for the new custom mode.")
            mode_id = _new_id(label)
            d = {**graph.definition, "id": mode_id, "label": label}
            for key in ("default", "retired", "order"):
                d.pop(key, None)
            graph = workflow_templates.bind_workflow(graph, d)
            directory = workflow_templates.inference_workflows_root() / mode_id
        else:
            mode_id = workflow_id
            if graph.definition.get("default") or graph.definition.get("retired"):
                raise ValueError("Custom modes cannot be factory defaults or retired.")
            directory = entry["path"].parent
        _describe(entry, graph)
        _write_pair(directory, graph, new=create)
        return details(mode_id)


def delete(workflow_id):
    with _lock:
        entry = _entry(workflow_id)
        if entry["kind"] == "factory":
            raise ValueError("Factory workflows cannot be deleted.")
        # Never delete additional files the author may keep beside the pair.
        entry["path"].unlink(missing_ok=True)
        if entry["kind"] == "custom":
            entry["bindingPath"].unlink(missing_ok=True)
            if not any(entry["path"].parent.iterdir()):
                entry["path"].parent.rmdir()
        return {"deleted": workflow_id}
