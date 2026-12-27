"""Discover graph/binding pairs and load executable ComfyUI graphs.

Bindings identify task boundaries only. They never carry rendering defaults.
"""
import copy
import hashlib
import json
import re
from pathlib import Path
from threading import RLock

from .config import inference_workflows_root

TEMPLATE_ROOT = Path(__file__).resolve().parents[1] / "templates" / "comfyui"
workflow_lock = RLock()
_MODE_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,79}")
_ALIASES = {"current": "turbo", "single": "turbo", "no_turbo": "quality"}
# Supported task operations, not graph layouts. Different node IDs are data.
_COMMON = {
    "prompt": (("ImpactWildcardProcessor",), ("wildcard_text", "populated_text", "mode", "seed")),
    "contentLoras": (("Power Lora Loader (rgthree)",), ("model", "clip")),
}
_ROLE_SPECS = {
    "minimax_h3": {
        **_COMMON,
        "resolution": (("ResolutionSelector",), ("aspect_ratio", "megapixels")),
        "duration": (("PrimitiveFloat",), ("value",)),
        "seed": (("RandomNoise",), ("noise_seed",)),
        "conditioning": (("MiniMaxH3ImageToVideo",), ("prompt", "clip")),
        "output": (("VHS_VideoCombine",), ("filename_prefix",)),
    },
    "krea2_raw": {
        **_COMMON,
        "seed": (("Seed (rgthree)",), ("seed",)),
        "dimensions": (("SDXL Empty Latent Image (rgthree)",), ("dimensions",)),
        "candidate": (("LoraLoader",), ("lora_name", "strength_model", "strength_clip", "model", "clip")),
        "output": (("SaveImage",), ("filename_prefix",)),
    },
}


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ValueError(f"Could not read workflow file {path}: {exc}") from exc


def validate_identity(definition):
    if not isinstance(definition, dict):
        raise ValueError("Workflow bindings must be a JSON object.")
    mode = definition.get("id")
    label = definition.get("label")
    profile = definition.get("modelId")
    if not isinstance(mode, str) or not _MODE_ID.fullmatch(mode) or not isinstance(label, str) or not label.strip():
        raise ValueError("Workflow bindings require a valid id and nonempty label.")
    if not isinstance(profile, str) or profile not in _ROLE_SPECS:
        raise ValueError("Unsupported workflow model family: " + str(profile))
    return definition


def validate_definition(definition):
    validate_identity(definition)
    profile = definition["modelId"]
    nodes = definition.get("nodes")
    if not isinstance(nodes, dict):
        raise ValueError("Workflow bindings require a nodes object.")
    for role in _ROLE_SPECS[profile]:
        if not isinstance(nodes.get(role), str) or not nodes[role]:
            raise ValueError("Missing WebCap binding: " + role)
    if any(not isinstance(value, str) or not value for value in nodes.values()):
        raise ValueError("Task binding node IDs must be nonempty strings.")
    task_nodes = [nodes[role] for role in _ROLE_SPECS[profile]]
    if len(set(task_nodes)) != len(task_nodes):
        raise ValueError("Task binding node IDs must be distinct.")
    refs = definition.get("referenceIds", {})
    if not isinstance(refs, dict) or any(not isinstance(v, str) or not v for v in refs.values()):
        raise ValueError("referenceIds must contain string node IDs.")
    controls = definition.get("controls", [])
    if not isinstance(controls, list):
        raise ValueError("Workflow controls must be a list.")
    seen = set()
    for control in controls:
        if not isinstance(control, dict) or not all(isinstance(control.get(k), str) and control[k] for k in ("node", "input", "label")):
            raise ValueError("A workflow control requires node, input and label.")
        key = (control["node"], control["input"])
        options = control.get("options")
        if key in seen or not isinstance(options, list) or not options:
            raise ValueError("Each workflow control needs distinct nonempty options.")
        seen.add(key)
        values = []
        for option in options:
            if (not isinstance(option, dict) or not isinstance(option.get("label"), str)
                or type(option.get("value")) not in (str, int, bool)):
                raise ValueError("Each workflow control option requires a literal value and label.")
            values.append((type(option["value"]), option["value"]))
        if len(set(values)) != len(values):
            raise ValueError("Duplicate workflow control option.")
    return definition


def validate_workflow(workflow, source="edited workflow"):
    if not isinstance(workflow, dict) or not workflow or any(
        not isinstance(node, dict) or not isinstance(node.get("class_type"), str)
        or not isinstance(node.get("inputs"), dict) for node in workflow.values()
    ):
        raise ValueError(f"Expected a ComfyUI API-format workflow (node IDs, class_type and inputs): {source}")
    return workflow


