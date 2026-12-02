import hashlib
import json
import os
import threading
import time
from collections import defaultdict
from pathlib import Path

from .caption_ops import _resolve_folder, _validate_media_name, list_media_files
from .caption_vision import VISION_MEDIA_EXTS
from .video_frame_ops import VIDEO_EXTS
from .media import set_media_metadata_analysis_block


VISION_SIGHT_VERSION = 2
VISION_SCHEMA_MINING_VERSION = 2
VISION_VOCABULARY_SIGHT_VERSION = 2
VISION_VOCABULARY_MINING_VERSION = 2

_sight_admission_lock = threading.Lock()

VISION_SCHEMA_SIGHT_RESPONSE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["description", "inventory"],
    "properties": {
        "description": {"type": "string", "minLength": 1},
        "inventory": {
            "type": "object",
            "additionalProperties": False,
            "required": [
                "viewpoint",
                "position",
                "things",
                "colors",
                "setting",
                "background",
                "lighting",
                "surface",
                "details",
            ],
            "properties": {
                "viewpoint": {
                    "type": "array",
                    "maxItems": 4,
                    "items": {"type": "string", "minLength": 1},
                },
                "position": {
                    "type": "array",
                    "maxItems": 6,
                    "items": {"type": "string", "minLength": 1},
                },
                "things": {
                    "type": "array",
                    "maxItems": 32,
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["name", "qualities"],
                        "properties": {
                            "name": {"type": "string", "minLength": 1},
                            "qualities": {
                                "type": "array",
                                "maxItems": 8,
                                "items": {"type": "string", "minLength": 1},
                            },
                        },
                    },
                },
                "colors": {
                    "type": "array",
                    "maxItems": 24,
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["thing", "color"],
                        "properties": {
                            "thing": {"type": "string", "minLength": 1},
                            "color": {"type": "string", "minLength": 1},
                        },
                    },
                },
                "setting": {
                    "type": "array",
                    "maxItems": 8,
                    "items": {"type": "string", "minLength": 1},
                },
                "background": {
                    "type": "array",
                    "maxItems": 12,
                    "items": {"type": "string", "minLength": 1},
                },
                "lighting": {
                    "type": "array",
                    "maxItems": 8,
                    "items": {"type": "string", "minLength": 1},
                },
                "surface": {
                    "type": "array",
                    "maxItems": 8,
                    "items": {"type": "string", "minLength": 1},
                },
                "details": {
                    "type": "array",
                    "maxItems": 32,
                    "items": {"type": "string", "minLength": 1},
                },
            },
        },
    },
}

VISION_SCHEMA_SIGHT_SYSTEM_PROMPT = (
    "You inspect one image for visual discovery, not for a training caption. "
    "Observe broadly: subjects, objects, poses, spatial relationships, appearance, materials, construction, "
    "colors attached to specific things, setting, lighting, and small distinctive details. "
    "Return a brief description for context and a structured inventory of specific, reusable visual facts. "
    "Seek useful coverage without repeating the same observation as verbose prose. "
    "Report only visibly supported facts; leave uncertain or unobservable fields empty. "
    "Optional annotation group names are attention hints, not evidence, constraints, or a checklist. "
    "Look beyond the supplied groups and capture valuable discoveries that don't fit them. Return JSON only."
)

VISION_VOCABULARY_SIGHT_RESPONSE_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["caption", "matches"],
    "properties": {
        "caption": {"type": "string", "minLength": 1},
        "matches": {
            "type": "array",
            "maxItems": 40,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["group", "terms"],
                "properties": {
                    "group": {"type": "string", "minLength": 1},
                    "terms": {
                        "type": "array",
                        "maxItems": 16,
                        "items": {"type": "string", "minLength": 1},
                    },
                },
            },
        },
    },
}

VISION_VOCABULARY_SIGHT_SYSTEM_PROMPT = (
    "You perform a fresh second visual read of one image using the Set's annotation language as context. "
    "Focus on the image first. Build a concise caption from clearly visible details in the image. "
    "Prefer exact supplied terms when they clearly match what you see. "
    "Use the supplied caption template to guide ordering, emphasis, and visual relationships. "
    "Treat the supplied groups and terms as preferred annotation language. "
    "Return the caption plus matching supplied terms, grouped under their supplied group names. "
    "When a distinctive, clearly visible detail has no supplied term, also report it as a short (one to four word) "
    "term under the closest existing group or a descriptive new group. Do not force a known term to fit. "
    "These novel observations are suggestions, not confirmed tags; avoid incidental objects and generic filler. "
    "Keep the response compact and visual. Return JSON only."
)


def _clean(value, limit=160):
    text = " ".join(str(value or "").split()).strip()
    return text[:limit] if limit else text


def _clean_list(values, limit=16, text_limit=160):
    out = []
    seen = set()
    for raw in values if isinstance(values, list) else []:
        value = _clean(raw, text_limit)
        key = value.casefold()
        if value and key not in seen:
            seen.add(key)
            out.append(value)
        if len(out) >= limit:
            break
    return out


