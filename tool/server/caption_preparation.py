"""Set-scoped, server-session preparation using the existing LLM queue.

Unopened results are disposable material, not saved captions or authored drafts.
The review UI adopts valid results through its existing draft lifecycle.
"""
import copy
import json
import re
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
    media_path = path / media
    if not media_path.is_file():
        raise ValueError("Media file is unavailable: " + media)
    stat = media_path.stat()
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


def _live_job(record):
    from .llm_runner import job_status

    if not record or not record.get("jobId"):
        return None
    try:
        job = job_status(record["jobId"])
    except FileNotFoundError:
        return None
    return job if job and job["status"] in {"queued", "starting", "running", "stopping"} else None


def _lookup(target):
    with _results_lock:
        record = copy.deepcopy(_results.get(target["key"]))
    if not record or not _same_target(record["target"], target, candidate=record.get("text")):
        return {}
    if not _source_current(target):
        return {}
    job = _live_job(record)
    if job and job["status"] != "stopping":
        return {"job": job}
    # Publication precedes terminal completion. Re-read after the status
    # check so a concurrent completion cannot cause duplicate inference.
    with _results_lock:
        record = copy.deepcopy(_results.get(target["key"]))
    if not record or not record.get("ready") or record.get("sight") != _sight(target):
        return {}
    # A changed secondary Sight invalidates enrichment, not the draft.
    enrichment = record.get("enrichment")
    if enrichment is not None and record.get("perspectives") != _perspectives(target):
        enrichment = None
    return {"prepared": {
        "text": record["text"], "sight": record.get("sight"),
        "enrichment": enrichment,
        "enrichmentReady": enrichment is not None,
        "enrichmentError": record.get("enrichmentError", ""),
    }}


def lookup_prepared_caption(folder, item):
    """Return only a matching result or a joinable job."""
    with _admission_lock:
        return _lookup(_target(folder, item))


def queue_prepared_captions(folder, items, vision_model, groups, owner=None):
    """Use the existing queue; an explicit Set submission commits shared work."""
    from .llm_runner import enqueue, cancel_job

    if not isinstance(items, list) or not items:
        return []
    owner = str(owner or "")
    targets = [_target(folder, item) for item in items]
    if len({t["key"] for t in targets}) != len(targets):
        raise ValueError("Duplicate media in caption preparation.")
    jobs = []
    with _admission_lock:
        missing = []
        for target in targets:
            found = _lookup(target)
            if found.get("job"):
                with _results_lock:
                    record = _results[target["key"]]
                    if owner:
                        record["owners"].add(owner)
                    else:
                        record["committed"] = True
                jobs.append({**found["job"], "joined": True})
                continue
            prepared = found.get("prepared")
            if prepared and prepared["enrichmentReady"]:
                continue
            # Retry missing enrichment with the usable caption, not another
            # caption inference. If Sight changes, prepare from the new evidence.
            if prepared:
                target["previous"] = prepared
            missing.append(target)
        if not missing:
            return jobs
        files = [t["media"] for t in missing
                 if not t.get("previous", {}).get("sight")
                 and (not t["savedText"] or not _sight(t))]
        if files and vision_model:
            queue_set_sight(folder, str(vision_model), files, groups)
        for target in missing:
            token = uuid.uuid4().hex
            with _results_lock:
                previous = _results.get(target["key"])
            obsolete_job = _live_job(previous)
            if obsolete_job and obsolete_job["status"] != "stopping":
                # A changed request supersedes the old per-media preparation.
                cancel_job(obsolete_job["jobId"])
            record = {"target": target, "token": token, "owners": {owner} if owner else set(),
                      "committed": not owner}
            if target.get("previous"):
                record.update(target["previous"], ready=True)
            with _results_lock:
                _results[target["key"]] = record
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
                        if previous:
                            _results[target["key"]] = previous
                        else:
                            _results.pop(target["key"], None)
                raise
            with _results_lock:
                current = _results.get(target["key"])
                if current and current["token"] == token:
                    current["jobId"] = job["jobId"]
            jobs.append(job)
    return jobs


def release_preparation(owner):
    """Cancel only work abandoned by its last reviewer, never committed Set jobs."""
    from .llm_runner import cancel_job

    owner = str(owner or "")
    if not owner:
        raise ValueError("Preparation owner is required.")
    with _admission_lock:
        with _results_lock:
            abandoned = []
            for record in _results.values():
                owners = record.get("owners", set())
                if owner not in owners:
                    continue
                owners.remove(owner)
                if not owners and not record.get("committed"):
                    abandoned.append(record)
        for record in abandoned:
            job = _live_job(record)
            if job and job["status"] != "stopping":
                cancel_job(job["jobId"])


def validate_enrichment(text, caption):
    """Reject malformed responses; the editor still owns individual suggestions."""
    raw = re.sub(r"^```(?:json)?\s*", "", str(text or "").strip(), flags=re.I)
    raw = re.sub(r"\s*```$", "", raw)
    payload = json.loads(raw)
    suggestions = payload.get("suggestions") if isinstance(payload, dict) else None
    if not isinstance(suggestions, list):
        raise ValueError("Director enrichment must return a JSON suggestions array.")
    if suggestions and not any(
        isinstance(row, dict) and isinstance(row.get("anchor"), str) and
        row["anchor"] and caption.find(row["anchor"]) >= 0 and
        caption.find(row["anchor"], caption.find(row["anchor"]) + len(row["anchor"])) < 0 and
        isinstance(row.get("addition"), str) and row["addition"].strip()
        for row in suggestions
    ):
        raise ValueError("Director returned no unique, applicable caption anchors.")
    return str(text)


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
    previous = target.get("previous") or {}
    text = target["savedText"] or (previous.get("text") if previous.get("sight") == sight else "")
    if not text:
        text = str(run(caption_assist_request_messages(request)).get("text") or "").strip()
    if not text:
        raise ValueError("Caption Assist returned an empty caption.")
    if cancelled():
        return None
    # Retain the caption independently of the optional enrichment stage.
    record = {"text": text, "sight": sight, "enrichment": None, "ready": True,
              "enrichmentReady": False, "enrichmentError": ""}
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
        record.update(enrichment=validate_enrichment(result.get("text"), text),
                      perspectives=perspectives, enrichmentReady=True, enrichmentError="")
        publish(record)
    except Exception as exc:
        if not cancelled():
            record.update(enrichmentError=str(exc), enrichmentReady=False)
            publish(record)
            raise
    return record


def forget_prepared_caption(folder, media):
    from .llm_runner import cancel_job

    key = (str(_resolve_folder(folder).resolve()), _validate_media_name(media))
    with _admission_lock:
        with _results_lock:
            record = _results.pop(key, None)
        job = _live_job(record)
        if job and job["status"] != "stopping":
            cancel_job(job["jobId"])


def publish_prepared_caption(target, token, record):
    with _results_lock:
        current = _results.get(tuple(target["key"]))
        if current and current["token"] == token:
            current.update(copy.deepcopy(record))
