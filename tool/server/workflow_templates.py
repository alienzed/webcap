"""Load executable ComfyUI graphs, not a second rendering configuration."""

import copy
import json

from .config import inference_workflows_root


def load_workflow(path, *, packaged=False):
    # A local copy is the *whole* executable workflow. Missing copies use the
    # shipped graph; unreadable/invalid copies never fall back to it.
    selected = path if packaged else inference_workflows_root() / path.name
    try:
        try:
            raw = selected.read_text(encoding="utf-8")
        except FileNotFoundError:
            if packaged:
                raise
            # Read directly instead of checking existence first: a concurrent
            # factory reset may remove the override just before this open.
            selected = path
            raw = selected.read_text(encoding="utf-8")
        workflow = json.loads(raw)
    except (OSError, ValueError) as exc:
        raise ValueError(f"Could not read executable workflow {selected}: {exc}") from exc
    return validate_workflow(workflow, selected)


def validate_workflow(workflow, source="edited workflow"):
    if not isinstance(workflow, dict) or not workflow or any(
        not isinstance(node, dict)
        or not isinstance(node.get("class_type"), str)
        or not isinstance(node.get("inputs"), dict)
        for node in workflow.values()
    ):
        raise ValueError(f"Expected a ComfyUI API-format workflow (node IDs, class_type and inputs): {source}")
    return workflow


def require_bindings(workflow, bindings):
    """Check WebCap's explicit task-input boundaries, not ComfyUI's recipe."""
    for node_id, node_type, fields in bindings:
        node = workflow.get(node_id, {})
        if node.get("class_type") != node_type or not all(field in node.get("inputs", {}) for field in fields):
            raise ValueError(f"Workflow is missing WebCap binding {node_id} ({node_type}): {', '.join(fields)}")


def frozen_workflow(model, request):
    """Older queued Generate/Studio jobs predate snapshots; keep their shipped recipe."""
    if "workflow" in request:
        return copy.deepcopy(request["workflow"])
    return model.load_template((request.get("settings") or {}).get("samplingMode"), packaged=True)