def _strip_json_fence(raw_text):
    text = str(raw_text or "").strip()
    if not text.startswith("```"):
        return text
    lines = text.splitlines()
    if lines and lines[0].startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].strip() == "```":
        lines = lines[:-1]
    return "\n".join(lines).strip()


def normalize_vision_schema_sight_payload(data):
    if not isinstance(data, dict):
        raise ValueError("Vision sight response must be an object.")
    description = _clean(data.get("description"), 0)
    inventory = data.get("inventory")
    if not description or not isinstance(inventory, dict):
        raise ValueError("Vision sight response is missing description or inventory.")

    normalized = {
        "viewpoint": _clean_list(inventory.get("viewpoint"), 4, 0),
        "position": _clean_list(inventory.get("position"), 6, 0),
        "things": [],
        "colors": [],
        "setting": _clean_list(inventory.get("setting"), 8, 0),
        "background": _clean_list(inventory.get("background"), 12, 0),
        "lighting": _clean_list(inventory.get("lighting"), 8, 0),
        "surface": _clean_list(inventory.get("surface"), 8, 0),
        "details": _clean_list(inventory.get("details"), 32, 0),
    }

    thing_seen = set()
    for raw in inventory.get("things") if isinstance(inventory.get("things"), list) else []:
        if not isinstance(raw, dict):
            continue
        name = _clean(raw.get("name"), 0)
        if not name:
            continue
        qualities = _clean_list(raw.get("qualities"), 8, 0)
        key = (name.casefold(), tuple(value.casefold() for value in qualities))
        if key in thing_seen:
            continue
        thing_seen.add(key)
        normalized["things"].append({"name": name, "qualities": qualities})
        if len(normalized["things"]) >= 32:
            break

    color_seen = set()
    for raw in inventory.get("colors") if isinstance(inventory.get("colors"), list) else []:
        if not isinstance(raw, dict):
            continue
        thing = _clean(raw.get("thing"), 0)
        color = _clean(raw.get("color"), 0)
        key = (thing.casefold(), color.casefold())
        if not thing or not color or key in color_seen:
            continue
        color_seen.add(key)
        normalized["colors"].append({"thing": thing, "color": color})
        if len(normalized["colors"]) >= 24:
            break

    return {"description": description, "inventory": normalized}


def normalize_vision_schema_sight_result(raw_text):
    text = _strip_json_fence(raw_text)
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError("Vision model returned invalid Sight JSON.") from exc
    return normalize_vision_schema_sight_payload(payload)


def build_vision_schema_sight_messages(media_reference, groups=None, video_frames=None):
    hints = []
    for raw in groups if isinstance(groups, list) else []:
        if not isinstance(raw, dict):
            continue
        label = _clean(raw.get("group"), 80)
        alias = _clean(raw.get("alias"), 120)
        if label and label not in [hint["group"] for hint in hints]:
            hints.append({"group": label, "alias": alias})
        if len(hints) >= 32:
            break
    text = (
        "Inspect broadly for reusable visual discoveries, including small but meaningful details. "
        "Use structured inventory entries for specific objects, qualities, relationships and construction. "
        "Connect colors to the objects they modify; this is not a training caption. "
        "If group hints are provided, examine those dimensions without assuming any term is present "
        "or excluding discoveries outside those dimensions."
    )
    if hints:
        text += "\n\nOptional areas of interest (not a closed vocabulary): " + json.dumps(hints, ensure_ascii=False)
    if video_frames is not None:
        text = (
            "These are ordered samples from the first seconds of one training video. "
            "Describe the visible subjects, appearance, actions, and meaningful changes over time "
            "in the description as one coherent video. Use the structured inventory for reusable visual facts "
            "seen across the samples. Describe supported transitions without assuming unseen events.\n\n"
            + text
        )
        content = [{"type": "text", "text": text}]
        for timestamp, image in video_frames:
            content.append({"type": "text", "text": f"Video frame at {timestamp:.3f}s"})
            content.append({"type": "image_url", "image_url": {"url": image}})
    else:
        content = [
            {"type": "text", "text": text},
            {"type": "image_url", "image_url": {"url": str(media_reference or "")}},
        ]
    system_prompt = VISION_SCHEMA_SIGHT_SYSTEM_PROMPT
    if video_frames is not None:
        system_prompt = system_prompt.replace(
            "You inspect one image for visual discovery, not for a training caption.",
            "You inspect ordered frames of one short video for visual discovery, not for a training caption.",
        )
    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": content},
    ]


def _normalize_vocabulary_groups(groups):
    out = []
    seen = set()
    for raw in groups if isinstance(groups, list) else []:
        if not isinstance(raw, dict):
            continue
        name = _clean(raw.get("group") or raw.get("name"), 120)
        key = name.casefold()
        if not name or key in seen:
            continue
        seen.add(key)
        terms = []
        term_seen = set()
        for raw_term in raw.get("terms") if isinstance(raw.get("terms"), list) else []:
            term = _clean(raw_term)
            term_key = term.casefold()
            if term and term_key not in term_seen:
                term_seen.add(term_key)
                terms.append(term)
        out.append({"group": name, "alias": _clean(raw.get("alias"), 120), "terms": terms})
    return out