def require_bindings(workflow, definition):
    profile = definition["modelId"]
    for role, (types, fields) in _ROLE_SPECS[profile].items():
        node_id = definition["nodes"][role]
        node = workflow.get(node_id, {})
        if node.get("class_type") not in types or not all(field in node.get("inputs", {}) for field in fields):
            raise ValueError(f"Workflow is missing WebCap binding {role} at #{node_id} ({', '.join(types)}): {', '.join(fields)}")
    for control in definition.get("controls", []):
        inputs = workflow.get(control["node"], {}).get("inputs", {})
        actual = inputs.get(control["input"])
        if not any(type(actual) is type(opt["value"]) and actual == opt["value"] for opt in control["options"]):
            raise ValueError(f"Invalid workflow control {control['label']} at #{control['node']}.{control['input']}")
    if profile == "minimax_h3":
        require_h3_task_connections(workflow, definition)
    return workflow


def upstream_nodes(workflow, *roots):
    """Structural dependency evidence, not provider execution tracing."""
    visited = set()
    pending = list(roots)
    while pending:
        key = pending.pop()
        if not isinstance(key, str) or key in visited or key not in workflow:
            continue
        visited.add(key)
        for value in workflow[key]["inputs"].values():
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and type(value[1]) is int:
                pending.append(value[0])
    return visited


def require_h3_task_connections(workflow, definition):
    nodes = definition["nodes"]
    upstream = upstream_nodes(workflow, nodes["output"])
    for role in ("prompt", "seed", "resolution", "duration", "conditioning", "contentLoras"):
        if nodes[role] not in upstream:
            raise ValueError(f"H3 task binding {role} is disconnected from the declared output.")


class BoundWorkflow(dict):
    """An ordinary API graph with its separate, in-memory task contract.

    JSON serialization emits only graph nodes. Queue/persistence callers
    explicitly freeze the binding document beside the graph.
    """
    def __init__(self, graph, definition):
        super().__init__(graph)
        self.definition = copy.deepcopy(definition)


def bind_workflow(graph, definition, *, validate=True):
    if validate:
        validate_workflow(graph)
        validate_definition(definition)
        require_bindings(graph, definition)
    return BoundWorkflow(graph, definition)


def _factory_entries():
    for path in sorted(TEMPLATE_ROOT.glob("*.bindings.json")):
        d = validate_definition(read_json(path))
        graph_path = path.with_name(path.name.removesuffix(".bindings.json") + ".json")
        yield {"definition": d, "path": graph_path, "bindingPath": path, "kind": "factory"}


def catalog_entries():
    """One local discovery pass. Invalid custom modes remain visible in Settings."""
    with workflow_lock:
        entries = list(_factory_entries())
        root = inference_workflows_root()
        ids = {e["definition"]["id"] for e in entries}
        # Old flat overrides are preserved as explicitly separate local modes.
        # They are read-only until Save as new mode; no write on discovery.
        for entry in list(entries):
            d = entry["definition"]
            if d.get("retired"):
                continue
            path = root / entry["path"].name
            if path.is_file():
                legacy = {**d, "id": d["id"] + "-local", "label": d["label"] + " (local)", "default": False}
                local_entry = {"definition": legacy, "path": path, "bindingPath": entry["bindingPath"], "kind": "legacy"}
                try:
                    load_entry(local_entry)
                except ValueError as exc:
                    local_entry["error"] = str(exc)
                entries.append(local_entry)
                ids.add(legacy["id"])
        for directory in sorted(root.glob("*")):
            if not directory.is_dir() or directory.is_symlink() or directory.name.startswith(".") or not _MODE_ID.fullmatch(directory.name):
                continue
            bp = directory / "bindings.json"
            gp = directory / "workflow.json"
            if not bp.is_file() and not gp.is_file():
                continue
            try:
                d = validate_identity(read_json(bp))
                if d["id"] != directory.name or d["id"] in ids or d["id"] in _ALIASES:
                    raise ValueError("Custom mode ID must match its folder and be unique.")
                if d.get("default") or d.get("retired"):
                    raise ValueError("Custom modes cannot be factory defaults or retired.")
                entry = {"definition": d, "path": gp, "bindingPath": bp, "kind": "custom"}
                try:
                    load_entry(entry)
                except ValueError as exc:
                    entry["error"] = str(exc)
                entries.append(entry)
                ids.add(d["id"])
            except ValueError as exc:
                entries.append({"definition": {"id": directory.name if directory.name not in ids else "invalid:" + directory.name, "label": directory.name},
                                "path": gp, "bindingPath": bp, "kind": "custom", "error": str(exc)})
        return sorted(entries, key=lambda e: (e["kind"] != "factory", e["definition"].get("order", 999) if e["kind"] == "factory" else 0, e["definition"]["label"].casefold()))


