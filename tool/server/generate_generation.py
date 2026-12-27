import copy
import hashlib
import json
import logging
import re
import secrets
import time

from . import inference_runtime
from .generate_store import persist_result, resolve_reference_path
from .inference_models import get_inference_model, public_models
from .h3_sampling import fixed_lora_slots, is_acceleration_lora, submitted_sampling
from .workflow_templates import output_finder, frozen_workflow, workflow_snapshot, mode_options

_logger = logging.getLogger(__name__)


def _new_seed():
    return secrets.randbelow(2 ** 32)


def _portable_name(value):
    return re.sub(r"[\\/]+", "/", str(value or ""))


def _public_model(model):
    template = model.load_template()
    available_loras = model.available_lora_names(inference_runtime.available_names)
    # Discovery needs only the LoRA inventory and task defaults. Resolve the
    # selected recipe's assets when it is actually submitted.
    base_loras = model.base_loras(template)
    base_keys = {_portable_name(value).casefold() for value in base_loras}
    selectable = [
        value for value in available_loras
        if _portable_name(value).casefold() not in base_keys
        and not (model.PROFILE_ID == "minimax_h3" and is_acceleration_lora(value))
    ]
    selectable = [_portable_name(value) for value in selectable]
    base_loras = [_portable_name(value) for value in base_loras]
    selectable.sort(key=lambda value: value.casefold())
    options = model.setting_options(template, inference_runtime.available_names)
    modes = mode_options(model.PROFILE_ID)
    return {
        "id": model.PROFILE_ID,
        "label": str(model.profile["label"]),
        "mediaKind": model.MEDIA_KIND,
        "settings": list(model.settings) + (["samplingMode"] if "samplingMode" not in model.settings and len(modes) > 1 else []),
        "modes": modes,
        "references": list(model.references),
        "default": bool(model.spec.get("default")),
        "defaultPrompt": "",
        "defaultSettings": model.normalize_settings(template, _new_seed, model.template_settings(template)),
        "settingOptions": options,
        "loras": selectable,
        "baseLoras": base_loras,
    }


def _offline_public_model(model):
    template = model.load_template()
    defaults = model.normalize_settings(
        template,
        _new_seed,
        model.template_settings(template),
    )

    def unavailable_names(*_args, **_kwargs):
        raise ConnectionError("ComfyUI unavailable.")

    try:
        options = model.setting_options(template, unavailable_names)
    except (ConnectionError, TimeoutError):
        options = {
            key: [value]
            for key, value in defaults.items()
            if key in model.settings and isinstance(value, str) and value
        }

    modes = mode_options(model.PROFILE_ID)
    return {
        "id": model.PROFILE_ID,
        "label": str(model.profile["label"]),
        "mediaKind": model.MEDIA_KIND,
        "settings": list(model.settings) + (["samplingMode"] if "samplingMode" not in model.settings and len(modes) > 1 else []),
        "modes": modes,
        "references": list(model.references),
        "default": bool(model.spec.get("default")),
        "defaultPrompt": "",
        "defaultSettings": defaults,
        "settingOptions": options,
        "loras": [],
        "baseLoras": [_portable_name(value) for value in model.base_loras(template)],
    }


def capabilities():
    models = []
    unavailable_models = []
    items = public_models()
    for item in items:
        model = get_inference_model(item["id"])
        try:
            models.append(_public_model(model))
        except (ConnectionError, TimeoutError):
            offline_models = []
            offline_unavailable = []
            for offline_item in items:
                offline_model = get_inference_model(offline_item["id"])
                try:
                    offline_models.append(_offline_public_model(offline_model))
                except Exception as exc:
                    offline_unavailable.append({
                        "id": offline_model.PROFILE_ID,
                        "label": str(offline_model.profile["label"]),
                        "error": str(exc),
                    })
            return {
                "available": False,
                "error": "ComfyUI unavailable.",
                "models": offline_models,
                "unavailableModels": offline_unavailable,
            }
        except Exception as exc:
            unavailable_models.append({
                "id": model.PROFILE_ID,
                "label": str(model.profile["label"]),
                "error": str(exc),
            })
    return {
        "available": True,
        "error": "",
        "models": models,
        "unavailableModels": unavailable_models,
    }