def vision_vocabulary_group_signature(groups, caption_template=""):
    normalized = _normalize_vocabulary_groups(groups)
    payload = json.dumps(
        {
            "groups": normalized,
            "captionTemplate": str(caption_template or "").strip(),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:20]


def build_vision_vocabulary_sight_messages(media_reference, existing_groups, caption_template=""):
    groups = _normalize_vocabulary_groups(existing_groups)
    text = (
        "Make a fresh visual read of this image. "
        "Build the caption from clearly visible details in the image. "
        "Group aliases clarify abbreviated labels; always use the original group label in matches. "
        "Prefer exact supplied terms when they clearly match what you see. "
        "Include distinctive, clearly visible details with no matching term as concise novel matches, "
        "without changing existing vocabulary. Use the caption template to guide ordering, emphasis, and relationships.\n\n"
        + json.dumps(
            {
                "captionTemplate": str(caption_template or "").strip(),
                "groups": groups,
            },
            ensure_ascii=False,
        )
    )
    return [
        {"role": "system", "content": VISION_VOCABULARY_SIGHT_SYSTEM_PROMPT},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": text},
                {"type": "image_url", "image_url": {"url": str(media_reference or "")}},
            ],
        },
    ]


def normalize_vision_vocabulary_sight_payload(data, existing_groups):
    if not isinstance(data, dict):
        raise ValueError("Context Sight response must be an object.")
    caption = _clean(data.get("caption"), 0)
    if not caption:
        raise ValueError("Context Sight response is missing its caption.")
    groups = _normalize_vocabulary_groups(existing_groups)
    allowed_groups = {row["group"].casefold(): row for row in groups}
    grouped = {row["group"]: [] for row in groups}
    unmatched = []
    prior_diagnostics = data.get("diagnostics")
    prior_warnings = (
        prior_diagnostics.get("parseWarnings")
        if isinstance(prior_diagnostics, dict) else None
    )
    parse_warnings = [
        _clean(value, 240) for value in prior_warnings
        if _clean(value, 240)
    ] if isinstance(prior_warnings, list) else []
    raw_matches = data.get("matches")
    if not isinstance(raw_matches, list):
        parse_warnings.append("Context Sight omitted a usable matches array; retaining the caption.")
        raw_matches = []

    for index, raw in enumerate(raw_matches, start=1):
        if not isinstance(raw, dict):
            parse_warnings.append("Match {} is not an object.".format(index))
            continue
        raw_group = _clean(raw.get("group"), 120)
        if not raw_group:
            parse_warnings.append("Match {} has an empty group.".format(index))
            continue
        raw_terms = raw.get("terms")
        if isinstance(raw_terms, str) and raw_terms.strip():
            parse_warnings.append("Match '{}' returned one term as text; normalized it.".format(raw_group))
            raw_terms = [raw_terms]
        if not isinstance(raw_terms, list):
            parse_warnings.append("Match '{}' terms must be an array.".format(raw_group))
            continue
        target = allowed_groups.get(raw_group.casefold())
        if target is None:
            unmatched.append({
                "group": raw_group,
                "terms": _clean_list(raw_terms, 16),
                "reason": "unknown_group",
            })
            continue
        exact_terms = {term.casefold(): term for term in target["terms"]}
        seen = {term.casefold() for term in grouped[target["group"]]}
        unknown_terms = []
        for raw_term in raw_terms:
            term = _clean(raw_term)
            if not term:
                parse_warnings.append("Match '{}' contains an empty term.".format(raw_group))
                continue
            canonical = exact_terms.get(term.casefold())
            if canonical:
                if canonical.casefold() not in seen:
                    seen.add(canonical.casefold())
                    grouped[target["group"]].append(canonical)
            elif term.casefold() not in {value.casefold() for value in unknown_terms}:
                unknown_terms.append(term)
        if unknown_terms:
            unmatched.append({
                "group": target["group"],
                "terms": unknown_terms,
                "reason": "unknown_term",
            })

    return {
        "caption": caption,
        "matches": [
            {"group": row["group"], "terms": grouped[row["group"]]}
            for row in groups
            if grouped[row["group"]]
        ],
        "diagnostics": {
            "unmatched": unmatched,
            "unmatchedCount": sum(len(row.get("terms") or []) for row in unmatched),
            "parseWarnings": parse_warnings[:24],
        },
    }


def normalize_vision_vocabulary_sight_result(raw_text, existing_groups):
    text = _strip_json_fence(raw_text)
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ValueError("Vision model returned invalid vocabulary Sight JSON.") from exc
    return normalize_vision_vocabulary_sight_payload(payload, existing_groups)


def _load_metadata(folder_path, snapshot=None):
    path = Path(folder_path) / "media_metadata.json"
    if not path.exists():
        if snapshot is not None:
            snapshot["revision"] = "0"
        return {}
    with path.open("r", encoding="utf-8") as handle:
        payload = json.load(handle)
        if snapshot is not None:
            snapshot["revision"] = str(os.fstat(handle.fileno()).st_mtime_ns)
    return payload if isinstance(payload, dict) else {}


