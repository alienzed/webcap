"""Set-scoped, server-session preparation using the existing LLM queue.

Unopened results are disposable material, not saved captions or authored drafts.
The review UI adopts valid results through its existing draft lifecycle.
"""
import copy
import threading
import uuid

from .caption_ops import (
    _resolve_folder, _validate_media_name, load_caption_text,
    caption_assist_request_messages,
)
from .vision_schema_assist import (
    _load_metadata, _cached_sight_block, queue_set_sight, sight_review_for_media,
)

_admission_lock = threading.Lock()
_results_lock = threading.Lock()
_results = {}


def _target(folder, item):
    folder = str(folder or "").strip()
    path = _resolve_folder(folder)
    media = _validate_media_name(item["media"])
    stat = (path / media).stat()
    request = copy.deepcopy(item["request"])
    if not isinstance(request, dict) or not str(request.get("model") or "").strip():
        raise ValueError("Select a Director model before preparing captions.")
    request.pop("openSight", None)
    request.pop("sightLed", None)
    return {
        "folder": folder, "media": media, "key": (str(path.resolve()), media),
        "signature": (stat.st_mtime_ns, stat.st_size),
        "sourceCaption": str(item.get("sourceCaption") or "").strip(),
        "autoPrimer": str(item.get("autoPrimer") or "").strip(),
        "savedText": str(item.get("savedText") or ""),
        "visionModel": str(item.get("visionModel") or ""),
        "request": request,
    }


def _same_target(left, right, *, candidate=""):
    return all(left[k] == right[k] for k in (
        "key", "signature", "sourceCaption", "autoPrimer", "request", "visionModel",
    )) and (left["savedText"] == right["savedText"] or
            bool(candidate and right["savedText"] == candidate))


def _source_current(target):
    stat = (_resolve_folder(target["folder"]) / target["media"]).stat()
    return ((stat.st_mtime_ns, stat.st_size) == tuple(target["signature"]) and
            load_caption_text(target["folder"], target["media"])["caption"].strip()
            == target["sourceCaption"])


def _sight(target):
    folder = _resolve_folder(target["folder"])
    metadata = _load_metadata(folder)
    active = (metadata.get(target["media"]) or {}).get("vision_sight") or {}
    sight = _cached_sight_block(folder, target["media"], metadata, active.get("model"))
    if not sight:
        return None
    return {k: sight.get(k) for k in ("version", "model", "description", "inventory")}


def _perspectives(target):
    return sight_review_for_media(target["folder"], target["media"])["models"]


def lookup_prepared_caption(folder, item):
    """Return only a matching result or a joinable job, never an authored edit."""
    from .llm_runner import job_status

    target = _target(folder, item)
    with _results_lock:
        record = copy.deepcopy(_results.get(target["key"]))
    if not record or not _same_target(record["target"], target, candidate=record.get("text")):
        return {}
    if not _source_current(target):
        return {}
    job = None
    if record.get("jobId") and (not record.get("ready") or record.get("enrichmentPending")):
        try:
            job = job_status(record["jobId"])
        except FileNotFoundError:
            pass
        if job and job["status"] in {"queued", "starting", "running", "stopping"}:
            return {"job": job}
    if record.get("ready"):
        if record.get("sight") != _sight(target):
            return {}
        # A changed secondary Sight invalidates only enrichment, not the draft.
        enrichment = record.get("enrichment")
        if enrichment is not None and record.get("perspectives") != _perspectives(target):
            enrichment = None
        return {"prepared": {"text": record["text"], "sight": record.get("sight"),
                             "enrichment": enrichment,
                             "enrichmentError": record.get("enrichmentError", "")}}
    return {}


def queue_prepared_captions(folder, items, vision_model, groups):
    """Admit missing per-media work; Sight predecessors use the normal queue."""
    from .llm_runner import enqueue

    if not isinstance(items, list) or not items:
        return []
    targets = [_target(folder, item) for item in items]
    if len({t["key"] for t in targets}) != len(targets):
        raise ValueError("Duplicate media in caption preparation.")
    jobs = []
    with _admission_lock:
        missing = []
        for item, target in zip(items, targets):
            found = lookup_prepared_caption(folder, item)
            if found.get("job"):
                jobs.append({**found["job"], "joined": True})
            elif not found.get("prepared"):
                missing.append(target)
        if not missing:
            return jobs
        # Queue Sight only where needed, using existing admission/deduplication.
        # Saved drafts are never regenerated and use their current evidence.
        files = [t["media"] for t in missing if not t["savedText"]]
        if files and vision_model:
            queue_set_sight(folder, str(vision_model), files, groups)
        for target in missing:
            token = uuid.uuid4().hex
            with _results_lock:
                _results[target["key"]] = {"target": target, "token": token}
            try:
                job = enqueue(
                    "caption", target["request"]["model"],
                    {"operation": "caption_prepare",
                     "messages": [{"role": "user", "content": "Prepare a caption for review."}]},
                    context={"captionPreparation": {"target": target, "token": token}},
                    label="Prepare Captions · " + target["media"],
                )
            except Exception:
                with _results_lock:
                    if _results.get(target["key"], {}).get("token") == token:
                        _results.pop(target["key"], None)
                raise
            with _results_lock:
                record = _results.get(target["key"])
                if record and record["token"] == token:
                    record["jobId"] = job["jobId"]
            jobs.append(job)
    return jobs


def prepare_caption(target, run, cancelled, publish):
    """Run existing caption and enrichment prompts; retain useful partial work."""
    if not _source_current(target):
        raise ValueError("Media or saved caption changed before preparation: " + target["media"])
    sight = _sight(target)
    request = dict(target["request"], openSight=sight)
    if (not request.get("assignments") and not request.get("tags") and
            not target["sourceCaption"] and sight and
            (not request.get("draft") or request["draft"] == target["autoPrimer"])):
        request.update(draft="", sightLed=True)
        request.pop("tagMismatches", None)
    text = target["savedText"]
    if not text:
        text = str(run(caption_assist_request_messages(request)).get("text") or "").strip()
    if not text:
        raise ValueError("Caption Assist returned an empty caption.")
    if cancelled():
        return None
    # Retain the caption independently of the optional enrichment stage.
    record = {"text": text, "sight": sight, "enrichment": None, "ready": True,
              "enrichmentPending": bool(sight)}
    publish(record)
    if not sight:
        return record
    try:
        perspectives = _perspectives(target)
        enrichment_request = dict(request, mode="enrich", draft=text,
                                  folder=target["folder"], media=target["media"])
        result = run(caption_assist_request_messages(enrichment_request))
        if cancelled():
            return record
        record.update(enrichment=str(result.get("text") or ""), perspectives=perspectives,
                      enrichmentPending=False)
        publish(record)
    except Exception as exc:
        if not cancelled():
            record.update(enrichmentError=str(exc), enrichmentPending=False)
            publish(record)
            raise
    return record


def forget_prepared_caption(folder, media):
    key = (str(_resolve_folder(folder).resolve()), _validate_media_name(media))
    with _results_lock:
        _results.pop(key, None)


def publish_prepared_caption(target, token, record):
    with _results_lock:
        current = _results.get(tuple(target["key"]))
        if current and current["token"] == token:
            current.update(copy.deepcopy(record))
