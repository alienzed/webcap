import copy
import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import config as app_config
from .originals import MEDIA_ALL_EXTS
from .video_frame_ops import VIDEO_EXTS, extract_boundary_frame_png
from .storyboard_workshop import proposed_shot_prompt, timed_shot_bounds, workshop_context_sections


STORYBOARD_VERSION = 1
PROJECT_DEEP_QA_VERSION = 1
SCENE_SUMMARY_VERSION = 1
STORYBOARD_DIRNAME = "storyboards"
STORY_FILE = "story.json"
VALID_STATUSES = {"active", "complete", "archived"}
VALID_SEED_MODES = {"random", "fixed"}
VALID_INVARIANT_KINDS = {"visual", "character", "location", "world", "sound", "custom"}
VALID_STORY_ICONS = {"book", "image", "star", "film", "eye", "spark", "mountain", "calendar", "camera", "clapperboard", "music", "microphone", "headphones", "heart", "moon", "sun", "cloud", "lightning", "fire", "compass", "map", "globe", "home", "building", "car", "train", "plane", "ship", "tree", "flower", "paw", "skull", "crown", "gem", "rocket", "robot", "ghost", "mask", "coffee", "clock", "key"}
VALID_REFERENCE_ROLES = {"first_frame", "last_frame", "guide_frame"}
VALID_REFERENCE_FRAMES = {"first", "last"}
ASPECT_RATIO_OPTIONS = (
    "1:1 (Square)",
    "2:3 (Portrait Photo)",
    "3:2 (Photo)",
    "3:4 (Portrait Standard)",
    "4:3 (Standard)",
    "9:16 (Portrait Widescreen)",
    "16:9 (Widescreen)",
    "21:9 (Ultrawide)",
)
DEFAULT_TARGET_SCENE_COUNT = 12
DEFAULT_STORY_ASPECT_RATIO = "4:3 (Standard)"
DEFAULT_STORY_MEGAPIXELS = 0.2

_mutation_lock = threading.RLock()
_logger = logging.getLogger(__name__)


def _serialized_mutation(func):
    def wrapped(*args, **kwargs):
        with _mutation_lock:
            return func(*args, **kwargs)
    return wrapped


def _utc_now():
    return datetime.now(timezone.utc).isoformat()


def storyboard_root():
    return app_config.output_root().resolve() / STORYBOARD_DIRNAME


def _safe_story_id(value):
    story_id = str(value or "").strip()
    if not story_id or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,119}", story_id):
        raise ValueError("Invalid Story ID.")
    return story_id


def _new_id(prefix):
    return prefix + "-" + uuid.uuid4().hex[:12]


def _story_dir(story_id):
    return storyboard_root() / _safe_story_id(story_id)


def _story_path(story_id):
    return _story_dir(story_id) / STORY_FILE


def _read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Could not read Storyboard metadata: " + str(path)) from exc