def _cached_sight_block(folder_path, media_name, metadata, model):
    media_path = Path(folder_path) / media_name
    if not media_path.exists() or not media_path.is_file():
        return None
    info = metadata.get(media_name)
    if not isinstance(info, dict):
        return None
    sightings = info.get("vision_sights") if isinstance(info.get("vision_sights"), dict) else {}
    sight = sightings.get(str(model or ""))
    if sight is None:
        legacy = info.get("vision_sight")
        if isinstance(legacy, dict) and str(legacy.get("model") or "") == str(model or ""):
            sight = legacy
    if not isinstance(sight, dict):
        return None
    stat = media_path.stat()
    if int(sight.get("mtime") or -1) != int(stat.st_mtime):
        return None
    if int(sight.get("size") or -1) != int(stat.st_size):
        return None
    if not str(sight.get("description") or "").strip():
        return None
    # Legacy first-frame video Sight must be refreshed; existing image Sight stays reusable.
    if media_path.suffix.casefold() in VIDEO_EXTS and int(sight.get("version") or 0) < 3:
        return None
    return sight


def _structured_sight_block(folder_path, media_name, metadata, model):
    sight = _cached_sight_block(folder_path, media_name, metadata, model)
    if not sight or not isinstance(sight.get("inventory"), dict):
        return None
    return sight


def vision_sight_status(folder, model, include_sight=False):
    folder_path = _resolve_folder(folder)
    snapshot = {}
    metadata = _load_metadata(folder_path, snapshot)
    items = []
    for media_name in list_media_files(folder):
        media_path = folder_path / media_name
        if media_path.suffix.casefold() not in VISION_MEDIA_EXTS:
            continue
        sight = _cached_sight_block(folder_path, media_name, metadata, model)
        structured = _structured_sight_block(folder_path, media_name, metadata, model)
        info = metadata.get(media_name) if isinstance(metadata.get(media_name), dict) else {}
        attempts = info.get("vision_sight_attempts") if isinstance(info.get("vision_sight_attempts"), dict) else {}
        attempt = attempts.get(str(model or ""))
        if attempt is None:
            legacy_attempt = info.get("vision_sight_attempt")
            attempt = legacy_attempt if isinstance(legacy_attempt, dict) and str(legacy_attempt.get("model") or "") == str(model or "") else {}
        stat = media_path.stat()
        attempt_current = (int(attempt.get("mtime") or -1) == int(stat.st_mtime)
                           and int(attempt.get("size") or -1) == int(stat.st_size))
        item = {
            "file": media_name,
            "cached": bool(sight),
            "structured": bool(structured),
            "issue": str(attempt.get("issue") or "") if attempt_current else "",
            "finishReason": str(attempt.get("finishReason") or "") if attempt_current else "",
        }
        if include_sight and attempt_current:
            item["attempt"] = {"text": str(attempt.get("text") or ""), "issue": item["issue"],
                               "updatedAt": float(attempt.get("updatedAt") or 0)}

        if include_sight:
            active = info.get("vision_sight")
            item["activeSight"] = {
                "version": active.get("version"),
                "model": str(active.get("model") or ""),
                "description": str(active.get("description") or ""),
                "inventory": dict(active.get("inventory") or {}),
            } if isinstance(active, dict) else None
            item["sightUpdatedAt"] = float((structured or {}).get("updatedAt") or 0)
            item["sight"] = {
                "description": str((structured or {}).get("description") or ""),
                "inventory": dict((structured or {}).get("inventory") or {}),
            }
        items.append(item)
    cached = sum(1 for item in items if item["cached"])
    structured = sum(1 for item in items if item["structured"])
    return {
        "version": VISION_SIGHT_VERSION,
        "metadataRevision": snapshot["revision"],
        "model": str(model or ""),
        "total": len(items),
        "cached": cached,
        "structured": structured,
        "pending": max(0, len(items) - cached),
        "items": items,
    }


def save_vision_sight_attempt(folder, media_name, model, raw_text, finish_reason="", issue=""):
    folder_path = _resolve_folder(folder)
    media_name = _validate_media_name(media_name)
    media_path = folder_path / media_name
    if not media_path.is_file():
        raise FileNotFoundError("Media file not found")
    stat = media_path.stat()
    return set_media_metadata_analysis_block(folder_path, media_name, "vision_sight_attempt", {
        "model": str(model or ""),
        "text": str(raw_text or ""),
        "finishReason": str(finish_reason or ""),
        "issue": str(issue or ""),
        "mtime": int(stat.st_mtime),
        "size": int(stat.st_size),
        "updatedAt": time.time(),
    }, model_collection="vision_sight_attempts")