def mode_entry(profile_id, mode=None, *, packaged=False):
    entries = list(_factory_entries()) if packaged else catalog_entries()
    if profile_id == "minimax_h3" and mode:
        mode = _ALIASES.get(str(mode), str(mode))
    for e in entries:
        d = e["definition"]
        if d.get("modelId") == profile_id and (d.get("id") == mode if mode else d.get("default")):
            return e
    raise ValueError(f"Unsupported {profile_id} sampling mode: {mode}")


def stored_h3_mode(mode):
    """Keep historical mode identity even if the recipe has been removed."""
    if not isinstance(mode, str) or not _MODE_ID.fullmatch(mode):
        raise ValueError("Invalid H3 sampling mode ID.")
    return _ALIASES.get(mode, mode)


def normalize_mode(profile_id, mode=None, workflow=None):
    # A frozen custom definition is authoritative even if that mode was deleted.
    if isinstance(workflow, BoundWorkflow):
        d = workflow.definition
        if d.get("modelId") == profile_id and (not mode or mode == d["id"]):
            return d["id"]
    return mode_entry(profile_id, mode)["definition"]["id"]


def mode_options(profile_id):
    return [{"id": e["definition"]["id"], "label": e["definition"]["label"],
             "custom": e["kind"] != "factory"}
            for e in catalog_entries()
            if e["definition"].get("modelId") == profile_id and not e["definition"].get("retired") and not e.get("error")]


def load_entry(entry):
    with workflow_lock:
        if entry.get("error"):
            raise ValueError(entry["error"])
        return bind_workflow(read_json(entry["path"]), entry["definition"])


def load_model_workflow(profile_id, mode=None, *, packaged=False):
    with workflow_lock:
        return load_entry(mode_entry(profile_id, mode, packaged=packaged))


def definition_of(workflow, profile_id="minimax_h3"):
    if isinstance(workflow, BoundWorkflow):
        return workflow.definition
    # Historical frozen graphs predate binding documents. They used the
    # original factory node layout, not today's locally edited bindings.
    return mode_entry(profile_id, packaged=True)["definition"]


def node_id(workflow, role, profile_id="minimax_h3"):
    return definition_of(workflow, profile_id)["nodes"][role]


def inputs(workflow, role, profile_id="minimax_h3"):
    return workflow[node_id(workflow, role, profile_id)]["inputs"]


def optional_node(workflow, role, profile_id="minimax_h3"):
    """Metadata bindings may be absent or point at a different node type."""
    return workflow.get(definition_of(workflow, profile_id)["nodes"].get(role), {})


def output_finder(model, workflow):
    """Read only the workflow's declared output from ComfyUI history."""
    output_id = node_id(workflow, "output", model.PROFILE_ID)

    def find(outputs):
        result = model.find_output_ref(outputs.get(output_id, {}))
        if not result:
            raise RuntimeError(f"ComfyUI completed inference without a supported output from bound node #{output_id}.")
        return result

    return find


def workflow_snapshot(workflow):
    if not isinstance(workflow, BoundWorkflow):
        return {}
    d = workflow.definition
    return {"workflowBindings": copy.deepcopy(d), "workflowLabel": d["label"],
            "workflowBindingsSha256": fingerprint(d)}


def attach_frozen(workflow, definition, profile_id):
    # Legacy graphs can have known historical layouts. New snapshots validate.
    if definition is None:
        return copy.deepcopy(workflow)
    if not isinstance(definition, dict) or definition.get("modelId") != profile_id:
        raise ValueError("Frozen workflow bindings do not match the selected model.")
    return bind_workflow(copy.deepcopy(workflow), definition)


def frozen_workflow(model, request):
    if "workflow" in request:
        definition = request.get("workflowBindings")
        if definition is not None:
            if request.get("workflowBindingsSha256") != fingerprint(definition):
                raise ValueError("Frozen workflow binding fingerprint is invalid.")
            selected = (request.get("settings") or {}).get("samplingMode")
            if selected and selected != definition.get("id"):
                raise ValueError("Frozen workflow binding mode does not match its task.")
        return attach_frozen(request["workflow"], definition, model.PROFILE_ID)
    return model.load_template((request.get("settings") or {}).get("samplingMode"), packaged=True)


def fingerprint(graph, definition=None):
    payload = graph if definition is None else {"workflow": graph, "bindings": definition}
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