def prepare_request(data):
    if not isinstance(data, dict):
        raise ValueError("Generate request must be an object.")
    model = get_inference_model(data.get("modelId"))
    selected = data.get("settings") if isinstance(data.get("settings"), dict) else {}
    template = model.load_template(selected.get("samplingMode"))
    source_prompt = str(data.get("prompt") or "").strip()
    if not source_prompt:
        raise ValueError("Generate prompt is required.")

    settings = model.normalize_settings(
        template,
        _new_seed,
        selected,
    )
    loras = []
    for item in data.get("loras") or []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        try:
            strength = float(item.get("strength", 1.0))
        except (TypeError, ValueError) as exc:
            raise ValueError("LoRA strength must be numeric.") from exc
        loras.append({"name": name, "strength": strength})

    references = {}
    allowed_references = set(model.references)
    for role, relative_path in (data.get("references") or {}).items():
        role = str(role or "").strip()
        if role not in allowed_references:
            raise ValueError("Unsupported " + model.PROFILE_ID + " reference role: " + role)
        resolve_reference_path(relative_path)
        references[role] = str(relative_path)

    prompt = source_prompt
    if model.PROFILE_ID == "minimax_h3":
        from .h3_prompt_contract import apply_alignment, mode_from_reference_roles

        prompt = apply_alignment(
            prompt,
            mode_from_reference_roles(references.keys()),
            settings.get("duration"),
        )

    return {
        "modelId": model.PROFILE_ID,
        "mediaKind": model.MEDIA_KIND,
        "sourcePrompt": source_prompt,
        "prompt": prompt,
        "settings": settings,
        "loras": loras,
        "references": references,
        "workflowFile": model.template_path(settings.get("samplingMode")).name,
        "workflow": template,
        **workflow_snapshot(template),
    }


def execute(job_id, request):
    model = get_inference_model(request.get("modelId"))
    request = copy.deepcopy(request)
    if model.PROFILE_ID == "minimax_h3" and not request.get("workflowBindings"):
        from .h3_sampling import normalize_mode
        request["settings"]["samplingMode"] = normalize_mode(request["settings"].get("samplingMode"))
        request["workflowFile"] = model.template_path(request["settings"]["samplingMode"]).name
    template = frozen_workflow(model, request)
    started = time.monotonic()
    uploaded = {}
    output_ref = None
    try:
        for role, relative_path in (request.get("references") or {}).items():
            source = resolve_reference_path(relative_path)
            uploaded[role] = inference_runtime.upload_image(
                source,
                "webcap-generate/" + str(job_id) + "/references",
                filename=source.name,
            )

        filename_prefix = "webcap-generate/" + str(job_id) + "/render"
        resolved_prompt = inference_runtime.resolve_wildcard_prompt(
            request["prompt"],
            request["settings"]["seed"],
        )
        request["resolvedPrompt"] = resolved_prompt
        workflow = model.build_workflow(
            template,
            request["prompt"],
            copy.deepcopy(request["settings"]),
            copy.deepcopy(request.get("loras") or []),
            uploaded,
            filename_prefix,
            inference_runtime.available_names,
            inference_runtime.resolve_name,
        )
        if model.PROFILE_ID == "minimax_h3":
            request["submittedSampling"] = submitted_sampling(
                workflow, request["settings"]["samplingMode"], fixed_slots=fixed_lora_slots(template)
            )
        request["samplingSteps"] = (request.get("submittedSampling") or {}).get("steps")
        request["workflow"] = template
        request["effectiveWorkflow"] = workflow
        request["workflowSha256"] = hashlib.sha256(json.dumps(workflow, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
        provider_job_id = inference_runtime.queue_managed_workflow(job_id, workflow)
        output_ref = inference_runtime.wait_for_output(provider_job_id, job_id, output_finder(model, workflow))
        media = inference_runtime.download_output(output_ref)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        return persist_result(
            job_id,
            request,
            output_ref,
            media,
            provider_job_id,
            elapsed_ms,
        )
    finally:
        if output_ref is not None:
            try:
                inference_runtime.cleanup_saved_output(output_ref)
            except OSError as exc:
                _logger.warning("Could not remove captured Generate ComfyUI output: %s", exc)