def save_vision_sight(folder, media_name, model, sight_payload):
    folder_path = _resolve_folder(folder)
    media_name = _validate_media_name(media_name)
    model = str(model or "").strip()
    if not model:
        raise ValueError("Vision model is required.")
    sight_payload = normalize_vision_schema_sight_payload(sight_payload)

    media_path = folder_path / media_name
    if not media_path.exists() or not media_path.is_file():
        raise FileNotFoundError("Media file not found")
    if media_path.suffix.casefold() not in VISION_MEDIA_EXTS:
        raise ValueError("Vision sight supports images and videos.")

    stat = media_path.stat()
    sight = {
        "version": 3 if media_path.suffix.casefold() in VIDEO_EXTS else VISION_SIGHT_VERSION,
        "model": model,
        "description": sight_payload["description"],
        "inventory": sight_payload["inventory"],
        "mtime": int(stat.st_mtime),
        "size": int(stat.st_size),
        "updatedAt": time.time(),
    }
    return set_media_metadata_analysis_block(
        folder_path,
        media_name,
        "vision_sight",
        sight,
        model_collection="vision_sights",
    )


def _sight_job_rows(jobs, folder, model, files=None):
    wanted = set(files) if files is not None else None
    rows = []
    for job in jobs:
        metadata = job.get("metadata") or {}
        source = metadata.get("source")
        if (metadata.get("client") == "caption"
                and metadata.get("operation") == "vision_schema_sight"
                and metadata.get("folder") == folder and metadata.get("modelId") == model
                and source and (wanted is None or source in wanted)):
            rows.append({"jobId": job["id"], "source": source, "status": job["status"],
                         "createdAt": job["createdAt"], "finishedAt": job.get("finishedAt"),
                         "error": job.get("error") or ""})
    return rows


def queued_sight_jobs(folder, model, files=None):
    """Project outstanding Set Sight work from the existing LLM lane."""
    from .llm_runner import EXECUTION_LANE, execution_lane_snapshot

    return _sight_job_rows(execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)["jobs"],
                           folder, model, files)


def recent_sight_outcomes(folder, model, files):
    """Latest available terminal receipt for each media item, separate from saved Sight."""
    from .llm_runner import recent_snapshot

    outcomes = {}
    for row in _sight_job_rows(recent_snapshot(limit=80), folder, model, files):
        outcomes.setdefault(row["source"], row)
    return outcomes


def queue_set_sight(folder, model, files, groups, force=False, join_existing=False):
    """Submit independent observations; no browser or Set batch worker owns them."""
    from .llm_runner import enqueue

    if not isinstance(files, list) or not files:
        raise ValueError("Select media for Sight.")
    if not isinstance(force, bool):
        raise ValueError("Invalid Sight refresh mode.")
    wanted = set(_validate_media_name(file) for file in files)
    if join_existing and len(wanted) != 1:
        raise ValueError("Interactive Sight requires one media item.")
    jobs = []
    # Serialize admission, not inference. The queue and saved metadata remain
    # the only sources of truth for work already submitted and completed.
    with _sight_admission_lock:
        outstanding = {job["source"]: job for job in queued_sight_jobs(folder, model)}
        status = vision_sight_status(folder, model)
        if join_existing and not wanted.issubset({item["file"] for item in status["items"]}):
            raise ValueError("Media is not available for Sight.")
        for item in status["items"]:
            media = item["file"]
            if media not in wanted or (item["structured"] and not force):
                continue
            if media in outstanding:
                if join_existing:
                    jobs.append({**outstanding[media], "joined": True})
                continue
            jobs.append(enqueue(
                "caption", model,
                {"operation": "vision_schema_sight",
                 "messages": [{"role": "user", "content": "Inspect media for reusable Sight."}]},
                context={"setSight": {"folder": folder, "media": media, "groups": groups}},
                label="Vision Sight · " + media,
            ))
    return jobs


def stop_queued_sight(folder, model, files):
    from .llm_runner import cancel_job

    jobs = queued_sight_jobs(folder, model, files)
    # Cancel waiting successors before stopping the active request.
    for job in sorted(jobs, key=lambda job: job["status"] != "queued"):
        if job["status"] != "stopping":
            cancel_job(job["jobId"])
    return len(jobs)


def _sight_source_signature(folder, media):
    stat = (_resolve_folder(folder) / _validate_media_name(media)).stat()
    return stat.st_mtime_ns, stat.st_size


def prepare_queued_sight(target):
    from .caption_vision import resolve_caption_vision_media, vision_video_sight_frames

    folder, media = target["folder"], target["media"]
    signature = _sight_source_signature(folder, media)
    if Path(media).suffix.casefold() in VIDEO_EXTS:
        messages = build_vision_schema_sight_messages(
            None, target["groups"], video_frames=vision_video_sight_frames(folder, media),
        )
    else:
        messages = build_vision_schema_sight_messages(
            resolve_caption_vision_media(folder, media), target["groups"],
        )
    return messages, signature


def complete_queued_sight(target, model, result, signature):
    folder, media = target["folder"], target["media"]
    if _sight_source_signature(folder, media) != signature:
        raise ValueError("Media changed while Sight was being generated: " + media)
    sight = result.get("sight")
    issue = result.get("structureWarning") or ("" if sight else "Unstructured Vision response")
    if sight:
        result["sight"] = save_vision_sight(folder, media, model, sight)
    save_vision_sight_attempt(folder, media, model, result["text"], result.get("finishReason"), issue)