def _write_json_atomic(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def _restore_order_metadata(item):
    metadata = item.get("_restoreOrder") if isinstance(item.get("_restoreOrder"), dict) else {}
    return {
        "index": metadata.get("index", item.get("removedOrderIndex")),
        "beforeId": str(metadata.get("beforeId", item.get("removedBeforeId")) or ""),
        "afterId": str(metadata.get("afterId", item.get("removedAfterId")) or ""),
    }


def _restore_ordered_id(order, item_id, removed, active_items):
    restored = list(order or [])
    metadata = _restore_order_metadata(removed)
    lower_bounds = []
    upper_bounds = []
    before_id = metadata["beforeId"]
    after_id = metadata["afterId"]
    if before_id and before_id in restored:
        lower_bounds.append(restored.index(before_id) + 1)
    if after_id and after_id in restored:
        upper_bounds.append(restored.index(after_id))

    for active_id in restored:
        active = active_items.get(active_id) if isinstance(active_items, dict) else None
        if not isinstance(active, dict):
            continue
        active_metadata = _restore_order_metadata(active)
        if active_metadata["beforeId"] == item_id:
            upper_bounds.append(restored.index(active_id))
        if active_metadata["afterId"] == item_id:
            lower_bounds.append(restored.index(active_id) + 1)

    lower = max(lower_bounds, default=0)
    upper = min(upper_bounds, default=len(restored))
    if lower <= upper and (lower_bounds or upper_bounds):
        restored.insert(upper if upper_bounds else lower, item_id)
        return restored
    try:
        index = int(metadata["index"])
    except (TypeError, ValueError):
        index = len(restored)
    restored.insert(max(0, min(index, len(restored))), item_id)
    return restored


def _normalize_tags(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("Story tags must be a list.")
    result = []
    seen = set()
    for item in value:
        tag = str(item or "").strip()
        if not tag:
            continue
        key = tag.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(tag)
    return result


def _normalize_loras(value, *, allow_enabled=False):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("LoRAs must be a list.")
    result = []
    seen = set()
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("Each LoRA must be an object.")
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        key = name.casefold()
        if key in seen:
            raise ValueError("LoRAs must not contain duplicates.")
        try:
            strength = float(item.get("strength", 1.0))
        except (TypeError, ValueError) as exc:
            raise ValueError("LoRA strength must be numeric.") from exc
        if not (-100.0 < strength < 100.0):
            raise ValueError("LoRA strength is outside a reasonable range.")
        normalized = {"name": name, "strength": strength}
        if allow_enabled and "enabled" in item:
            if not isinstance(item.get("enabled"), bool):
                raise ValueError("LoRA enabled must be boolean.")
            if item["enabled"] is False:
                normalized["enabled"] = False
        seen.add(key)
        result.append(normalized)
    return result


def _normalize_story_invariants(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("Story invariants must be a list.")
    result = []
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("Each Story invariant must be an object.")
        kind = str(item.get("kind") or "custom").strip().lower()
        if kind not in VALID_INVARIANT_KINDS:
            raise ValueError("Story invariant kind is unsupported.")
        title = str(item.get("title") or "").strip()
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        result.append({"kind": kind, "title": title, "text": text})
    return result


STORY_GUIDELINE_KEYS = ("visualFocus", "creativeDirection", "variation", "pacing", "sceneRelationships")


def _normalize_story_guidelines(value):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("Story guidelines must be an object.")
    return {key: str(value.get(key) or "").strip() for key in STORY_GUIDELINE_KEYS if str(value.get(key) or "").strip()}


def _normalize_scene_invariant_refs(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("Scene invariantRefs must be a list.")
    result = []
    seen = set()
    for raw in value:
        if not isinstance(raw, dict):
            raise ValueError("Each Scene invariantRef must be an object.")
        kind = str(raw.get("kind") or "").strip().lower()
        title = str(raw.get("title") or "").strip()
        if kind not in {"character", "location"} or not title:
            raise ValueError("Scene invariantRefs must contain a character/location kind and non-empty title.")
        key = (kind, title.casefold())
        if key in seen:
            continue
        seen.add(key)
        result.append({"kind": kind, "title": title})
    return result


def _normalize_shared_context_refs(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("Scene sharedContextRefs must be a list.")
    result = []
    seen = set()
    for raw in value:
        ref = str(raw or "").strip()
        if not ref:
            raise ValueError("Scene sharedContextRefs must contain non-empty strings.")
        key = ref.casefold()
        if key in seen:
            raise ValueError("Scene sharedContextRefs must not contain duplicates.")
        seen.add(key)
        result.append(ref)
    return result



def _normalize_lora_phrase_choices(value):
    """Approved prompt phrases are separate from ComfyUI LoRA assignments."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("LoRA phrase selections must be a mapping.")
    result = {}
    for name, phrases in value.items():
        if not isinstance(name, str) or not name.strip() or not isinstance(phrases, list):
            raise ValueError("Invalid LoRA phrase entry.")
        if any(not isinstance(phrase, str) for phrase in phrases):
            raise ValueError("LoRA phrases must be text.")
        result[name] = [phrase for phrase in phrases if phrase.strip()]
    return result


def _normalize_story_lora_overrides(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("Story LoRA overrides must be a list.")
    result = []
    seen = set()
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("Each Story LoRA override must be an object.")
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        key = name.casefold()
        if key in seen:
            raise ValueError("Story LoRA overrides must not contain duplicates.")
        normalized = {"name": name}
        if "enabled" in item:
            if not isinstance(item.get("enabled"), bool):
                raise ValueError("Story LoRA override enabled must be boolean.")
            normalized["enabled"] = item["enabled"]
        if "strength" in item and item.get("strength") not in ("", None):
            try:
                strength = float(item["strength"])
            except (TypeError, ValueError) as exc:
                raise ValueError("Story LoRA override strength must be numeric.") from exc
            if not (-100.0 < strength < 100.0):
                raise ValueError("Story LoRA override strength is outside a reasonable range.")
            normalized["strength"] = strength
        if len(normalized) > 1:
            result.append(normalized)
        seen.add(key)
    return result


def _normalize_target_scene_count(value):
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Story target Scene count must be an integer or Auto.")
    try:
        count = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Story target Scene count must be an integer or Auto.") from exc
    if count < 2 or count > 50:
        raise ValueError("Story target Scene count must be between 2 and 50.")
    return count


def _normalize_story_generation_defaults(value=None, existing=None):
    if value is not None and not isinstance(value, dict):
        raise ValueError("Story generation defaults must be an object.")
    current = existing if isinstance(existing, dict) else {}
    supplied = value if isinstance(value, dict) else {}

    aspect_ratio = str(
        supplied.get("aspectRatio", current.get("aspectRatio", DEFAULT_STORY_ASPECT_RATIO))
        or DEFAULT_STORY_ASPECT_RATIO
    ).strip()
    if aspect_ratio not in ASPECT_RATIO_OPTIONS:
        raise ValueError("Unsupported Storyboard aspect ratio: " + aspect_ratio)

    megapixels_value = supplied.get("megapixels", current.get("megapixels", DEFAULT_STORY_MEGAPIXELS))
    if isinstance(megapixels_value, bool):
        raise ValueError("Story megapixels must be a number.")
    try:
        megapixels = float(megapixels_value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Story megapixels must be a number.") from exc
    if megapixels <= 0:
        raise ValueError("Story megapixels must be greater than zero.")

    return {
        "aspectRatio": aspect_ratio,
        "megapixels": megapixels,
    }


def resolve_scene_generation_defaults(story, scene):
    defaults = _normalize_story_generation_defaults((story or {}).get("generationDefaults"))
    aspect_ratio = str((scene or {}).get("aspectRatio") or "").strip() or defaults["aspectRatio"]
    if aspect_ratio not in ASPECT_RATIO_OPTIONS:
        raise ValueError("Unsupported Storyboard aspect ratio: " + aspect_ratio)

    megapixels_value = (scene or {}).get("megapixels")
    if megapixels_value in (None, ""):
        megapixels = defaults["megapixels"]
    else:
        if isinstance(megapixels_value, bool):
            raise ValueError("Scene megapixels must be a number.")
        try:
            megapixels = float(megapixels_value)
        except (TypeError, ValueError) as exc:
            raise ValueError("Scene megapixels must be a number.") from exc
        if megapixels <= 0:
            raise ValueError("Scene megapixels must be greater than zero.")

    return {
        "aspectRatio": aspect_ratio,
        "megapixels": megapixels,
    }


def resolve_scene_invariant_context(story, scene):
    refs = scene.get("invariantRefs") if isinstance((scene or {}).get("invariantRefs"), list) else []
    invariants = story.get("invariants") if isinstance((story or {}).get("invariants"), list) else []
    by_key = {}
    for item in invariants:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        title = str(item.get("title") or "").strip()
        text = str(item.get("text") or "").strip()
        if kind in {"character", "location"} and title and text:
            by_key[(kind, title.casefold())] = kind.capitalize() + " " + title + ": " + text
    lines = []
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        kind = str(ref.get("kind") or "").strip().lower()
        title = str(ref.get("title") or "").strip()
        value = by_key.get((kind, title.casefold()))
        if value:
            lines.append(value)
    return "\n".join(lines)


def resolve_scene_shared_context(story, scene):
    refs = scene.get("sharedContextRefs") if isinstance((scene or {}).get("sharedContextRefs"), list) else []
    if not refs:
        return ""
    development = story.get("development") if isinstance((story or {}).get("development"), dict) else {}
    plan = development.get("plan") if isinstance(development.get("plan"), dict) else {}
    shared = plan.get("sharedContext") if isinstance(plan.get("sharedContext"), dict) else {}
    by_id = {}
    for category in ("subjects", "wardrobes", "locations", "persistentFacts"):
        items = shared.get(category) if isinstance(shared.get(category), list) else []
        for item in items:
            if not isinstance(item, dict):
                continue
            context_id = str(item.get("id") or "").strip()
            description = str(item.get("description") or "").strip()
            if context_id and description:
                by_id[context_id] = (
                    (str(item.get("label") or context_id).strip() or context_id)
                    + ": "
                    + description
                )
    return "\n".join(
        by_id[ref]
        for ref in (str(value or "").strip() for value in refs)
        if ref in by_id
    )


def resolve_scene_loras(story, scene):
    story_loras = _normalize_loras((story or {}).get("loras", []), allow_enabled=True)
    scene_loras = _normalize_loras((scene or {}).get("loras", []))
    overrides = {
        item["name"].casefold(): item
        for item in _normalize_story_lora_overrides((scene or {}).get("storyLoraOverrides", []))
    }
    story_names = {item["name"].casefold() for item in story_loras}

    resolved = []
    for item in story_loras:
        override = overrides.get(item["name"].casefold(), {})
        if override.get("enabled") is False:
            continue
        # A Scene may explicitly enable a globally disabled Story LoRA
        # without enabling it in any other Scene.
        if item.get("enabled") is False and override.get("enabled") is not True:
            continue
        resolved.append({
            "name": item["name"],
            "strength": override.get("strength", item["strength"]),
        })

    for item in scene_loras:
        if item["name"].casefold() in story_names:
            raise ValueError(
                "Scene-specific LoRA duplicates a Story LoRA; use the inherited Story LoRA controls instead."
            )
        resolved.append(item)
    return resolved


def scene_summary_signature(prompt):
    source = f"{SCENE_SUMMARY_VERSION}\0{prompt}"
    return hashlib.sha256(source.encode("utf-8")).hexdigest()


def current_scene_summary(scene):
    """Only a summary derived from this exact saved prompt is current."""
    prompt = str(scene.get("prompt") or "")
    summary = scene.get("summary")
    if (prompt.strip() and isinstance(summary, str) and summary.strip()
            and scene.get("summarySourceSignature") == scene_summary_signature(prompt)):
        return summary
    return None


def _normalize_scene(scene_id, value, existing=None):
    if not isinstance(value, dict):
        raise ValueError("Scene data must be an object.")
    now = _utc_now()
    current = existing if isinstance(existing, dict) else {}
    seed_mode = str(value.get("seedMode", current.get("seedMode", "random")) or "random").strip().lower()
    if seed_mode not in VALID_SEED_MODES:
        raise ValueError("Scene seed mode must be random or fixed.")

    seed = value.get("seed", current.get("seed"))
    if seed in ("", None):
        seed = None
    else:
        try:
            seed = int(seed)
        except (TypeError, ValueError) as exc:
            raise ValueError("Scene seed must be an integer.") from exc
        if seed < 0:
            raise ValueError("Scene seed must be zero or greater.")

    refine_complete = value.get("refineComplete", current.get("refineComplete", False))
    if not isinstance(refine_complete, bool):
        raise ValueError("Scene refineComplete must be boolean.")

    duration = value.get("durationSeconds", current.get("durationSeconds", 6))
    try:
        duration = float(duration)
    except (TypeError, ValueError) as exc:
        raise ValueError("Scene duration must be a number.") from exc
    if duration <= 0:
        raise ValueError("Scene duration must be greater than zero.")

    if "aspectRatio" in value:
        aspect_ratio_value = value.get("aspectRatio")
    else:
        aspect_ratio_value = current.get("aspectRatio") if "aspectRatio" in current else None
    aspect_ratio = str(aspect_ratio_value or "").strip() or None
    if aspect_ratio is not None and aspect_ratio not in ASPECT_RATIO_OPTIONS:
        raise ValueError("Unsupported Storyboard aspect ratio: " + aspect_ratio)

    if "megapixels" in value:
        megapixels_value = value.get("megapixels")
    else:
        megapixels_value = current.get("megapixels") if "megapixels" in current else None
    if megapixels_value in (None, ""):
        megapixels = None
    else:
        if isinstance(megapixels_value, bool):
            raise ValueError("Scene megapixels must be a number.")
        try:
            megapixels = float(megapixels_value)
        except (TypeError, ValueError) as exc:
            raise ValueError("Scene megapixels must be a number.") from exc
        if megapixels <= 0:
            raise ValueError("Scene megapixels must be greater than zero.")

    from .workflow_templates import stored_h3_mode
    raw_mode = value.get("samplingMode", current.get("samplingMode", "classic"))
    # Preserve saved identity even if a mode is deleted. Queueing resolves
    # the catalogue and reports missing recipes rather than choosing another.
    sampling_mode = stored_h3_mode(raw_mode)

    normalized = {
        "id": scene_id,
        "title": str(value.get("title", current.get("title", "")) or "").strip(),
        "prompt": str(value.get("prompt", current.get("prompt", "")) or ""),
        "previousPrompt": (
            str(value.get("previousPrompt"))
            if isinstance(value.get("previousPrompt"), str)
            else (current.get("previousPrompt") if isinstance(current.get("previousPrompt"), str) else None)
        ),
        "previousRevision": (
            copy.deepcopy(value.get("previousRevision"))
            if isinstance(value.get("previousRevision"), dict)
            else (
                None
                if "previousRevision" in value
                else (
                    copy.deepcopy(current.get("previousRevision"))
                    if isinstance(current.get("previousRevision"), dict)
                    else None
                )
            )
        ),
        "promptDirectorModel": str(value.get("promptDirectorModel", current.get("promptDirectorModel", "")) or "").strip(),
        "promptDirectorJobId": str(value.get("promptDirectorJobId", current.get("promptDirectorJobId", "")) or "").strip(),
        "refineComplete": refine_complete,
        "planDirectorModel": str(value.get("planDirectorModel", current.get("planDirectorModel", "")) or "").strip(),
        "invariantRefs": _normalize_scene_invariant_refs(
            value.get("invariantRefs", current.get("invariantRefs", []))
        ),
        "sharedContextRefs": _normalize_shared_context_refs(
            value.get("sharedContextRefs", current.get("sharedContextRefs", []))
        ),
        "durationSeconds": duration,
        "samplingMode": sampling_mode,
        "aspectRatio": aspect_ratio,
        "megapixels": megapixels,
        "seed": seed,
        "seedMode": seed_mode,
        "loras": _normalize_loras(value.get("loras", current.get("loras", []))),
        "directorLoraPhrases": _normalize_lora_phrase_choices(
            value.get("directorLoraPhrases", current.get("directorLoraPhrases", {}))
        ),
        "storyLoraOverrides": _normalize_story_lora_overrides(
            value.get("storyLoraOverrides", current.get("storyLoraOverrides", []))
        ),
        "references": list(current.get("references") or []),
        "notes": str(value.get("notes", current.get("notes", "")) or ""),
        "takes": dict(current.get("takes") or {}) if isinstance(current.get("takes"), dict) else {},
        "removedTakes": dict(current.get("removedTakes") or {}) if isinstance(current.get("removedTakes"), dict) else {},
        "takeOrder": list(current.get("takeOrder") or []),
        "selectedTakeId": current.get("selectedTakeId"),
        "createdAt": current.get("createdAt") or now,
        "updatedAt": now,
    }
    if isinstance(current.get("_restoreOrder"), dict):
        normalized["_restoreOrder"] = copy.deepcopy(current["_restoreOrder"])
    # Retain legacy metadata until explicitly replaced by a derived summary.
    # Ordinary Scene writes cannot author summary fields. A prompt change
    # invalidates only the generated summary, never the creative content.
    for key in ("entryState", "exitState", "intent"):
        if key in current:
            normalized[key] = copy.deepcopy(current[key])
    if "summarySourceSignature" not in current:
        if "summary" in current:
            normalized["summary"] = copy.deepcopy(current["summary"])
    elif (current_scene_summary(current) is not None
          and normalized["prompt"] == current.get("prompt")):
        normalized["summary"] = current["summary"]
        normalized["summarySourceSignature"] = current["summarySourceSignature"]
    return normalized


def _normalize_story(payload, existing=None, story_id=None):
    if not isinstance(payload, dict):
        raise ValueError("Story data must be an object.")

    current = existing if isinstance(existing, dict) else {}
    now = _utc_now()
    resolved_id = _safe_story_id(story_id or current.get("id") or _new_id("story"))
    status = str(payload.get("status", current.get("status", "active")) or "active").strip().lower()
    if status not in VALID_STATUSES:
        raise ValueError("Story status must be active, complete, or archived.")
    icon = str(payload.get("icon", current.get("icon", "")) or "").strip().lower()
    if icon and icon not in VALID_STORY_ICONS:
        raise ValueError("Story icon is unsupported.")

    scenes = current.get("scenes") if isinstance(current.get("scenes"), dict) else {}
    removed_scenes = current.get("removedScenes") if isinstance(current.get("removedScenes"), dict) else {}
    scene_order = current.get("sceneOrder") if isinstance(current.get("sceneOrder"), list) else []
    scene_order = [scene_id for scene_id in scene_order if scene_id in scenes]

    target_scene_count = _normalize_target_scene_count(
        payload.get("targetSceneCount", current.get("targetSceneCount", DEFAULT_TARGET_SCENE_COUNT))
    )
    generation_defaults = _normalize_story_generation_defaults(
        payload.get("generationDefaults") if "generationDefaults" in payload else None,
        current.get("generationDefaults"),
    )

    return {
        "version": STORYBOARD_VERSION,
        "id": resolved_id,
        "title": str(payload.get("title", current.get("title", "")) or "").strip(),
        "icon": icon,
        "concept": str(payload.get("concept", current.get("concept", "")) or ""),
        "previousConcept": current.get("previousConcept") if isinstance(current.get("previousConcept"), str) else None,
        "style": str(payload.get("style", current.get("style", "")) or ""),
        "repairInstruction": str(payload.get("repairInstruction", current.get("repairInstruction", "")) or ""),
        "repairComplete": bool(payload.get("repairComplete", current.get("repairComplete", False))),
        "invariants": _normalize_story_invariants(payload.get("invariants", current.get("invariants", []))),
        "guidelines": _normalize_story_guidelines(payload.get("guidelines", current.get("guidelines", {}))),
        "loras": _normalize_loras(payload.get("loras", current.get("loras", [])), allow_enabled=True),
        "directorLoraPlanning": payload.get("directorLoraPlanning", current.get("directorLoraPlanning", False)) is True,
        "directorLoraPhrases": _normalize_lora_phrase_choices(
            payload.get("directorLoraPhrases", current.get("directorLoraPhrases", {}))
        ),
        "targetSceneCount": target_scene_count,
        "generationDefaults": generation_defaults,
        "tags": _normalize_tags(payload.get("tags", current.get("tags", []))),
        "status": status,
        "mediaArchivedAt": current.get("mediaArchivedAt"),
        "pinned": bool(payload.get("pinned", current.get("pinned", False))),
        "createdAt": current.get("createdAt") or now,
        "updatedAt": now,
        "sceneOrder": scene_order,
        "scenes": scenes,
        "removedScenes": removed_scenes,
        "development": copy.deepcopy(current.get("development")) if isinstance(current.get("development"), dict) else None,
        "previousSceneRepair": copy.deepcopy(current.get("previousSceneRepair")) if isinstance(current.get("previousSceneRepair"), dict) else None,
        "studioRevisions": copy.deepcopy(current.get("studioRevisions") or []),
    }


def list_stories():
    root = storyboard_root()
    if not root.is_dir():
        return []
    stories = []
    for child in root.iterdir():
        if not child.is_dir():
            continue
        path = child / STORY_FILE
        if not path.is_file():
            continue
        story = _read_json(path)
        stories.append({
            "id": story.get("id") or child.name,
            "title": story.get("title") or "",
            "icon": story.get("icon") if story.get("icon") in VALID_STORY_ICONS else "",
            "concept": story.get("concept") or "",
            "tags": story.get("tags") if isinstance(story.get("tags"), list) else [],
            "status": story.get("status") or "active",
            "pinned": bool(story.get("pinned")),
            "sceneCount": len(story.get("sceneOrder") or []),
            "createdAt": story.get("createdAt"),
            "updatedAt": story.get("updatedAt"),
        })
    pinned = [item for item in stories if item.get("pinned")]
    unpinned = [item for item in stories if not item.get("pinned")]
    pinned.sort(key=lambda item: str(item.get("updatedAt") or ""), reverse=True)
    unpinned.sort(key=lambda item: str(item.get("updatedAt") or ""), reverse=True)
    return pinned + unpinned


@_serialized_mutation
def create_story(payload):
    story = _normalize_story(payload or {})
    path = _story_path(story["id"])
    if path.exists():
        raise RuntimeError("Story already exists.")
    _write_json_atomic(path, story)
    (path.parent / "takes").mkdir(parents=True, exist_ok=True)
    return story



@_serialized_mutation
def create_studio_project(proposal):
    """Publish one reviewed Story and optional tentative Scene as a single visible unit.

    Stage the complete Story directory on the owning output filesystem. A failed
    validation or pre-publication write never exposes a partial Story.
    """
    if not isinstance(proposal, dict) or set(proposal) - {"title", "concept", "style", "invariants", "firstScene", "firstScenes"}:
        raise ValueError("Studio project proposal has unsupported fields.")
    title = proposal.get("title", "")
    concept = proposal.get("concept", "")
    style = proposal.get("style", "")
    invariants = proposal.get("invariants", [])
    if any(not isinstance(value, str) for value in (title, concept, style)):
        raise ValueError("Studio project title, concept and style must be text.")
    if not isinstance(invariants, list):
        raise ValueError("Studio project Invariants must be a list.")

    first = proposal.get("firstScene")
    many = proposal.get("firstScenes")
    if first is not None and many is not None:
        raise ValueError("Use one initial Scene list, not two competing sources.")
    initial = [first] if first is not None else (many if many is not None else [])
    if not isinstance(initial, list) or len(initial) > 32:
        raise ValueError("Project creation supports at most 32 reviewed initial Scenes.")
    for item in initial:
        if not isinstance(item, dict) or set(item) != {"title", "prompt"}:
            raise ValueError("Each initial Scene needs only title and prompt.")
        if not isinstance(item["title"], str) or not isinstance(item["prompt"], str):
            raise ValueError("Initial Scene title and description must be text.")
        if not item["prompt"].strip() or len(item["prompt"]) > 60000 or len(item["title"]) > 240:
            raise ValueError("Each initial Scene needs a complete prompt.")
    if not any((title.strip(), concept.strip(), style.strip(), invariants, initial)):
        raise ValueError("Project creation returned no usable material.")

    story = _normalize_story({
        "title": title, "concept": concept, "style": style,
        "invariants": invariants, "targetSceneCount": None,
    })
    for item in initial:
        scene_id = _new_id("scene")
        scene = _normalize_scene(scene_id, item)
        story["scenes"][scene_id] = scene
        story["sceneOrder"].append(scene_id)

    root = storyboard_root()
    root.mkdir(parents=True, exist_ok=True)
    destination = root / story["id"]
    if destination.exists():
        raise FileExistsError("Studio project ID already exists.")
    stage = Path(tempfile.mkdtemp(prefix=".studio-create-", dir=root))
    published = False
    try:
        (stage / "takes").mkdir()
        for scene_id in story["sceneOrder"]:
            (stage / "takes" / scene_id).mkdir()
        _write_json_atomic(stage / STORY_FILE, story)
        if destination.exists():
            raise FileExistsError("Studio project ID already exists.")
        os.rename(stage, destination)
        published = True
    finally:
        if not published and stage.exists():
            shutil.rmtree(stage)
    return story


@_serialized_mutation
def duplicate_story(story_id):
    source = load_story(story_id)
    source_scenes = source.get("scenes") if isinstance(source.get("scenes"), dict) else {}
    duplicate = _normalize_story({
        "title": (str(source.get("title") or "Untitled Story").strip() + " Copy").strip(),
        "icon": source.get("icon") or "",
        "concept": source.get("concept") or "",
        "style": source.get("style") or "",
        "repairInstruction": source.get("repairInstruction") or "",
        "invariants": copy.deepcopy(source.get("invariants") or []),
        "guidelines": copy.deepcopy(source.get("guidelines") or {}),
        "loras": copy.deepcopy(source.get("loras") or []),
        "targetSceneCount": source.get("targetSceneCount", DEFAULT_TARGET_SCENE_COUNT),
        "generationDefaults": copy.deepcopy(source.get("generationDefaults") or {}),
        "tags": copy.deepcopy(source.get("tags") or []),
        "status": "active",
        "pinned": False,
    })

    duplicate["sceneOrder"] = []
    duplicate["scenes"] = {}
    duplicate["removedScenes"] = {}
    duplicate["development"] = copy.deepcopy(source.get("development")) if isinstance(source.get("development"), dict) else None

    scene_fields = (
        "title", "prompt", "invariantRefs", "sharedContextRefs",
        "durationSeconds", "samplingMode", "aspectRatio", "megapixels", "seed", "seedMode",
        "loras", "storyLoraOverrides", "notes",
    )
    for source_scene_id in source.get("sceneOrder") or []:
        current = source_scenes.get(source_scene_id)
        if not isinstance(current, dict):
            raise RuntimeError("Story scene order is invalid.")
        scene_id = _new_id("scene")
        payload = {key: copy.deepcopy(current.get(key)) for key in scene_fields if key in current}
        scene = _normalize_scene(scene_id, payload)
        if current_scene_summary(current) is not None:
            scene["summary"] = current["summary"]
            scene["summarySourceSignature"] = current["summarySourceSignature"]
        duplicate["scenes"][scene_id] = scene
        duplicate["sceneOrder"].append(scene_id)

    path = _story_path(duplicate["id"])
    if path.exists():
        raise RuntimeError("Story already exists.")
    _write_json_atomic(path, duplicate)
    (path.parent / "takes").mkdir(parents=True, exist_ok=True)
    for scene_id in duplicate["sceneOrder"]:
        (path.parent / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return duplicate


@_serialized_mutation
def delete_story(story_id):
    resolved_id = _safe_story_id(story_id)
    directory = _story_dir(resolved_id)
    if directory.is_symlink():
        raise RuntimeError("Storyboard Story folder must not be a symlink.")
    story = load_story(resolved_id)
    shutil.rmtree(directory)
    return story["id"]


def load_story(story_id):
    path = _story_path(story_id)
    if not path.is_file():
        raise FileNotFoundError("Story does not exist.")
    story = _read_json(path)
    if story.get("id") != _safe_story_id(story_id):
        raise RuntimeError("Story metadata ID does not match its folder.")
    return story


@_serialized_mutation
def save_scene_summary(story_id, scene_id, expected_signature, summary):
    story = load_story(story_id)
    _, scene = _scene_for_story(story, scene_id)
    prompt = str(scene.get("prompt") or "")
    if not prompt.strip() or scene_summary_signature(prompt) != expected_signature:
        raise RuntimeError("Scene prompt changed during summarization. Refresh the summary for the current prompt.")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("Director returned no Scene summary.")
    existing = current_scene_summary(scene)
    if existing is not None:
        return existing
    scene["summary"] = summary.strip()
    scene["summarySourceSignature"] = expected_signature
    # Derived metadata does not change the creative revision or project ordering.
    _write_json_atomic(_story_path(story_id), story)
    return scene["summary"]


def project_discussion_snapshot(story_id):
    """Compact saved Project context; never read stale summaries or emit H3 prompts."""
    story = load_story(story_id)
    rows = []
    for number, scene_id in enumerate(story["sceneOrder"], start=1):
        scene = story["scenes"][scene_id]
        rows.append({
            "id": scene_id, "number": number, "title": scene.get("title", ""),
            "durationSeconds": scene.get("durationSeconds"),
            "hasPrompt": bool(str(scene.get("prompt") or "").strip()),
            "summary": current_scene_summary(scene),
        })
    return {
        "project": {"title": story.get("title", ""), "concept": story.get("concept", ""),
                    "style": story.get("style", ""), "invariants": story.get("invariants", [])},
        "savedAt": story["updatedAt"],
        "scenes": rows,
    }


def _project_deep_qa_source(story):
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    order = story.get("sceneOrder") if isinstance(story.get("sceneOrder"), list) else []
    return {
        "analysisVersion": PROJECT_DEEP_QA_VERSION,
        "title": str(story.get("title") or ""),
        "concept": str(story.get("concept") or ""),
        "style": str(story.get("style") or ""),
        "invariants": story.get("invariants") if isinstance(story.get("invariants"), list) else [],
        "guidelines": story.get("guidelines") if isinstance(story.get("guidelines"), dict) else {},
        "sceneOrder": order,
        "scenes": {
            scene_id: {
                "title": str((scenes.get(scene_id) or {}).get("title") or ""),
                "durationSeconds": (scenes.get(scene_id) or {}).get("durationSeconds"),
                "prompt": str((scenes.get(scene_id) or {}).get("prompt") or ""),
            }
            for scene_id in order if isinstance(scenes.get(scene_id), dict)
        },
    }


def project_deep_qa_signature(story):
    source = json.dumps(_project_deep_qa_source(story), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(source.encode("utf-8")).hexdigest()


@_serialized_mutation
def save_project_deep_qa(story_id, findings, model_id="", job_id="", expected_signature=""):
    story = load_story(story_id)
    current_signature = project_deep_qa_signature(story)
    if expected_signature and current_signature != str(expected_signature):
        raise RuntimeError("Project changed during Deep QA. Rerun the analysis to refresh its findings.")
    if not isinstance(findings, list):
        raise ValueError("Project Deep QA findings must be a list.")
    allowed = set((story.get("sceneOrder") or []))
    normalized = []
    for item in findings:
        if not isinstance(item, dict):
            continue
        scene_id = str(item.get("sceneId") or "").strip()
        if scene_id not in allowed:
            continue
        row = {
            "id": str(item.get("id") or _new_id("finding")),
            "sceneId": scene_id,
            "location": str(item.get("location") or "").strip(),
            "problem": str(item.get("problem") or "").strip(),
            "whyItMatters": str(item.get("whyItMatters") or "").strip(),
            "suggestedFix": str(item.get("suggestedFix") or "").strip(),
        }
        proposed = item.get("proposedPrompt")
        if isinstance(proposed, str) and proposed.strip():
            row["proposedPrompt"] = proposed
        if all(row[key] for key in ("location", "problem", "whyItMatters", "suggestedFix")):
            normalized.append(row)
    record = {
        "version": PROJECT_DEEP_QA_VERSION,
        "storyId": story["id"],
        "sourceSignature": current_signature,
        "sourceUpdatedAt": str(story.get("updatedAt") or ""),
        "model": str(model_id or ""),
        "jobId": str(job_id or ""),
        "findings": normalized,
        "createdAt": _utc_now(),
    }
    _write_json_atomic(_story_dir(story_id) / "deep-qa.json", record)
    return record


def load_project_deep_qa(story_id):
    story = load_story(story_id)
    path = _story_dir(story_id) / "deep-qa.json"
    if not path.is_file():
        return {"available": False, "current": False, "findings": []}
    record = _read_json(path)
    current = (
        int(record.get("version") or 0) == PROJECT_DEEP_QA_VERSION
        and str(record.get("storyId") or "") == str(story["id"])
        and record.get("sourceSignature") == project_deep_qa_signature(story)
    )
    return {
        "available": True,
        "current": current,
        "findings": record.get("findings", []) if current else [],
        "record": record if current else None,
        "staleAt": record.get("createdAt") if not current else None,
    }



@_serialized_mutation
def apply_lora_plan(story_id, expected_updated_at, story_wide, scenes):
    """Atomically apply an explicitly approved LoRA plan, preserving other assignments."""
    from .lora_library import catalogue
    current = load_story(story_id)
    if str(current.get("updatedAt") or "") != str(expected_updated_at or ""):
        raise RuntimeError("Story changed during LoRA review; request fresh suggestions.")
    if not current.get("directorLoraPlanning"):
        raise ValueError("Director LoRA planning is disabled for this Story.")
    if not isinstance(story_wide, list) or not isinstance(scenes, list):
        raise ValueError("Invalid reviewed LoRA assignments.")
    eligible = {item["name"]: item["enrichment"] for item in catalogue()
                if item["stage"] == "h3" and item["enriched"]}
    from .lora_library import resolve_for_inference
    approved_names = [entry.get("name") for entry in story_wide]
    for group in scenes:
        if isinstance(group, dict):
            approved_names.extend(entry.get("name") for entry in group.get("assign") or [])
    resolved_names = resolve_for_inference("h3", approved_names) if approved_names else {}

    def verified(entries):
        result = _normalize_loras(entries)
        for raw, item in zip(entries, result):
            if item["name"] not in eligible:
                raise ValueError("LoRA no longer available with enriched metadata: " + item["name"])
            choices = (raw or {}).get("phrases", [])
            if not isinstance(choices, list) or any(not isinstance(word, str) for word in choices):
                raise ValueError("Approved LoRA phrases must be an array of strings.")
            enriched = eligible[item["name"]]
            allowed = set(enriched.get("trainedWords") or [])
            for values in (enriched.get("promptOptions") or {}).values():
                allowed.update(values)
            if any(word not in allowed for word in choices):
                raise ValueError("Approved LoRA phrase is not in its enriched metadata.")
        for item in result:
            item["name"] = resolved_names[item["name"]]
        return result

    updated = copy.deepcopy(current)
    existing_story = _normalize_loras(updated.get("loras"), allow_enabled=True)
    existing_map = {item["name"].casefold(): item for item in existing_story}
    story_phrases = _normalize_lora_phrase_choices(updated.get("directorLoraPhrases"))
    for raw, entry in zip(story_wide, verified(story_wide)):
        story_phrases[entry["name"]] = list(raw.get("phrases") or [])
        key = entry["name"].casefold()
        if key in existing_map:
            existing_map[key].update({"strength": entry["strength"], "enabled": True})
        else:
            existing_story.append(entry)
            existing_map[key] = entry
    updated["loras"] = existing_story
    updated["directorLoraPhrases"] = story_phrases
    seen_scenes = set()
    for group in scenes:
        if not isinstance(group, dict):
            raise ValueError("Scene assignment must be an object.")
        scene_id = str(group.get("sceneId") or "")
        if scene_id in seen_scenes or scene_id not in updated.get("sceneOrder", []):
            raise ValueError("Unknown or duplicate Scene in LoRA plan.")
        seen_scenes.add(scene_id)
        scene = updated["scenes"][scene_id]
        existing = _normalize_loras(scene.get("loras"))
        by_name = {item["name"].casefold(): item for item in existing}
        overrides = _normalize_story_lora_overrides(scene.get("storyLoraOverrides"))
        overrides_by_name = {item["name"].casefold(): item for item in overrides}
        scene_phrases = _normalize_lora_phrase_choices(scene.get("directorLoraPhrases"))
        raw_assignments = group.get("assign") or []
        for raw, entry in zip(raw_assignments, verified(raw_assignments)):
            scene_phrases[entry["name"]] = list(raw.get("phrases") or [])
            key = entry["name"].casefold()
            if key in existing_map:
                if key in overrides_by_name:
                    overrides_by_name[key].update({"enabled": True, "strength": entry["strength"]})
                else:
                    overrides.append({"name": entry["name"], "strength": entry["strength"], "enabled": True})
            elif key in by_name:
                by_name[key]["strength"] = entry["strength"]
            else:
                existing.append(entry)
                by_name[key] = entry
        scene["loras"] = existing
        scene["directorLoraPhrases"] = scene_phrases
        scene["storyLoraOverrides"] = overrides
        resolve_scene_loras(updated, scene)
    updated["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), updated)
    return updated


@_serialized_mutation
def apply_reviewed_story_guidelines(story_id, expected, changes):
    """Apply only explicitly approved Story guideline fields, checking stale edits."""
    if not isinstance(expected, dict) or not isinstance(changes, dict) or not changes:
        raise ValueError("Reviewed Story guidelines require expected values and selected changes.")
    if set(changes) - set(STORY_GUIDELINE_KEYS):
        raise ValueError("Reviewed Story guidelines contain an unknown field.")
    if any(key not in expected or not isinstance(expected[key], str)
           or not isinstance(value, str) for key, value in changes.items()):
        raise ValueError("Reviewed Story guideline values must be strings with expected originals.")

    story = load_story(story_id)
    current = story.get("guidelines") or {}
    for key in changes:
        if str(current.get(key) or "") != expected[key]:
            raise RuntimeError("Story guideline changed since review: " + key + ". Prepare a fresh proposal.")

    story["guidelines"] = _normalize_story_guidelines({**current, **changes})
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story



STUDIO_BRIEF_FIELDS = {"title", "concept", "style", "invariants", "invariantOps"}


def _studio_invariant_key(item):
    return (str(item.get("kind") or "").strip().lower(),
            str(item.get("title") or "").strip().casefold())


def _studio_invariant_links_preserved(story, proposed_invariants):
    existing = {
        _studio_invariant_key(entry)
        for entry in story.get("invariants", [])
        if entry.get("kind") in {"character", "location"} and entry.get("title")
    }
    proposed = {
        _studio_invariant_key(entry)
        for entry in proposed_invariants
        if entry.get("kind") in {"character", "location"} and entry.get("title")
    }
    removed = existing - proposed
    if not removed:
        return
    for scene_id, scene in (story.get("scenes") or {}).items():
        for ref in scene.get("invariantRefs") or []:
            if _studio_invariant_key(ref) in removed:
                raise RuntimeError(
                    "Invariant " + str(ref.get("title")) + " is referenced by Scene " + scene_id
                    + ". Keep its identity or review a coordinated rename."
                )


def _studio_valid_invariant(item):
    if (not isinstance(item, dict) or set(item) != {"kind", "title", "text"}
            or not all(isinstance(item[key], str) for key in ("kind", "title", "text"))):
        raise ValueError("Each reviewed Invariant needs type, name and description.")
    normalized = _normalize_story_invariants([item])
    if len(normalized) != 1 or not normalized[0]["title"]:
        raise ValueError("Reviewed Invariants need a name and description.")
    return normalized[0]


def _apply_studio_invariant_ops(story, operations):
    """Apply only reviewed entities; never accept a model's whole-list omission as deletion."""
    if not isinstance(operations, list) or not operations:
        raise ValueError("Provide at least one individual Invariant change.")
    result = copy.deepcopy(story.get("invariants") or [])
    renames = {}
    for action in operations:
        if not isinstance(action, dict) or action.get("op") not in {"add", "update", "remove"}:
            raise ValueError("Unsupported reviewed Invariant change.")
        verb = action["op"]
        required = {"op", "after"} if verb == "add" else (
            {"op", "before", "after"} if verb == "update" else {"op", "before"})
        if set(action) != required:
            raise ValueError("Invariant changes need exact reviewed values.")
        before = _studio_valid_invariant(action["before"]) if verb != "add" else None
        after = _studio_valid_invariant(action["after"]) if verb != "remove" else None
        if before is not None:
            key = _studio_invariant_key(before)
            matches = [i for i, item in enumerate(result) if _studio_invariant_key(item) == key]
            if len(matches) != 1:
                raise RuntimeError("Invariant " + before["title"] + " is missing or ambiguous. Review current Project.")
            index = matches[0]
            if result[index] != before:
                raise RuntimeError("Invariant " + before["title"] + " changed since review. Prepare again.")
        if verb == "add":
            if any(_studio_invariant_key(item) == _studio_invariant_key(after) for item in result):
                raise RuntimeError("Invariant " + after["title"] + " already exists.")
            result.append(after)
        elif verb == "remove":
            result.pop(index)
        else:
            if _studio_invariant_key(before) != _studio_invariant_key(after) and any(
                i != index and _studio_invariant_key(item) == _studio_invariant_key(after)
                for i, item in enumerate(result)
            ):
                raise RuntimeError("Invariant " + after["title"] + " already exists.")
            result[index] = after
            if _studio_invariant_key(before) != _studio_invariant_key(after) or before["title"] != after["title"]:
                renames[_studio_invariant_key(before)] = after

    # A coordinated rename must update every active Scene reference in the same write.
    reference_changes = {}
    updated = copy.deepcopy(story)
    for scene_id, scene in updated.get("scenes", {}).items():
        old_refs = scene.get("invariantRefs") or []
        new_refs = copy.deepcopy(old_refs)
        for ref in new_refs:
            replacement = renames.get(_studio_invariant_key(ref))
            if replacement is not None:
                if replacement["kind"] not in {"character", "location"}:
                    raise ValueError("Referenced characters and locations must retain a referenceable type.")
                ref["kind"] = replacement["kind"]
                ref["title"] = replacement["title"]
        if new_refs != old_refs:
            checked = _normalize_scene_invariant_refs(new_refs)
            if len(checked) != len(new_refs):
                raise ValueError("Renaming would duplicate an existing Scene reference.")
            scene["invariantRefs"] = checked
            reference_changes[scene_id] = {"before": copy.deepcopy(old_refs),
                                           "after": copy.deepcopy(checked)}
    _studio_invariant_links_preserved(updated, result)
    return result, reference_changes


@_serialized_mutation
def apply_studio_brief(story_id, expected, changes):
    """Commit reviewed Project fields and individual Invariant changes atomically."""
    if not isinstance(expected, dict) or not isinstance(changes, dict) or not changes:
        raise ValueError("Select at least one approved Project field.")
    if set(changes) - STUDIO_BRIEF_FIELDS or set(expected) - STUDIO_BRIEF_FIELDS:
        raise ValueError("Studio Project update contains unsupported fields.")
    if set(changes) - set(expected) - {"invariantOps"}:
        raise ValueError("Every selected Project field needs its saved original.")
    if "invariantOps" in changes and "invariants" in changes:
        raise ValueError("Choose individual Invariant changes or a whole-list change, not both.")

    story = load_story(story_id)
    updated = copy.deepcopy(story)
    approved = {}
    references = {}
    for field, value in changes.items():
        if field == "invariantOps":
            after, references = _apply_studio_invariant_ops(updated, value)
            before = story.get("invariants") or []
            if after != before:
                approved["invariants"] = {"before": copy.deepcopy(before), "after": copy.deepcopy(after)}
                updated["invariants"] = after
                for scene_id, ref_change in references.items():
                    updated["scenes"][scene_id]["invariantRefs"] = ref_change["after"]
            continue
        before = story.get(field)
        if before != expected[field]:
            raise RuntimeError("Project " + field + " changed since review. Prepare again.")
        if field in {"title", "concept", "style"}:
            if not isinstance(value, str):
                raise ValueError("Project " + field + " must be text.")
            after = value.strip() if field == "title" else value
        else:
            if not isinstance(value, list):
                raise ValueError("Project Invariants must be a list.")
            if any(not isinstance(x, dict) or not isinstance(x.get("text"), str)
                   or not x["text"].strip() for x in value):
                raise ValueError("Every retained Invariant needs a description.")
            after = _normalize_story_invariants(value)
            if len(after) != len(value):
                raise ValueError("Every Invariant must be valid and non-empty.")
            _studio_invariant_links_preserved(story, after)
        if after != before:
            approved[field] = {"before": copy.deepcopy(before), "after": copy.deepcopy(after)}
            updated[field] = after
    if not approved:
        raise ValueError("No actual Project changes were selected.")

    revisions = list(story.get("studioRevisions") or [])
    revision_id = _new_id("brief")
    revision = {"id": revision_id, "at": _utc_now(), "fields": approved}
    if references:
        revision["sceneInvariantRefs"] = references
    revisions.append(revision)
    updated["studioRevisions"] = revisions[-10:]
    updated["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), updated)
    return updated, revision_id


@_serialized_mutation
def undo_studio_brief(story_id, revision_id):
    """Undo latest reviewed Project change, preserving subsequent unrelated edits."""
    story = load_story(story_id)
    revisions = list(story.get("studioRevisions") or [])
    if not revisions or revisions[-1].get("id") != revision_id:
        raise RuntimeError("Only the latest Studio Project change can be undone.")
    entry = revisions[-1]
    fields = entry.get("fields") or {}
    if not fields or set(fields) - (STUDIO_BRIEF_FIELDS - {"invariantOps"}):
        raise RuntimeError("Studio revision metadata is invalid.")
    for field, record in fields.items():
        if story.get(field) != record["after"]:
            raise RuntimeError("Project " + field + " changed since Apply; Undo was not performed.")
    reference_changes = entry.get("sceneInvariantRefs") or {}
    restored = copy.deepcopy(story)
    for scene_id, refs in reference_changes.items():
        scene = restored.get("scenes", {}).get(scene_id)
        if not scene or (scene.get("invariantRefs") or []) != refs["after"]:
            raise RuntimeError("Scene reference changed since Apply; Undo was not performed.")
        scene["invariantRefs"] = copy.deepcopy(refs["before"])
    if "invariants" in fields:
        _studio_invariant_links_preserved(restored, fields["invariants"]["before"])
    for field, record in fields.items():
        restored[field] = copy.deepcopy(record["before"])
    restored["studioRevisions"] = revisions[:-1]
    restored["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), restored)
    return restored


@_serialized_mutation
def update_story(story_id, payload):
    current = load_story(story_id)
    story = _normalize_story(payload or {}, existing=current, story_id=story_id)
    _write_json_atomic(_story_path(story_id), story)
    return story


@_serialized_mutation
def add_scene(story_id, payload=None):
    story = load_story(story_id)
    scene_id = _new_id("scene")
    scene = _normalize_scene(scene_id, payload or {})
    story["scenes"][scene_id] = scene
    story["sceneOrder"].append(scene_id)
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    (_story_dir(story_id) / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return story, scene


@_serialized_mutation
def add_tentative_scene_at(story_id, expected_updated_at, scene_draft, placement, relative_scene_id=""):
    """Atomically create one reviewed Scene with an optional authored prompt.

    Placement and content come from a human-reviewed proposal, not a new
    generation. The reviewed prompt is the Scene's creative content.
    """
    story = load_story(story_id)
    if str(story.get("updatedAt") or "") != str(expected_updated_at or ""):
        raise RuntimeError("Studio project changed during Scene review. Refresh the proposal before applying.")
    if (not isinstance(scene_draft, dict) or
            not {"title", "prompt"}.issubset(scene_draft) or
            not set(scene_draft).issubset({"title", "prompt"})):
        raise ValueError("Reviewed Scene needs title and a complete prompt.")
    title, prompt = scene_draft["title"], scene_draft["prompt"]
    if (not isinstance(title, str) or not isinstance(prompt, str) or
            not prompt.strip() or len(title) > 240 or len(prompt) > 60000):
        raise ValueError("Reviewed Scene needs a complete text prompt.")
    if placement not in {"start", "end", "before", "after"}:
        raise ValueError("Choose start, end, before or after for the new Scene.")
    order = list(story.get("sceneOrder") or [])
    relative_scene_id = str(relative_scene_id or "").strip()
    if placement in {"before", "after"}:
        if relative_scene_id not in order:
            raise ValueError("The relative Scene no longer exists; review placement again.")
        index = order.index(relative_scene_id) + (1 if placement == "after" else 0)
    else:
        index = 0 if placement == "start" else len(order)
    scene_id = _new_id("scene")
    scene = _normalize_scene(scene_id, scene_draft)
    story["scenes"][scene_id] = scene
    order.insert(index, scene_id)
    story["sceneOrder"] = order
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    (_story_dir(story_id) / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return story, scene



@_serialized_mutation
def add_tentative_scenes_at(story_id, expected_scene_order, drafts, placement, relative_scene_id=""):
    """Insert the returned Scene records with one Story commit.

    Check only the structural field being modified, so unrelated Concept or
    Scene edits do not invalidate a reviewed placement.
    """
    story = load_story(story_id)
    order = list(story.get("sceneOrder") or [])
    if not isinstance(expected_scene_order, list) or order != expected_scene_order:
        raise RuntimeError("Scene order changed during review. Prepare a fresh placement.")
    if not isinstance(drafts, list) or not drafts:
        raise ValueError("At least one Scene is required to save.")
    if placement not in {"start", "end", "before", "after"}:
        raise ValueError("Select start, end, before or after.")
    relative_scene_id = str(relative_scene_id or "").strip()
    if placement in {"before", "after"}:
        if relative_scene_id not in order:
            raise ValueError("Selected neighboring Scene no longer exists.")
        index = order.index(relative_scene_id) + (1 if placement == "after" else 0)
    else:
        index = 0 if placement == "start" else len(order)

    new_scenes = []
    for item in drafts:
        if not isinstance(item, dict):
            raise ValueError("Scene material must be an object.")
        title, prompt = item.get("title", ""), item.get("prompt")
        if not isinstance(title, str) or not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("A Scene needs a usable prompt to save.")
        # Legacy manual Scene review may omit duration and uses its established
        # storage default. Studio Director Write supplies only authored durations.
        # Preserve all received Scene fields supported by storage. Unknown model
        # properties are reported by the caller rather than rejecting the prompt.
        new_scenes.append(_normalize_scene(_new_id("scene"), item))

    updated = copy.deepcopy(story)
    for offset, scene in enumerate(new_scenes):
        updated["scenes"][scene["id"]] = scene
        updated["sceneOrder"].insert(index + offset, scene["id"])
    updated["updatedAt"] = _utc_now()
    created_directories = []
    try:
        # Prepare required empty Take directories first, then publish Story JSON.
        for scene in new_scenes:
            folder = _story_dir(story_id) / "takes" / scene["id"]
            folder.mkdir(parents=True, exist_ok=False)
            created_directories.append(folder)
        _write_json_atomic(_story_path(story_id), updated)
    except Exception:
        for folder in reversed(created_directories):
            folder.rmdir()
        raise
    return updated, new_scenes


@_serialized_mutation
def apply_concept_expansion(story_id, expanded_concept):
    story = load_story(story_id)
    expanded = str(expanded_concept or "").strip()
    if not expanded:
        raise ValueError("Expanded Story concept is empty.")
    if not isinstance(story.get("previousConcept"), str):
        story["previousConcept"] = str(story.get("concept") or "")
    story["concept"] = expanded
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story


@_serialized_mutation
def apply_defined_invariants(story_id, payload):
    story = load_story(story_id)
    raw_items = payload.get("invariants") if isinstance(payload, dict) else None
    if not isinstance(raw_items, list):
        return story, 0

    existing = _normalize_story_invariants(story.get("invariants") or [])
    existing_subjects = {
        (str(item.get("kind") or "").strip().lower(), str(item.get("title") or "").strip().casefold())
        for item in existing
        if str(item.get("title") or "").strip()
    }
    added = 0
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip().lower()
        title = str(item.get("title") or "").strip()
        text = str(item.get("text") or "").strip()
        if kind not in {"character", "location"} or not title or not text:
            continue
        key = (kind, title.casefold())
        if key in existing_subjects:
            continue
        existing.append({"kind": kind, "title": title, "text": text})
        existing_subjects.add(key)
        added += 1

    if added:
        story["invariants"] = existing
        story["updatedAt"] = _utc_now()
        _write_json_atomic(_story_path(story_id), story)
    return story, added


@_serialized_mutation
def restore_previous_concept(story_id):
    story = load_story(story_id)
    previous = story.get("previousConcept")
    if not isinstance(previous, str):
        raise FileNotFoundError("No previous Story concept is available.")
    story["concept"] = previous
    story["previousConcept"] = None
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story


def _normalize_developed_shared_context(value):
    if not isinstance(value, dict):
        raise ValueError("Developed Story sharedContext must be an object.")
    normalized = {}
    seen_ids = set()
    for category in ("subjects", "wardrobes", "locations", "persistentFacts"):
        items = value.get(category, [])
        if not isinstance(items, list):
            raise ValueError("Developed Story sharedContext " + category + " must be an array.")
        normalized_items = []
        for index, item in enumerate(items, start=1):
            if not isinstance(item, dict) or not {"id", "label", "description"}.issubset(item):
                raise ValueError(
                    "Developed Story sharedContext "
                    + category
                    + " item "
                    + str(index)
                    + " is missing required fields."
                )
            context_id = str(item.get("id") or "").strip()
            label = str(item.get("label") or "").strip()
            description = str(item.get("description") or "").strip()
            if not context_id or not label or not description:
                raise ValueError("Developed Story sharedContext definitions must have non-empty id, label, and description.")
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", context_id):
                raise ValueError("Developed Story sharedContext id is invalid: " + context_id)
            key = context_id.casefold()
            if key in seen_ids:
                raise ValueError("Developed Story sharedContext ids must be unique.")
            seen_ids.add(key)
            normalized_items.append({
                "id": context_id,
                "label": label,
                "description": description,
            })
        normalized[category] = normalized_items
    return normalized


def _validate_developed_plan(plan, target_scene_count=None, story_invariants=None):
    if not isinstance(plan, dict):
        raise ValueError("Developed Story plan must be an object.")

    scenes = plan.get("scenes")
    if not isinstance(scenes, list):
        raise ValueError("Developed Story plan Scenes must be an array.")
    if not scenes:
        raise ValueError("Storyboard Director returned no Scenes.")

    normalized = []
    for index, item in enumerate(scenes, start=1):
        if not isinstance(item, dict):
            raise ValueError("Developed Story Scene " + str(index) + " must be an object.")

        title = item.get("title")
        prompt = item.get("prompt")
        if not isinstance(title, str) or not title.strip():
            raise ValueError("Developed Story Scene " + str(index) + " has invalid title.")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("Developed Story Scene " + str(index) + " has invalid prompt.")

        duration_value = item.get("suggestedDurationSeconds")
        if isinstance(duration_value, bool) or not isinstance(duration_value, (int, float)):
            raise ValueError("Developed Story Scene " + str(index) + " duration must be numeric.")
        duration = float(duration_value)
        if duration < 6 or duration > 15:
            raise ValueError("Developed Story Scene " + str(index) + " duration must be between 6 and 15 seconds.")

        normalized.append({
            "title": title.strip(),
            "prompt": prompt.strip(),
            "durationSeconds": duration,
        })

    return {"scenes": normalized}


@_serialized_mutation
def apply_developed_plan(story_id, plan, model_id=""):
    story = load_story(story_id)
    normalized_plan = _validate_developed_plan(
        plan,
        story.get("targetSceneCount", DEFAULT_TARGET_SCENE_COUNT),
        story.get("invariants"),
    )
    planned_scenes = normalized_plan["scenes"]
    now = _utc_now()

    removed = story.get("removedScenes") if isinstance(story.get("removedScenes"), dict) else {}
    active_order = list(story.get("sceneOrder") or [])
    active_scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    for index, scene_id in enumerate(active_order):
        scene = active_scenes.get(scene_id)
        if not isinstance(scene, dict):
            continue
        archived = copy.deepcopy(scene)
        archived["removedAt"] = now
        archived["removedReason"] = "replaced_by_develop_story"
        archived["removedOrderIndex"] = index
        archived["removedBeforeId"] = active_order[index - 1] if index > 0 else None
        archived["removedAfterId"] = active_order[index + 1] if index + 1 < len(active_order) else None
        removed[scene_id] = archived

    new_scenes = {}
    new_order = []
    for item in planned_scenes:
        scene_id = _new_id("scene")
        scene = _normalize_scene(scene_id, {
            **item,
            "promptDirectorModel": str(model_id or "").strip(),
            "planDirectorModel": str(model_id or "").strip(),
        })
        new_scenes[scene_id] = scene
        new_order.append(scene_id)

    story["scenes"] = new_scenes
    story["sceneOrder"] = new_order
    story["removedScenes"] = removed
    story["development"] = {
        "createdAt": now,
        "model": str(model_id or "").strip(),
        "plan": copy.deepcopy(plan),
    }
    story["previousSceneRepair"] = None
    story["updatedAt"] = now
    _write_json_atomic(_story_path(story_id), story)

    for scene_id in new_order:
        (_story_dir(story_id) / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return story


@_serialized_mutation
def insert_director_scene_after(story_id, after_scene_id, payload, model_id=""):
    story = load_story(story_id)
    order = list(story.get("sceneOrder") or [])
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    after_scene_id = str(after_scene_id or "").strip()
    if after_scene_id not in order or after_scene_id not in scenes:
        raise FileNotFoundError("Scene does not exist.")
    if not isinstance(payload, dict):
        raise ValueError("Inserted Scene must be an object.")

    normalized_plan = _validate_developed_plan(
        {"scenes": [payload]},
        story.get("targetSceneCount", DEFAULT_TARGET_SCENE_COUNT),
        story.get("invariants"),
    )
    item = normalized_plan["scenes"][0]
    scene_id = _new_id("scene")
    scene = _normalize_scene(scene_id, {
        **item,
        "promptDirectorModel": str(model_id or "").strip(),
        "planDirectorModel": str(model_id or "").strip(),
    })
    scenes[scene_id] = scene
    order.insert(order.index(after_scene_id) + 1, scene_id)
    story["scenes"] = scenes
    story["sceneOrder"] = order
    story["previousSceneRepair"] = None
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    (_story_dir(story_id) / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return story, scene


@_serialized_mutation
def extend_director_story(story_id, plan, model_id=""):
    story = load_story(story_id)
    if not story.get("sceneOrder"):
        raise ValueError("Extend Story requires an existing Scene.")
    planned_scenes = _validate_developed_plan(plan, story.get("targetSceneCount"), story.get("invariants"))["scenes"]
    added_ids = []
    for item in planned_scenes:
        scene_id = _new_id("scene")
        story["scenes"][scene_id] = _normalize_scene(scene_id, {
            **item,
            "promptDirectorModel": str(model_id or "").strip(),
            "planDirectorModel": str(model_id or "").strip(),
        })
        story["sceneOrder"].append(scene_id)
        added_ids.append(scene_id)
    story["previousSceneRepair"] = None
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    for scene_id in added_ids:
        (_story_dir(story_id) / "takes" / scene_id).mkdir(parents=True, exist_ok=True)
    return story, added_ids


STUDIO_SCENE_FIELDS = {"title", "prompt"}
STUDIO_SCENE_SINGLE_FIELDS = STUDIO_SCENE_FIELDS | {"durationSeconds"}


@_serialized_mutation
def apply_studio_scene_fields(story_id, scene_id, expected, changes):
    """Commit a reviewed, field-scoped Scene revision without touching Takes or settings."""
    if not isinstance(expected, dict) or not isinstance(changes, dict) or not changes:
        raise ValueError("Select at least one Scene field to apply.")
    if set(changes) - STUDIO_SCENE_SINGLE_FIELDS or set(expected) != set(changes):
        raise ValueError("Reviewed Scene fields must match exact supported originals.")
    for key, value in changes.items():
        if key == "durationSeconds":
            if (type(value) not in (int, float) or type(expected[key]) not in (int, float)
                    or not 0 < value < float("inf")):
                raise ValueError("Scene duration must be a positive finite number.")
        elif (not isinstance(value, str) or not isinstance(expected[key], str)):
            raise ValueError("Reviewed Scene field values must be text with saved originals.")

    story = load_story(story_id)
    current = (story.get("scenes") or {}).get(scene_id)
    if not isinstance(current, dict) or scene_id not in (story.get("sceneOrder") or []):
        raise FileNotFoundError("Selected Scene no longer exists.")
    for key in changes:
        original = current.get(key) if key == "durationSeconds" else str(current.get(key) or "")
        if original != expected[key]:
            raise RuntimeError("Scene " + key + " changed since review. Read the current value and review again.")
    clean = {key: value if key == "durationSeconds" else value.strip()
             for key, value in changes.items()}
    revised = _normalize_scene(scene_id, clean, existing=current)
    story["scenes"][scene_id] = revised
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, revised


@_serialized_mutation
def apply_studio_scene_invariant_links(story_id, kind, title, changes):
    """Review precisely one existing character/location relationship across Scenes.

    Linked identities are the only intended mutation; no creative prose,
    Scene order, technical controls, Prompt or Takes are changed.
    """
    if kind not in {"character", "location"} or not isinstance(title, str) or not title.strip():
        raise ValueError("Choose a saved Character or Location Invariant.")
    if not isinstance(changes, list) or not 1 <= len(changes) <= 128:
        raise ValueError("Choose one to 128 changed Scene associations.")
    story = load_story(story_id)
    candidates = [entry for entry in story.get("invariants") or []
                  if _studio_invariant_key(entry) == (kind, title.strip().casefold())]
    if len(candidates) != 1:
        raise RuntimeError("The selected Invariant changed or is not uniquely defined.")
    target = {"kind": kind, "title": candidates[0]["title"]}
    key = _studio_invariant_key(target)
    updated = copy.deepcopy(story)
    seen = set()
    saved = {}
    for entry in changes:
        if (not isinstance(entry, dict) or set(entry) != {"sceneId", "expectedRefs", "linked"}
                or not isinstance(entry["sceneId"], str) or not entry["sceneId"]
                or not isinstance(entry["linked"], bool)
                or not isinstance(entry["expectedRefs"], list)):
            raise ValueError("Scene link review needs exact originals and a desired linked state.")
        scene_id = entry["sceneId"]
        if scene_id in seen:
            raise ValueError("Each Scene may be changed only once.")
        seen.add(scene_id)
        scene = (updated.get("scenes") or {}).get(scene_id)
        if not isinstance(scene, dict) or scene_id not in (updated.get("sceneOrder") or []):
            raise FileNotFoundError("Selected Scene no longer exists: " + scene_id)
        before = scene.get("invariantRefs") or []
        if before != entry["expectedRefs"]:
            raise RuntimeError("Scene Invariant links changed since review: " + scene_id)
        is_linked = any(_studio_invariant_key(ref) == key for ref in before)
        if is_linked == entry["linked"]:
            raise ValueError("The selected Scene link did not change.")
        after = [copy.deepcopy(ref) for ref in before if _studio_invariant_key(ref) != key]
        if entry["linked"]:
            after.append(copy.deepcopy(target))
        checked = _normalize_scene_invariant_refs(after)
        if len(checked) != len(after):
            raise ValueError("Scene links would contain a duplicate Invariant.")
        scene["invariantRefs"] = checked
        scene["updatedAt"] = _utc_now()
        saved[scene_id] = {"before": copy.deepcopy(before), "after": copy.deepcopy(checked)}
    updated["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), updated)
    return updated, saved


@_serialized_mutation
def apply_studio_scene_fields_batch(story_id, revisions):
    """Commit one reviewed, field-scoped creative revision across existing Scenes."""
    if not isinstance(revisions, list) or not 1 <= len(revisions) <= 32:
        raise ValueError("Review between one and 32 Scene revisions.")
    story = load_story(story_id)
    updated = copy.deepcopy(story)
    seen = set()
    changed = {}
    for revision in revisions:
        if not isinstance(revision, dict) or set(revision) != {"sceneId", "expected", "changes"}:
            raise ValueError("Each Scene revision needs exact target, saved originals and selected changes.")
        scene_id = revision["sceneId"]
        if not isinstance(scene_id, str) or not scene_id or scene_id in seen:
            raise ValueError("Each Scene may be revised only once per review.")
        seen.add(scene_id)
        current = (updated.get("scenes") or {}).get(scene_id)
        if not isinstance(current, dict) or scene_id not in (updated.get("sceneOrder") or []):
            raise FileNotFoundError("Selected Scene no longer exists: " + scene_id)
        expected, changes = revision["expected"], revision["changes"]
        if (not isinstance(expected, dict) or not isinstance(changes, dict) or not changes
                or set(expected) != set(changes) or set(changes) - STUDIO_SCENE_FIELDS):
            raise ValueError("Scene revisions require supported, selected fields and their originals.")
        if any(not isinstance(value, str) or len(value) > 60000 or
               not isinstance(expected[field], str) for field, value in changes.items()):
            raise ValueError("Reviewed Scene text must be bounded strings.")
        for field, value in changes.items():
            if str(current.get(field) or "") != expected[field]:
                raise RuntimeError("Scene " + scene_id + " " + field + " changed since review.")
            if field == "title" and len(value.strip()) > 240:
                raise ValueError("Scene title is too long.")
        clean = {key: value.strip() for key, value in changes.items()}
        if all(str(current.get(key) or "") == value for key, value in clean.items()):
            continue
        updated["scenes"][scene_id] = _normalize_scene(scene_id, clean, existing=current)
        changed[scene_id] = copy.deepcopy(clean)
    if not changed:
        raise ValueError("There are no actual Scene changes to apply.")
    updated["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), updated)
    return updated, changed


@_serialized_mutation
def update_scene(story_id, scene_id, payload):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    current = scenes.get(scene_id)
    if not isinstance(current, dict):
        raise FileNotFoundError("Scene does not exist.")
    scene = _normalize_scene(scene_id, payload or {}, existing=current)
    scenes[scene_id] = scene
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, scene


def workshop_scene_context(story_id, scene_id):
    """Read-only snapshot, paired with its exact saved prompt for conflict checks."""
    story = load_story(story_id)
    scene = (story.get("scenes") or {}).get(scene_id)
    if not isinstance(scene, dict) or scene_id not in (story.get("sceneOrder") or []):
        raise FileNotFoundError("Workshop Scene does not exist.")
    prompt = str(scene.get("prompt") or "")
    try:
        start, end = timed_shot_bounds(prompt)
        shots = prompt[start:end]
        shot_error = ""
    except ValueError as exc:
        shots = ""
        shot_error = str(exc)
    return {
        "storyId": story_id,
        "sceneId": scene_id,
        "storyTitle": str(story.get("title") or ""),
        "concept": str(story.get("concept") or ""),
        "guidelines": story.get("guidelines") or {},
        "sceneTitle": str(scene.get("title") or ""),
        "durationSeconds": scene.get("durationSeconds"),
        "shots": shots,
        "shotError": shot_error,
        "extraSections": workshop_context_sections(prompt),
        "expectedPrompt": prompt,
    }


@_serialized_mutation
def apply_workshop_shots(story_id, scene_id, expected_prompt, replacement):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    current = scenes.get(scene_id)
    if not isinstance(current, dict) or scene_id not in (story.get("sceneOrder") or []):
        raise FileNotFoundError("Workshop Scene does not exist.")
    if not isinstance(expected_prompt, str):
        raise ValueError("Workshop revision requires the original Scene prompt.")
    original = str(current.get("prompt") or "")
    if original != expected_prompt:
        raise RuntimeError("Scene prompt changed since Workshop began. Review the updated Scene and prepare again.")
    revised = proposed_shot_prompt(original, replacement)
    scene = _normalize_scene(scene_id, {
        "prompt": revised,
        "previousPrompt": original,
        "previousRevision": None,
        "promptDirectorModel": "",
        "promptDirectorJobId": "",
        "refineComplete": False,
    }, existing=current)
    scenes[scene_id] = scene
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, scene


@_serialized_mutation
def apply_prompt_assist(story_id, scene_id, expected_prompt, target_text, replacement_text):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    current = scenes.get(scene_id)
    if not isinstance(current, dict) or scene_id not in (story.get("sceneOrder") or []):
        raise FileNotFoundError("Prompt Assist target Scene does not exist.")
    if not isinstance(expected_prompt, str) or str(current.get("prompt") or "") != expected_prompt:
        raise RuntimeError("Scene prompt changed since Prompt Assist opened. Refresh the suggestion before applying.")
    target = str(target_text or "")
    replacement = str(replacement_text or "")
    if not target or not replacement or target == replacement:
        raise ValueError("Prompt Assist requires a non-empty, changed text replacement.")
    if expected_prompt.count(target) != 1:
        raise RuntimeError("The suggested text no longer appears exactly once in the Scene prompt. Refresh Prompt Assist before applying.")
    revised = expected_prompt.replace(target, replacement, 1)
    patch = {
        "prompt": revised,
        "previousPrompt": expected_prompt,
        "previousRevision": {
            "prompt": expected_prompt,
            "durationSeconds": current.get("durationSeconds"),
        },
        "promptDirectorModel": "",
        "promptDirectorJobId": "",
        "refineComplete": False,
    }
    scene = _normalize_scene(scene_id, patch, existing=current)
    scenes[scene_id] = scene
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, scene


@_serialized_mutation
def apply_director_prompt(
    story_id,
    scene_id,
    prompt,
    model_id="",
    job_id="",
    operation="",
    duration_override=None,
    expected_prompt=None,
):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    current = scenes.get(scene_id)
    if not isinstance(current, dict):
        raise FileNotFoundError("Director target Scene does not exist.")
    if expected_prompt is not None and str(current.get("prompt") or "") != expected_prompt:
        raise RuntimeError("Scene prompt changed since Check Coherence. Rerun before applying.")
    generated = str(prompt or "")
    if not generated.strip():
        raise ValueError("Storyboard Director returned an empty Scene prompt.")

    operation = str(operation or "").strip()
    scene_patch = {
        "prompt": generated,
        "previousPrompt": str(current.get("prompt") or ""),
        "previousRevision": (
            {
                "prompt": str(current.get("prompt") or ""),
                "durationSeconds": current.get("durationSeconds"),
            }
            if operation == "refine_prompt"
            else None
        ),
        "promptDirectorModel": str(model_id or "").strip(),
        "promptDirectorJobId": str(job_id or "").strip(),
        "refineComplete": operation == "refine_prompt",
    }
    if duration_override is not None:
        if operation != "refine_prompt":
            raise ValueError("Only Scene refinement may return a duration override.")
        if isinstance(duration_override, bool):
            raise ValueError("Refined Scene duration must be numeric.")
        try:
            duration_override = float(duration_override)
        except (TypeError, ValueError) as exc:
            raise ValueError("Refined Scene duration must be numeric.") from exc
        if duration_override < 6 or duration_override > 15:
            raise ValueError("Refined Scene duration must be between 6 and 15 seconds.")
        scene_patch["durationSeconds"] = duration_override

    scene = _normalize_scene(scene_id, scene_patch, existing=current)
    scenes[scene_id] = scene
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, scene


@_serialized_mutation
def apply_scene_repairs(story_id, payload, repair_base, model_id="", job_id=""):
    if not isinstance(payload, dict) or not isinstance(payload.get("changes"), list):
        raise ValueError("Storyboard Scene repair response must contain a changes array.")
    if not isinstance(repair_base, dict):
        raise RuntimeError("Storyboard Scene repair is missing its frozen base state.")

    base_order = repair_base.get("sceneOrder")
    base_scenes = repair_base.get("scenes")
    if not isinstance(base_order, list) or not isinstance(base_scenes, dict):
        raise RuntimeError("Storyboard Scene repair frozen base state is invalid.")

    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}

    current_story_context = {
        "title": str(story.get("title") or ""),
        "concept": str(story.get("concept") or ""),
        "style": str(story.get("style") or ""),
        "invariants": story.get("invariants") if isinstance(story.get("invariants"), list) else [],
    }
    if current_story_context != repair_base.get("storyContext"):
        raise RuntimeError(
            "Story context changed while Check & Repair was running. Run Check & Repair again so newer edits are preserved."
        )
    if list(story.get("sceneOrder") or []) != list(base_order):
        raise RuntimeError(
            "Scene order changed while Check & Repair was running. Run Check & Repair again so newer edits are preserved."
        )
    for scene_id in base_order:
        current = scenes.get(scene_id)
        base_scene = base_scenes.get(scene_id)
        if not isinstance(current, dict) or not isinstance(base_scene, dict):
            raise RuntimeError("A Scene changed structurally while Check & Repair was running. Run Check & Repair again.")
        current_context = {
            "title": str(current.get("title") or ""),
            "prompt": str(current.get("prompt") or ""),
            "durationSeconds": current.get("durationSeconds"),
            "referenceRoles": [
                str(reference.get("role") or "").strip()
                for reference in current.get("references") or []
                if isinstance(reference, dict)
            ],
            "invariantRefs": current.get("invariantRefs") if isinstance(current.get("invariantRefs"), list) else [],
        }
        # Earlier queued repair snapshots may contain retired Scene metadata.
        # Compare active fields only, so an old Project never becomes unreadable.
        if any(current_context.get(key) != base_scene.get(key) for key in current_context):
            raise RuntimeError(
                "Scene context changed while Check & Repair was running. Run Check & Repair again so newer edits are preserved."
            )

    allowed_fields = ("prompt",)
    prepared = []
    seen_numbers = set()

    for raw in payload["changes"]:
        if not isinstance(raw, dict):
            raise ValueError("Each Storyboard Scene repair change must be an object.")
        scene_number = raw.get("sceneNumber")
        if isinstance(scene_number, bool) or not isinstance(scene_number, int):
            raise ValueError("Storyboard Scene repair sceneNumber must be an integer.")
        if scene_number < 1 or scene_number > len(base_order):
            raise ValueError("Storyboard Scene repair sceneNumber is outside the current Scene plan.")
        fields = raw.get("fields")
        if not isinstance(fields, dict) or not fields:
            raise ValueError("Storyboard Scene repair fields must be a non-empty object.")
        # Older Director responses may include entry/exit-state patches.
        # Ignore retired keys while retaining any useful prompt correction.
        fields = {key: value for key, value in fields.items() if key in allowed_fields}
        if not fields:
            continue
        if scene_number in seen_numbers:
            raise ValueError("Storyboard Scene repair returned Scene " + str(scene_number) + " more than once.")

        scene_id = str(base_order[scene_number - 1] or "").strip()
        current = scenes.get(scene_id)
        base_scene = base_scenes.get(scene_id)
        if not isinstance(current, dict) or not isinstance(base_scene, dict):
            raise RuntimeError("A Scene changed structurally while Check & Repair was running. Run Check & Repair again.")

        patch = {}
        for key, value in fields.items():
            if not isinstance(value, str):
                raise ValueError("Storyboard Scene repair " + key + " must be text.")
            if key == "prompt" and not value.strip():
                raise ValueError("Storyboard Scene repair " + key + " must not be empty.")
            current_value = str(current.get(key) or "")
            base_value = str(base_scene.get(key) or "")
            if current_value != base_value:
                raise RuntimeError(
                    "Scene "
                    + str(scene_number)
                    + " changed while Check & Repair was running. Run Check & Repair again so newer edits are preserved."
                )
            normalized_value = value if key == "prompt" else value.strip()
            if normalized_value != current_value:
                patch[key] = normalized_value

        seen_numbers.add(scene_number)
        if patch:
            prepared.append((scene_id, patch))

    if not prepared:
        story["repairInstruction"] = ""
        story["repairComplete"] = True
        story["updatedAt"] = _utc_now()
        _write_json_atomic(_story_path(story_id), story)
        return story, 0, 0

    new_scenes = copy.deepcopy(scenes)
    repair_snapshot = {
        "createdAt": _utc_now(),
        "model": str(model_id or "").strip(),
        "jobId": str(job_id or "").strip(),
        "scenes": [],
    }
    changed_field_count = 0

    for scene_id, patch in prepared:
        current = new_scenes[scene_id]
        before = {key: str(current.get(key) or "") for key in patch}
        normalize_patch = dict(patch)
        prompt_meta_before = None
        if "prompt" in patch:
            prompt_meta_before = {
                "previousPrompt": current.get("previousPrompt") if isinstance(current.get("previousPrompt"), str) else None,
                "promptDirectorModel": str(current.get("promptDirectorModel") or ""),
                "promptDirectorJobId": str(current.get("promptDirectorJobId") or ""),
                "refineComplete": bool(current.get("refineComplete")),
            }
            normalize_patch.update({
                "previousPrompt": str(current.get("prompt") or ""),
                "promptDirectorModel": str(model_id or "").strip(),
                "promptDirectorJobId": str(job_id or "").strip(),
                "refineComplete": False,
            })
        repaired = _normalize_scene(scene_id, normalize_patch, existing=current)
        new_scenes[scene_id] = repaired
        snapshot = {
            "sceneId": scene_id,
            "before": before,
            "after": {key: str(repaired.get(key) or "") for key in patch},
        }
        if prompt_meta_before is not None:
            snapshot["promptMetaBefore"] = prompt_meta_before
        repair_snapshot["scenes"].append(snapshot)
        changed_field_count += len(patch)

    story["scenes"] = new_scenes
    story["previousSceneRepair"] = repair_snapshot
    story["repairInstruction"] = ""
    story["repairComplete"] = True
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, len(prepared), changed_field_count


@_serialized_mutation
def restore_scene_repairs(story_id):
    story = load_story(story_id)
    snapshot = story.get("previousSceneRepair")
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("scenes"), list) or not snapshot["scenes"]:
        raise FileNotFoundError("No previous Scene repair is available.")

    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    for item in snapshot["scenes"]:
        if not isinstance(item, dict):
            raise RuntimeError("Stored Scene repair snapshot is invalid.")
        scene_id = str(item.get("sceneId") or "").strip()
        before = item.get("before")
        after = item.get("after")
        current = scenes.get(scene_id)
        if not isinstance(current, dict) or not isinstance(before, dict) or not isinstance(after, dict):
            raise RuntimeError("Stored Scene repair snapshot no longer matches the Story.")
        for key, value in after.items():
            if key != "prompt":
                continue
            if str(current.get(key) or "") != str(value or ""):
                raise RuntimeError(
                    "A repaired Scene has changed since the repair. Restore Last Repair was not applied so newer edits are preserved."
                )

    new_scenes = copy.deepcopy(scenes)
    for item in snapshot["scenes"]:
        scene_id = str(item["sceneId"])
        current = new_scenes[scene_id]
        before = item["before"]
        restored = _normalize_scene(
            scene_id, {key: value for key, value in before.items() if key == "prompt"},
            existing=current,
        )
        if "prompt" in before:
            meta = item.get("promptMetaBefore") if isinstance(item.get("promptMetaBefore"), dict) else {}
            restored["previousPrompt"] = meta.get("previousPrompt") if isinstance(meta.get("previousPrompt"), str) else None
            restored["promptDirectorModel"] = str(meta.get("promptDirectorModel") or "")
            restored["promptDirectorJobId"] = str(meta.get("promptDirectorJobId") or "")
            restored["refineComplete"] = bool(meta.get("refineComplete"))
        new_scenes[scene_id] = restored

    story["scenes"] = new_scenes
    story["previousSceneRepair"] = None
    story["repairComplete"] = False
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story


@_serialized_mutation
def restore_previous_prompt(story_id, scene_id):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    current = scenes.get(scene_id)
    if not isinstance(current, dict):
        raise FileNotFoundError("Scene does not exist.")
    previous_revision = current.get("previousRevision")
    if isinstance(previous_revision, dict):
        current_revision = {
            "prompt": str(current.get("prompt") or ""),
            "durationSeconds": current.get("durationSeconds"),
        }
        scene = _normalize_scene(scene_id, {
            **{key: value for key, value in previous_revision.items() if key in ("prompt", "durationSeconds")},
            "previousPrompt": str(current.get("prompt") or ""),
            "previousRevision": current_revision,
            "promptDirectorModel": "",
            "promptDirectorJobId": "",
            "refineComplete": False,
        }, existing=current)
    else:
        previous = current.get("previousPrompt")
        if not isinstance(previous, str):
            raise FileNotFoundError("No previous Scene prompt is available.")
        scene = _normalize_scene(scene_id, {
            "prompt": previous,
            "previousPrompt": str(current.get("prompt") or ""),
            "previousRevision": None,
            "promptDirectorModel": "",
            "promptDirectorJobId": "",
            "refineComplete": False,
        }, existing=current)
    scenes[scene_id] = scene
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story, scene


@_serialized_mutation
def duplicate_scene(story_id, scene_id):
    story = load_story(story_id)
    current = (story.get("scenes") or {}).get(scene_id)
    if not isinstance(current, dict):
        raise FileNotFoundError("Scene does not exist.")
    scene_order = list(story.get("sceneOrder") or [])
    if scene_id not in scene_order:
        raise RuntimeError("Scene order is invalid.")

    new_id = _new_id("scene")
    copied = {
        "title": (str(current.get("title") or "").strip() + " Copy").strip(),
        "prompt": current.get("prompt") or "",
        "invariantRefs": copy.deepcopy(current.get("invariantRefs") or []),
        "sharedContextRefs": copy.deepcopy(current.get("sharedContextRefs") or []),
        "durationSeconds": current.get("durationSeconds", 6),
        "samplingMode": current.get("samplingMode", "current"),
        "aspectRatio": current.get("aspectRatio"),
        "megapixels": current.get("megapixels"),
        "seed": current.get("seed"),
        "seedMode": current.get("seedMode", "random"),
        "notes": current.get("notes") or "",
    }
    copied["loras"] = copy.deepcopy(current.get("loras") or [])
    copied["storyLoraOverrides"] = copy.deepcopy(current.get("storyLoraOverrides") or [])
    scene = _normalize_scene(new_id, copied)
    if current_scene_summary(current) is not None:
        scene["summary"] = current["summary"]
        scene["summarySourceSignature"] = current["summarySourceSignature"]
    scene["references"] = list(current.get("references") or [])

    story["scenes"][new_id] = scene
    index = scene_order.index(scene_id) + 1
    scene_order.insert(index, new_id)
    story["sceneOrder"] = scene_order
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    (_story_dir(story_id) / "takes" / new_id).mkdir(parents=True, exist_ok=True)
    return story, scene


@_serialized_mutation
def reorder_scenes(story_id, ordered_ids):
    story = load_story(story_id)
    if not isinstance(ordered_ids, list):
        raise ValueError("Scene order must be a list.")
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    normalized = [str(value or "").strip() for value in ordered_ids]
    if len(normalized) != len(set(normalized)) or set(normalized) != set(scenes.keys()):
        raise ValueError("Scene order must contain every Scene exactly once.")
    story["sceneOrder"] = normalized
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story


@_serialized_mutation
def apply_studio_scene_structure(story_id, operation, source_id, expected_order,
                                  relative_id="", placement="", expected_source_updated_at=""):
    """Apply one reviewed Scene move or duplicate against the exact displayed order.

    Director may advise on sequence, but WebCap owns resolving stable IDs
    and determining the resulting permutation. No media is removed.
    """
    if operation not in {"move", "duplicate"}:
        raise ValueError("Studio only supports reviewed Scene move and duplicate.")
    if not isinstance(expected_order, list) or not all(isinstance(x, str) for x in expected_order):
        raise ValueError("Expected Scene order must be a saved ID list.")
    story = load_story(story_id)
    current_order = list(story.get("sceneOrder") or [])
    if current_order != expected_order:
        raise RuntimeError("Scene order changed since review. Inspect the latest order and review again.")
    if source_id not in current_order:
        raise FileNotFoundError("Selected source Scene no longer exists.")
    if operation == "duplicate":
        scene = story["scenes"][source_id]
        if not expected_source_updated_at or scene.get("updatedAt") != expected_source_updated_at:
            raise RuntimeError("Source Scene changed since review. Inspect its current content.")
        if relative_id or placement:
            raise ValueError("Duplicate creates its copy immediately after the source Scene.")
        return duplicate_scene(story_id, source_id)

    if placement not in {"before", "after"} or relative_id == source_id or relative_id not in current_order:
        raise ValueError("Select a different Scene and an exact before/after placement.")
    new_order = [scene_id for scene_id in current_order if scene_id != source_id]
    insertion = new_order.index(relative_id) + (1 if placement == "after" else 0)
    new_order.insert(insertion, source_id)
    if new_order == current_order:
        raise ValueError("The selected Scene is already in that position.")
    return reorder_scenes(story_id, new_order), None


def _assert_scene_takes_not_referenced_elsewhere(story, scene_id):
    resolved_scene_id = str(scene_id or "").strip()
    take_prefix = ("takes/" + resolved_scene_id + "/").replace("\\", "/")
    reference_prefix = ("references/" + resolved_scene_id + "/").replace("\\", "/")
    for scene_map in (story.get("scenes"), story.get("removedScenes")):
        if not isinstance(scene_map, dict):
            continue
        for candidate_id, candidate_scene in scene_map.items():
            if str(candidate_id) == str(scene_id):
                continue
            if not isinstance(candidate_scene, dict):
                continue
            for reference in candidate_scene.get("references") or []:
                if not isinstance(reference, dict):
                    continue
                source_scene_id = str(reference.get("sourceSceneId") or "").strip()
                media_path = str(reference.get("mediaPath") or "").replace("\\", "/").strip()
                if (
                    source_scene_id == resolved_scene_id
                    or media_path.startswith(take_prefix)
                    or media_path.startswith(reference_prefix)
                ):
                    raise RuntimeError(
                        "Scene cannot be removed while one of its Takes is used as another Scene reference. "
                        "Clear that reference first."
                    )


@_serialized_mutation
def delete_scene(story_id, scene_id):
    story = load_story(story_id)
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    if scene_id not in scenes:
        raise FileNotFoundError("Scene does not exist.")

    _assert_scene_takes_not_referenced_elsewhere(story, scene_id)

    scene_order = list(story.get("sceneOrder") or [])
    scene = dict(scenes.pop(scene_id))
    scene["removedAt"] = _utc_now()
    order_index = scene_order.index(scene_id) if scene_id in scene_order else len(scene_order)
    scene["removedOrderIndex"] = order_index
    scene["removedBeforeId"] = scene_order[order_index - 1] if order_index > 0 else None
    scene["removedAfterId"] = scene_order[order_index + 1] if order_index + 1 < len(scene_order) else None
    scene["_restoreOrder"] = {
        "index": scene["removedOrderIndex"],
        "beforeId": scene["removedBeforeId"],
        "afterId": scene["removedAfterId"],
    }

    # Removed Scenes retain their authored setup, but generated Takes are not
    # history. Purge both active and previously removed Take metadata so a
    # restored Scene starts clean.
    scene["takes"] = {}
    scene["removedTakes"] = {}
    scene["takeOrder"] = []
    scene["selectedTakeId"] = None
    scene["references"] = [
        reference
        for reference in scene.get("references") or []
        if not (
            isinstance(reference, dict)
            and (
                str(reference.get("sourceSceneId") or "").strip() == str(scene_id)
                or str(reference.get("mediaPath") or "").replace("\\", "/").startswith(
                    "takes/" + str(scene_id) + "/"
                )
                or str(reference.get("mediaPath") or "").replace("\\", "/").startswith(
                    "references/" + str(scene_id) + "/"
                )
            )
        )
    ]

    removed = story.get("removedScenes") if isinstance(story.get("removedScenes"), dict) else {}
    removed[scene_id] = scene
    story["removedScenes"] = removed
    story["sceneOrder"] = [value for value in story.get("sceneOrder") or [] if value != scene_id]
    story["scenes"] = scenes
    story["updatedAt"] = _utc_now()

    artifact_dirs = [
        _story_dir(story_id) / "takes" / scene_id,
        _story_dir(story_id) / "references" / scene_id,
    ]
    staged_dirs = []
    try:
        for artifact_dir in artifact_dirs:
            if not artifact_dir.exists() and not artifact_dir.is_symlink():
                continue
            if artifact_dir.is_symlink() or not artifact_dir.is_dir():
                raise RuntimeError("Storyboard Scene generated artifact folder is invalid.")
            staged_dir = artifact_dir.with_name(
                "." + artifact_dir.name + ".removing-" + uuid.uuid4().hex[:12]
            )
            os.replace(artifact_dir, staged_dir)
            staged_dirs.append((artifact_dir, staged_dir))

        _write_json_atomic(_story_path(story_id), story)
    except Exception:
        for artifact_dir, staged_dir in reversed(staged_dirs):
            if staged_dir.exists():
                os.replace(staged_dir, artifact_dir)
        raise

    for _artifact_dir, staged_dir in staged_dirs:
        if not staged_dir.exists():
            continue
        try:
            shutil.rmtree(staged_dir)
        except OSError:
            _logger.exception(
                "Scene was removed but a staged generated artifact folder could not be cleaned: %s",
                staged_dir,
            )
    return story


@_serialized_mutation
def restore_scene(story_id, scene_id):
    story = load_story(story_id)
    removed = story.get("removedScenes") if isinstance(story.get("removedScenes"), dict) else {}
    scene = removed.get(scene_id)
    if not isinstance(scene, dict):
        raise FileNotFoundError("Removed Scene does not exist.")
    restored = dict(scene)
    restored.pop("removedAt", None)
    restored.pop("removedReason", None)
    story["sceneOrder"] = _restore_ordered_id(
        story.get("sceneOrder") or [], scene_id, restored, story.get("scenes") or {}
    )
    restored.pop("removedOrderIndex", None)
    restored.pop("removedBeforeId", None)
    restored.pop("removedAfterId", None)
    restored["updatedAt"] = _utc_now()
    story["scenes"][scene_id] = restored
    del removed[scene_id]
    story["removedScenes"] = removed
    if not removed:
        for active_scene in story["scenes"].values():
            if isinstance(active_scene, dict):
                active_scene.pop("_restoreOrder", None)
    story["updatedAt"] = _utc_now()
    _write_json_atomic(_story_path(story_id), story)
    return story


def _scene_for_story(story, scene_id):
    scene_id = str(scene_id or "").strip()
    scenes = story.get("scenes") if isinstance(story.get("scenes"), dict) else {}
    scene = scenes.get(scene_id)
    if not isinstance(scene, dict):
        raise FileNotFoundError("Scene does not exist.")
    return scene_id, scene


@_serialized_mutation
def add_take_upload(
    story_id,
    scene_id,
    filename,
    stream,
    effective_loras=None,
    generation_job_id="",
    generated_provenance=None,
):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    source_name = str(filename or "").strip()
    safe_name = Path(source_name).name
    if not source_name or safe_name != source_name:
        raise ValueError("Invalid Take filename.")
    suffix = Path(safe_name).suffix.lower()
    if suffix not in MEDIA_ALL_EXTS:
        raise ValueError("Take must be a supported image or video file.")
    if generated_provenance is not None and not isinstance(generated_provenance, dict):
        raise ValueError("Generated Take provenance must be an object.")

    take_id = _new_id("take")
    take_dir = _story_dir(story_id) / "takes" / scene_id
    take_dir.mkdir(parents=True, exist_ok=True)
    stored_name = take_id + suffix
    destination = take_dir / stored_name
    fd, tmp_name = tempfile.mkstemp(prefix=stored_name + ".", suffix=".tmp", dir=str(take_dir))
    try:
        with os.fdopen(fd, "wb") as handle:
            shutil.copyfileobj(stream, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, destination)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    now = _utc_now()
    take = {
        "id": take_id,
        "sceneId": scene_id,
        "createdAt": now,
        "mediaPath": "takes/" + scene_id + "/" + stored_name,
        "sourceFilename": safe_name,
        "prompt": str(scene.get("prompt") or ""),
        "durationSeconds": scene.get("durationSeconds", 6),
        "samplingMode": scene.get("samplingMode", "current"),
        "seed": scene.get("seed"),
        "seedMode": scene.get("seedMode", "random"),
        "loras": _normalize_loras(effective_loras) if effective_loras is not None else resolve_scene_loras(story, scene),
        "references": copy.deepcopy(scene.get("references") or []),
        "workflowProfile": None,
        "providerJobId": None,
        "jobId": str(generation_job_id or "").strip(),
        "label": "",
        "rating": None,
    }
    if generated_provenance is not None:
        for key in (
            "prompt",
            "sourcePrompt",
            "durationSeconds",
            "samplingMode",
            "workflowFile",
            "workflowSha256",
            "effectiveWorkflow",
            "workflowTemplate",
            "workflowBindings",
            "workflowBindingsSha256",
            "workflowLabel",
            "seed",
            "seedMode",
            "aspectRatio",
            "megapixels",
            "loras",
            "references",
            "workflowProfile",
            "providerJobId",
            "jobId",
            "elapsedMs",
            "effectiveInput",
            "submittedSampling",
        ):
            if key in generated_provenance:
                take[key] = copy.deepcopy(generated_provenance[key])
        take["generated"] = True

    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    take_order = list(scene.get("takeOrder") or [])
    takes[take_id] = take
    take_order.append(take_id)
    scene["takes"] = takes
    scene["takeOrder"] = take_order
    scene["updatedAt"] = now
    story["scenes"][scene_id] = scene
    story["updatedAt"] = now
    try:
        _write_json_atomic(_story_path(story_id), story)
    except Exception:
        try:
            destination.unlink()
        except OSError:
            pass
        raise
    return story, take


@_serialized_mutation
def remove_take(story_id, scene_id, take_id):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    resolved_take_id = str(take_id or "").strip()
    take = takes.get(resolved_take_id)
    if not isinstance(take, dict):
        raise FileNotFoundError("Take does not exist.")

    take_order = list(scene.get("takeOrder") or [])
    removed_take = dict(take)
    removed_take["removedAt"] = _utc_now()
    order_index = take_order.index(resolved_take_id) if resolved_take_id in take_order else len(take_order)
    removed_take["removedOrderIndex"] = order_index
    removed_take["removedBeforeId"] = take_order[order_index - 1] if order_index > 0 else None
    removed_take["removedAfterId"] = take_order[order_index + 1] if order_index + 1 < len(take_order) else None
    removed_take["_restoreOrder"] = {
        "index": removed_take["removedOrderIndex"],
        "beforeId": removed_take["removedBeforeId"],
        "afterId": removed_take["removedAfterId"],
    }
    removed = scene.get("removedTakes") if isinstance(scene.get("removedTakes"), dict) else {}
    removed[resolved_take_id] = removed_take
    del takes[resolved_take_id]
    scene["takes"] = takes
    scene["removedTakes"] = removed
    scene["takeOrder"] = [value for value in scene.get("takeOrder") or [] if value != resolved_take_id]
    if scene.get("selectedTakeId") == resolved_take_id:
        scene["selectedTakeId"] = None
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story


@_serialized_mutation
def delete_take(story_id, scene_id, take_id):
    story = load_story(story_id)
    original_story = copy.deepcopy(story)
    scene_id, scene = _scene_for_story(story, scene_id)
    resolved_take_id = str(take_id or "").strip()

    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    removed = scene.get("removedTakes") if isinstance(scene.get("removedTakes"), dict) else {}
    take = takes.get(resolved_take_id)
    source = "active"
    if not isinstance(take, dict):
        take = removed.get(resolved_take_id)
        source = "removed"
    if not isinstance(take, dict):
        raise FileNotFoundError("Take does not exist.")

    media_path_value = str(take.get("mediaPath") or "").strip()
    relative = Path(media_path_value)
    if not media_path_value or relative.is_absolute() or ".." in relative.parts:
        raise RuntimeError("Storyboard Take media path is invalid.")
    story_root = _story_dir(story_id).resolve()
    media_path = (story_root / relative).resolve()
    if media_path != story_root and story_root not in media_path.parents:
        raise RuntimeError("Storyboard Take media path escapes its Story folder.")

    for scene_map in (story.get("scenes"), story.get("removedScenes")):
        if not isinstance(scene_map, dict):
            continue
        for candidate_scene in scene_map.values():
            if not isinstance(candidate_scene, dict):
                continue
            for reference in candidate_scene.get("references") or []:
                if not isinstance(reference, dict):
                    continue
                if (
                    str(reference.get("sourceTakeId") or "") == resolved_take_id
                    and str(reference.get("mediaPath") or "") == media_path_value
                ):
                    raise RuntimeError(
                        "Take cannot be deleted while its media is used as a Scene reference. Clear that reference first."
                    )

    if source == "active":
        del takes[resolved_take_id]
        scene["takes"] = takes
        scene["takeOrder"] = [
            value for value in scene.get("takeOrder") or []
            if value != resolved_take_id
        ]
        if scene.get("selectedTakeId") == resolved_take_id:
            scene["selectedTakeId"] = None
    else:
        del removed[resolved_take_id]
        scene["removedTakes"] = removed

    now = _utc_now()
    scene["updatedAt"] = now
    story["updatedAt"] = now
    _write_json_atomic(_story_path(story_id), story)

    try:
        if media_path.exists():
            if not media_path.is_file():
                raise RuntimeError("Storyboard Take media path is not a file.")
            media_path.unlink()
    except Exception:
        _write_json_atomic(_story_path(story_id), original_story)
        raise

    return story


@_serialized_mutation
def restore_take(story_id, scene_id, take_id):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    removed = scene.get("removedTakes") if isinstance(scene.get("removedTakes"), dict) else {}
    resolved_take_id = str(take_id or "").strip()
    take = removed.get(resolved_take_id)
    if not isinstance(take, dict):
        raise FileNotFoundError("Removed Take does not exist.")

    restored = dict(take)
    restored.pop("removedAt", None)
    scene["takeOrder"] = _restore_ordered_id(
        scene.get("takeOrder") or [], resolved_take_id, restored, scene.get("takes") or {}
    )
    restored.pop("removedOrderIndex", None)
    restored.pop("removedBeforeId", None)
    restored.pop("removedAfterId", None)
    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    takes[resolved_take_id] = restored
    del removed[resolved_take_id]
    scene["takes"] = takes
    scene["removedTakes"] = removed
    if not removed:
        for active_take in takes.values():
            if isinstance(active_take, dict):
                active_take.pop("_restoreOrder", None)
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story


def _take_for_scene(scene, take_id):
    resolved_take_id = str(take_id or "").strip()
    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    take = takes.get(resolved_take_id)
    if not isinstance(take, dict):
        raise FileNotFoundError("Take does not exist.")
    return resolved_take_id, take


def _resolved_story_media_path(story_id, media_path):
    raw = str(media_path or "").strip()
    relative = Path(raw)
    if not raw or relative.is_absolute() or ".." in relative.parts:
        raise RuntimeError("Storyboard media path is invalid.")
    root = _story_dir(story_id).resolve()
    resolved = (root / relative).resolve()
    if resolved != root and root not in resolved.parents:
        raise RuntimeError("Storyboard media path escapes its Story folder.")
    if not resolved.is_file():
        raise FileNotFoundError("Storyboard media file does not exist.")
    return resolved


def resolve_story_media(story_id, media_path):
    return _resolved_story_media_path(_safe_story_id(story_id), media_path)


def _reference_media_for_take(story_id, source_scene_id, take, frame):
    frame = str(frame or "").strip().lower()
    if frame not in VALID_REFERENCE_FRAMES:
        raise ValueError("Reference frame must be first or last.")
    source_path = _resolved_story_media_path(story_id, take.get("mediaPath"))
    if source_path.suffix.lower() not in VIDEO_EXTS:
        return str(take.get("mediaPath") or "").replace("\\", "/")

    reference_dir = _story_dir(story_id) / "references" / source_scene_id
    reference_dir.mkdir(parents=True, exist_ok=True)
    filename = str(take.get("id") or "") + "-" + frame + ".png"
    output_path = reference_dir / filename
    if not output_path.exists():
        png = extract_boundary_frame_png(source_path, frame)
        fd, tmp_name = tempfile.mkstemp(prefix=filename + ".", suffix=".tmp", dir=str(reference_dir))
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(png)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, output_path)
        finally:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
    return ("references/" + source_scene_id + "/" + filename).replace("\\", "/")


def _reference_media_still_used(story, media_path):
    target = str(media_path or "").strip()
    if not target:
        return False
    for scene_map in (story.get("scenes"), story.get("removedScenes")):
        if not isinstance(scene_map, dict):
            continue
        for scene in scene_map.values():
            if not isinstance(scene, dict):
                continue
            for reference in scene.get("references") or []:
                if isinstance(reference, dict) and str(reference.get("mediaPath") or "").strip() == target:
                    return True
    return False


def _cleanup_replaced_uploaded_reference(story_id, story, reference):
    if not isinstance(reference, dict) or reference.get("source") != "upload":
        return
    media_path = str(reference.get("mediaPath") or "").strip()
    if not media_path or _reference_media_still_used(story, media_path):
        return
    try:
        path = _resolved_story_media_path(story_id, media_path)
    except FileNotFoundError:
        return
    try:
        path.unlink()
        parent = path.parent
        root = (_story_dir(story_id) / "references" / "manual").resolve()
        while parent != root and root in parent.parents:
            try:
                parent.rmdir()
            except OSError:
                break
            parent = parent.parent
    except OSError:
        _logger.exception("Could not clean replaced Storyboard reference upload %s.", media_path)


@_serialized_mutation
def set_scene_reference_upload(story_id, scene_id, role, filename, stream):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    role = str(role or "").strip().lower()
    if role not in {"first_frame", "last_frame"}:
        raise ValueError("Uploaded Storyboard references must target first_frame or last_frame.")

    source_name = str(filename or "").strip()
    safe_name = Path(source_name).name
    if not source_name or safe_name != source_name:
        raise ValueError("Invalid reference image filename.")
    suffix = Path(safe_name).suffix.lower()
    if suffix not in MEDIA_ALL_EXTS or suffix in VIDEO_EXTS:
        raise ValueError("Storyboard reference upload must be an image file.")

    reference_id = _new_id("ref")
    reference_dir = _story_dir(story_id) / "references" / "manual" / scene_id
    reference_dir.mkdir(parents=True, exist_ok=True)
    destination = reference_dir / (reference_id + suffix)
    fd, tmp_name = tempfile.mkstemp(prefix=reference_id + ".", suffix=".tmp", dir=str(reference_dir))
    try:
        with os.fdopen(fd, "wb") as handle:
            shutil.copyfileobj(stream, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, destination)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)

    old_reference = next(
        (
            copy.deepcopy(item)
            for item in scene.get("references") or []
            if isinstance(item, dict) and item.get("role") == role
        ),
        None,
    )
    reference = {
        "role": role,
        "source": "upload",
        "sourceFilename": safe_name,
        "mediaPath": str(destination.relative_to(_story_dir(story_id))).replace("\\", "/"),
    }
    references = [
        item for item in scene.get("references") or []
        if not isinstance(item, dict) or item.get("role") != role
    ]
    references.append(reference)
    scene["references"] = references
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    try:
        _write_json_atomic(_story_path(story_id), story)
    except Exception:
        try:
            destination.unlink()
        except OSError:
            _logger.exception("Could not clean failed Storyboard reference upload %s.", destination)
        raise

    _cleanup_replaced_uploaded_reference(story_id, story, old_reference)
    return story, reference


@_serialized_mutation
def set_scene_reference_from_take(story_id, scene_id, role, source_scene_id, source_take_id, frame):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    source_scene_id, source_scene = _scene_for_story(story, source_scene_id)
    source_take_id, take = _take_for_scene(source_scene, source_take_id)

    role = str(role or "").strip().lower()
    if role not in VALID_REFERENCE_ROLES:
        raise ValueError("Unsupported Storyboard reference role.")
    frame = str(frame or "").strip().lower()
    media_path = _reference_media_for_take(story_id, source_scene_id, take, frame)
    old_reference = next(
        (
            copy.deepcopy(item)
            for item in scene.get("references") or []
            if isinstance(item, dict) and item.get("role") == role
        ),
        None,
    )
    reference = {
        "role": role,
        "source": "take",
        "sourceSceneId": source_scene_id,
        "sourceTakeId": source_take_id,
        "frame": frame,
        "mediaPath": media_path,
    }
    references = [item for item in scene.get("references") or [] if isinstance(item, dict) and item.get("role") != role]
    references.append(reference)
    scene["references"] = references
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    _cleanup_replaced_uploaded_reference(story_id, story, old_reference)
    return story, reference


@_serialized_mutation
def clear_scene_reference(story_id, scene_id, role):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    role = str(role or "").strip().lower()
    if role not in VALID_REFERENCE_ROLES:
        raise ValueError("Unsupported Storyboard reference role.")
    removed_reference = next(
        (
            copy.deepcopy(item)
            for item in scene.get("references") or []
            if isinstance(item, dict) and item.get("role") == role
        ),
        None,
    )
    scene["references"] = [
        item for item in scene.get("references") or []
        if not isinstance(item, dict) or item.get("role") != role
    ]
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    _cleanup_replaced_uploaded_reference(story_id, story, removed_reference)
    return story


@_serialized_mutation
def finalize_generated_take(story_id, scene_id, take_id, provenance):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    resolved_take_id, take = _take_for_scene(scene, take_id)
    if not isinstance(provenance, dict):
        raise ValueError("Generated Take provenance must be an object.")

    for key in (
        "prompt",
        "sourcePrompt",
        "durationSeconds",
        "samplingMode",
        "workflowFile",
        "workflowSha256",
        "effectiveWorkflow",
        "workflowTemplate",
        "workflowBindings",
        "workflowBindingsSha256",
        "workflowLabel",
        "seed",
        "seedMode",
        "aspectRatio",
        "megapixels",
        "loras",
        "references",
        "workflowProfile",
        "providerJobId",
        "jobId",
        "elapsedMs",
        "effectiveInput",
        "submittedSampling",
    ):
        if key in provenance:
            take[key] = copy.deepcopy(provenance[key])
    take["generated"] = True
    scene["takes"][resolved_take_id] = take
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story, take


def generated_take_for_job(story_id, scene_id, job_id, provider_job_id=""):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    wanted = str(job_id or "").strip()
    provider = str(provider_job_id or "").strip()
    if not wanted and not provider:
        return None
    for source in ("takes", "removedTakes"):
        takes = scene.get(source) if isinstance(scene.get(source), dict) else {}
        for take in takes.values():
            if not isinstance(take, dict):
                continue
            if wanted and str(take.get("jobId") or "").strip() == wanted:
                return copy.deepcopy(take)
            if provider and str(take.get("providerJobId") or "").strip() == provider:
                return copy.deepcopy(take)
    return None


@_serialized_mutation
def label_take(story_id, scene_id, take_id, label):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    resolved_take_id, take = _take_for_scene(scene, take_id)
    normalized = str(label or "").strip()
    if len(normalized) > 120:
        raise ValueError("Take label must be 120 characters or fewer.")
    take["label"] = normalized
    scene["takes"][resolved_take_id] = take
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story, take


@_serialized_mutation
def rate_take(story_id, scene_id, take_id, rating):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
    take = takes.get(str(take_id or "").strip())
    if not isinstance(take, dict):
        raise FileNotFoundError("Take does not exist.")
    if rating in ("", None):
        normalized = None
    else:
        try:
            normalized = int(rating)
        except (TypeError, ValueError) as exc:
            raise ValueError("Take rating must be 1 through 5.") from exc
        if normalized < 1 or normalized > 5:
            raise ValueError("Take rating must be 1 through 5.")
    take["rating"] = normalized
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story, take


@_serialized_mutation
def select_take(story_id, scene_id, take_id):
    story = load_story(story_id)
    scene_id, scene = _scene_for_story(story, scene_id)
    resolved_take_id = str(take_id or "").strip()
    if resolved_take_id:
        takes = scene.get("takes") if isinstance(scene.get("takes"), dict) else {}
        if not isinstance(takes.get(resolved_take_id), dict):
            raise FileNotFoundError("Take does not exist.")
        scene["selectedTakeId"] = resolved_take_id
    else:
        scene["selectedTakeId"] = None
    scene["updatedAt"] = _utc_now()
    story["updatedAt"] = scene["updatedAt"]
    _write_json_atomic(_story_path(story_id), story)
    return story