def sight_review_for_media(folder, media_name):
    folder_path = _resolve_folder(folder)
    media_name = _validate_media_name(media_name)
    if not (folder_path / media_name).is_file():
        raise FileNotFoundError("Media file not found")
    info = _load_metadata(folder_path).get(media_name) or {}
    if not isinstance(info, dict):
        info = {}
    models = dict(info.get("vision_sights") or {})
    attempts = dict(info.get("vision_sight_attempts") or {})
    active = info.get("vision_sight") if isinstance(info.get("vision_sight"), dict) else {}
    latest_attempt = info.get("vision_sight_attempt") if isinstance(info.get("vision_sight_attempt"), dict) else {}
    if active.get("model"):
        models.setdefault(str(active["model"]), active)
    if latest_attempt.get("model"):
        attempts.setdefault(str(latest_attempt["model"]), latest_attempt)
    stat = (folder_path / media_name).stat()
    return {"file": media_name, "activeModel": str(active.get("model") or ""),
            "mediaMtime": int(stat.st_mtime), "mediaSize": int(stat.st_size),
            "models": models, "attempts": attempts}


def activate_vision_sight(folder, media_name, model):
    model = str(model or "").strip()
    if not model:
        raise ValueError("Choose the Vision model whose Sight should be used.")
    data = sight_review_for_media(folder, media_name)
    sight = data["models"].get(model)
    if not isinstance(sight, dict) or not str(sight.get("description") or "").strip():
        raise ValueError("That model has no saved Sight description to activate.")
    folder_path = _resolve_folder(folder)
    return set_media_metadata_analysis_block(folder_path, media_name, "vision_sight", sight,
                                             model_collection="vision_sights")


def _valid_vocabulary_sight_block(folder_path, media_name, metadata, model):
    media_path = Path(folder_path) / media_name
    if not media_path.exists() or not media_path.is_file():
        return None
    info = metadata.get(media_name)
    if not isinstance(info, dict):
        return None
    sight = info.get("vision_vocabulary_sight")
    if not isinstance(sight, dict):
        return None
    stat = media_path.stat()
    if int(sight.get("mtime") or -1) != int(stat.st_mtime):
        return None
    if int(sight.get("size") or -1) != int(stat.st_size):
        return None
    if not str(sight.get("caption") or "").strip() or not isinstance(sight.get("matches"), list):
        return None
    return sight


def _cached_vocabulary_sight_block(folder_path, media_name, metadata, model, context_signature):
    sight = _valid_vocabulary_sight_block(folder_path, media_name, metadata, model)
    if not sight:
        return None
    return sight


def vision_vocabulary_sight_status(folder, model, existing_groups, include_sight=False, caption_template=""):
    folder_path = _resolve_folder(folder)
    metadata = _load_metadata(folder_path)
    signature = vision_vocabulary_group_signature(existing_groups, caption_template)
    items = []
    for media_name in list_media_files(folder):
        media_path = folder_path / media_name
        if media_path.suffix.casefold() not in VISION_MEDIA_EXTS:
            continue
        latest = _valid_vocabulary_sight_block(folder_path, media_name, metadata, model)
        current = latest
        item = {
            "file": media_name,
            "cached": bool(current),
            "available": bool(latest),
        }
        if include_sight and current:
            item["sight"] = {
                "caption": str(current.get("caption") or ""),
                "matches": list(current.get("matches") or []),
                "diagnostics": dict(current.get("diagnostics") or {}),
            }
        items.append(item)
    cached = sum(1 for item in items if item["cached"])
    available = sum(1 for item in items if item["available"])
    return {
        "version": VISION_VOCABULARY_SIGHT_VERSION,
        "model": str(model or ""),
        "contextSignature": signature,
        "total": len(items),
        "cached": cached,
        "available": available,
        "pending": max(0, len(items) - cached),
        "items": items,
    }


def save_vision_vocabulary_sight(folder, media_name, model, existing_groups, sight_payload, caption_template=""):
    folder_path = _resolve_folder(folder)
    media_name = _validate_media_name(media_name)
    model = str(model or "").strip()
    if not model:
        raise ValueError("Vision model is required.")
    normalized_groups = _normalize_vocabulary_groups(existing_groups)
    if not normalized_groups:
        raise ValueError("Context Sight needs at least one existing annotation group.")
    sight_payload = normalize_vision_vocabulary_sight_payload(sight_payload, normalized_groups)

    media_path = folder_path / media_name
    if not media_path.exists() or not media_path.is_file():
        raise FileNotFoundError("Media file not found")
    if media_path.suffix.casefold() not in VISION_MEDIA_EXTS:
        raise ValueError("Context Sight supports images and videos.")

    stat = media_path.stat()
    sight = {
        "version": VISION_VOCABULARY_SIGHT_VERSION,
        "model": model,
        "contextSignature": vision_vocabulary_group_signature(normalized_groups, caption_template),
        "caption": sight_payload["caption"],
        "matches": sight_payload["matches"],
        "diagnostics": sight_payload.get("diagnostics") or {"unmatched": [], "unmatchedCount": 0},
        "mtime": int(stat.st_mtime),
        "size": int(stat.st_size),
        "updatedAt": time.time(),
    }
    return set_media_metadata_analysis_block(
        folder_path,
        media_name,
        "vision_vocabulary_sight",
        sight,
    )


def _evidence_key(category, label):
    return category.casefold(), _clean(label, 0).casefold()


def _add_evidence(buckets, media, category, label, context):
    label = _clean(label, 0)
    if not label:
        return
    key = _evidence_key(category, label)
    row = buckets.get(key)
    if row is None:
        row = {
            "category": category,
            "label": label,
            "media": set(),
            "contexts": [],
        }
        buckets[key] = row
    row["media"].add(media)
    context = _clean(context, 0)
    if context and context not in row["contexts"] and len(row["contexts"]) < 2:
        row["contexts"].append(context)


def mine_sight_records(records, limit=240, minimum_support=None):
    prepared = []
    for row in records if isinstance(records, list) else []:
        if not isinstance(row, dict):
            continue
        media = str(row.get("file") or "").strip()
        description = _clean(row.get("description"), 0)
        inventory = row.get("inventory")
        if media and description and isinstance(inventory, dict):
            prepared.append({
                "file": media,
                "description": description,
                "inventory": normalize_vision_schema_sight_payload({
                    "description": description,
                    "inventory": inventory,
                })["inventory"],
            })

    buckets = {}
    for row in prepared:
        media = row["file"]
        context = row["description"]
        inventory = row["inventory"]

        for value in inventory["viewpoint"]:
            _add_evidence(buckets, media, "viewpoint", value, context)
        for value in inventory["position"]:
            _add_evidence(buckets, media, "position", value, context)

        for thing in inventory["things"]:
            name = thing["name"]
            _add_evidence(buckets, media, "thing", name, context)
            for quality in thing["qualities"]:
                _add_evidence(buckets, media, "quality", name + ": " + quality, context)

        for color in inventory["colors"]:
            _add_evidence(buckets, media, "color", color["thing"] + ": " + color["color"], context)

        for field in ("setting", "background", "lighting", "surface", "details"):
            category = "detail" if field == "details" else field
            for value in inventory[field]:
                _add_evidence(buckets, media, category, value, context)

    minimum_support = (2 if len(prepared) >= 4 else 1) if minimum_support is None else minimum_support
    candidates = [
        row for row in buckets.values()
        if len(row["media"]) >= minimum_support
    ]
    candidates.sort(key=lambda row: (
        -len(row["media"]),
        row["category"],
        row["label"].casefold(),
    ))

    evidence = []
    selected = candidates if limit is None else candidates[:max(1, int(limit))]
    for index, row in enumerate(selected, start=1):
        media = sorted(row["media"], key=str.casefold)
        evidence.append({
            "id": "e{:03d}".format(index),
            "category": row["category"],
            "label": row["label"],
            "count": len(media),
            "media": media,
            "examples": media[:6],
            "contexts": row["contexts"][:2],
        })
    return {
        "version": VISION_SCHEMA_MINING_VERSION,
        "itemCount": len(prepared),
        "evidenceCount": len(evidence),
        "evidence": evidence,
    }


def vision_sight_records(folder, model, files=None):
    status = vision_sight_status(folder, model, include_sight=True)
    wanted = {
        str(value or "").strip()
        for value in (files or [])
        if str(value or "").strip()
    }
    records = []
    for item in status["items"]:
        if wanted and item["file"] not in wanted:
            continue
        sight = item.get("sight") if isinstance(item.get("sight"), dict) else {}
        description = str(sight.get("description") or "").strip()
        inventory = sight.get("inventory") if isinstance(sight.get("inventory"), dict) else None
        if not item.get("structured") or not description or inventory is None:
            continue
        records.append({
            "file": item["file"],
            "description": description,
            "inventory": inventory,
        })
    return records


def mine_vision_sight(folder, model, files=None):
    status = vision_sight_status(folder, model, include_sight=True)
    records = vision_sight_records(folder, model, files=files)
    analysis = mine_sight_records(records)
    analysis["visionModel"] = str(model or "")
    analysis["coverage"] = {
        "cached": status["cached"],
        "structured": status["structured"],
        "total": status["total"],
    }
    return analysis


def vision_vocabulary_sight_records(
    folder,
    model,
    existing_groups,
    files=None,
    caption_template="",
    current_context=True,
):
    folder_path = _resolve_folder(folder)
    metadata = _load_metadata(folder_path)
    signature = (
        vision_vocabulary_group_signature(existing_groups, caption_template)
        if current_context else ""
    )
    wanted = {
        str(value or "").strip()
        for value in (files or [])
        if str(value or "").strip()
    }
    records = []
    for media_name in list_media_files(folder):
        if wanted and media_name not in wanted:
            continue
        media_path = folder_path / media_name
        if media_path.suffix.casefold() not in VISION_MEDIA_EXTS:
            continue
        sight = (
            _cached_vocabulary_sight_block(folder_path, media_name, metadata, model, signature)
            if current_context
            else _valid_vocabulary_sight_block(folder_path, media_name, metadata, model)
        )
        if not sight:
            continue
        records.append({
            "file": media_name,
            "caption": str(sight.get("caption") or ""),
            "matches": list(sight.get("matches") or []),
            "diagnostics": dict(sight.get("diagnostics") or {}),
        })
    return records


def mine_vocabulary_sight_records(records, limit=360, singleton_limit_per_group=18):
    buckets = {}
    dimension_order = []
    captions = []

    def add(media, group, term, context):
        group = _clean(group, 120)
        term = _clean(term)
        if not group or not term:
            return
        group_key = group.casefold()
        key = (group_key, term.casefold())
        if group_key not in dimension_order:
            dimension_order.append(group_key)
        row = buckets.get(key)
        if row is None:
            row = {
                "source": "context",
                "category": "group",
                "suggestedGroup": group,
                "label": term,
                "media": set(),
                "contexts": [],
            }
            buckets[key] = row
        row["media"].add(media)
        context = _clean(context, 0)
        if context and context not in row["contexts"] and len(row["contexts"]) < 2:
            row["contexts"].append(context)

    prepared_count = 0
    for record in records if isinstance(records, list) else []:
        if not isinstance(record, dict):
            continue
        media = str(record.get("file") or "").strip()
        caption = _clean(record.get("caption"), 0)
        if not media or not caption:
            continue
        prepared_count += 1
        captions.append({"file": media, "caption": caption})
        for match in record.get("matches") if isinstance(record.get("matches"), list) else []:
            if not isinstance(match, dict):
                continue
            group = _clean(match.get("group"), 120)
            for term in match.get("terms") if isinstance(match.get("terms"), list) else []:
                add(media, group, term, caption)

        diagnostics = record.get("diagnostics") if isinstance(record.get("diagnostics"), dict) else {}
        for unmatched in diagnostics.get("unmatched") if isinstance(diagnostics.get("unmatched"), list) else []:
            if not isinstance(unmatched, dict):
                continue
            group = _clean(unmatched.get("group"), 120)
            reason = str(unmatched.get("reason") or "").strip()
            for term in unmatched.get("terms") if isinstance(unmatched.get("terms"), list) else []:
                term = _clean(term)
                if not group or not term:
                    continue
                key = (group.casefold(), term.casefold())
                row = buckets.get(key)
                if row is None:
                    row = {
                        "source": "context_unmatched",
                        "category": "group" if reason == "unknown_term" else "other",
                        "suggestedGroup": group,
                        "label": term,
                        "media": set(),
                        "contexts": [],
                    }
                    buckets[key] = row
                    if group.casefold() not in dimension_order:
                        dimension_order.append(group.casefold())
                row["media"].add(media)
                context = _clean(caption, 0)
                if context and context not in row["contexts"] and len(row["contexts"]) < 2:
                    row["contexts"].append(context)

    recurring = [row for row in buckets.values() if len(row["media"]) >= 2]
    recurring.sort(key=lambda row: (
        row["suggestedGroup"].casefold(),
        -len(row["media"]),
        row["label"].casefold(),
    ))

    singleton_by_dimension = defaultdict(list)
    for row in buckets.values():
        if len(row["media"]) == 1:
            singleton_by_dimension[row["suggestedGroup"].casefold()].append(row)
    singletons = []
    for dimension in dimension_order:
        rows = singleton_by_dimension.get(dimension, [])
        rows.sort(key=lambda row: row["label"].casefold())
        singletons.extend(rows[:max(0, int(singleton_limit_per_group))])

    candidates = (recurring + singletons)[:max(1, int(limit))]
    evidence = []
    for index, row in enumerate(candidates, start=1):
        media = sorted(row["media"], key=str.casefold)
        evidence.append({
            "id": "g{:03d}".format(index),
            "source": row["source"],
            "category": row["category"],
            "suggestedGroup": row["suggestedGroup"],
            "label": row["label"],
            "count": len(media),
            "media": media,
            "examples": media[:6],
            "contexts": row["contexts"][:2],
        })
    return {
        "version": VISION_VOCABULARY_MINING_VERSION,
        "itemCount": prepared_count,
        "evidenceCount": len(evidence),
        "evidence": evidence,
        "captions": captions,
    }


def mine_vision_vocabulary(folder, model, existing_groups, files=None, caption_template=""):
    # One active evidence source. Old Context Sight records remain on disk until explicitly removed.
    open_records = vision_sight_records(folder, model, files=files)
    analysis = mine_sight_records(open_records, limit=240)
    evidence = []
    for index, row in enumerate(analysis.get("evidence") or [], start=1):
        copied = dict(row)
        copied["id"] = "o{:03d}".format(index)
        copied["source"] = "sight"
        copied["suggestedGroup"] = ""
        evidence.append(copied)
    return {
        "version": VISION_VOCABULARY_MINING_VERSION,
        "visionModel": str(model or ""),
        "itemCount": len(open_records),
        "openItemCount": len(open_records),
        "schemaAwareItemCount": 0,
        "evidenceCount": len(evidence),
        "evidence": evidence,
        "coverage": {"open": len(open_records), "schemaAware": 0},
    }
