import json
import os
import stat
import tempfile
import threading
from pathlib import Path

from .permissions import normalize_path_permissions


class FolderStateReadError(RuntimeError):
    pass


class FolderStateUnsafeWriteError(RuntimeError):
    pass


_folder_state_mutation_lock = threading.Lock()


def set_media_annotation_state(
    state_path,
    media_key,
    *,
    group_tags,
    unscoped_tags,
    checked_requirements,
    descriptors,
    descriptor_snapshot,
    reviewed,
):
    key = str(media_key or "").strip()
    if not key:
        raise ValueError("Media annotation save requires a media key.")
    if not isinstance(group_tags, dict):
        raise ValueError("groupTags must be an object.")
    if not isinstance(unscoped_tags, list):
        raise ValueError("unscopedTags must be an array.")
    if not isinstance(checked_requirements, dict):
        raise ValueError("checkedRequirements must be an object.")
    if not isinstance(descriptors, dict):
        raise ValueError("descriptors must be an object.")

    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)

        def set_map_entry(field, value):
            current = state.get(field)
            current = dict(current) if isinstance(current, dict) else {}
            if value:
                current[key] = value
            else:
                current.pop(key, None)
            state[field] = current

        set_map_entry("caption_group_tags_by_media", group_tags)
        set_map_entry("caption_tags_by_media", unscoped_tags)
        set_map_entry("caption_requirements_checked", checked_requirements)
        set_map_entry("caption_group_term_descriptors_by_media", descriptors)

        snapshot_keys = state.get("caption_group_term_descriptor_snapshot_media_keys")
        snapshot_keys = [str(value or "").strip() for value in snapshot_keys] if isinstance(snapshot_keys, list) else []
        snapshot_keys = [value for value in snapshot_keys if value and value != key]
        if descriptor_snapshot:
            snapshot_keys.append(key)
        state["caption_group_term_descriptor_snapshot_media_keys"] = snapshot_keys

        reviewed_keys = state.get("reviewedKeys")
        reviewed_keys = [str(value or "").strip() for value in reviewed_keys] if isinstance(reviewed_keys, list) else []
        reviewed_keys = [value for value in reviewed_keys if value and value != key]
        if reviewed:
            reviewed_keys.append(key)
        state["reviewedKeys"] = reviewed_keys

        write_folder_state_atomic(path, state)

    return {
        "mediaKey": key,
        "reviewed": bool(reviewed),
    }



def set_insights_hidden_vl_groups(state_path, groups):
    """Set-scoped display preferences; never mutate historical VL evidence."""
    if not isinstance(groups, list) or any(not isinstance(group, str) for group in groups):
        raise ValueError("Insights VL groups must be a list of names.")
    values = sorted({group.strip() for group in groups if group.strip()})
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        state["insightsHiddenVlGroups"] = values
        write_folder_state_atomic(path, state)
    return values


def set_media_rating(state_path, media_key, rating):
    key = str(media_key or "").strip()
    if not key:
        raise ValueError("Media rating requires a media key.")
    try:
        normalized = int(round(float(rating)))
    except (TypeError, ValueError) as exc:
        raise ValueError("Media rating must be between 0 and 5.") from exc
    if normalized < 0 or normalized > 5:
        raise ValueError("Media rating must be between 0 and 5.")

    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        ratings = state.get("ratings_by_media")
        ratings = dict(ratings) if isinstance(ratings, dict) else {}
        if normalized == 0:
            ratings.pop(key, None)
        else:
            ratings[key] = normalized
        state["ratings_by_media"] = ratings
        write_folder_state_atomic(path, state)
    return normalized



def set_media_curation_tags(state_path, media_key, tags):
    """Keep browsing labels separate from Set caption annotations."""
    key = str(media_key or "").strip()
    if not key or not isinstance(tags, list) or len(tags) > 40:
        raise ValueError("Media curation requires a key and up to 40 tags.")
    if any(not isinstance(tag, str) or not tag.strip() or len(tag.strip()) > 64 for tag in tags):
        raise ValueError("Invalid media curation tag.")
    normalized = list(dict.fromkeys(tag.strip() for tag in tags))
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        mapping = state.get("curation_tags_by_media")
        mapping = dict(mapping) if isinstance(mapping, dict) else {}
        if normalized:
            mapping[key] = normalized
        else:
            mapping.pop(key, None)
        state["curation_tags_by_media"] = mapping
        write_folder_state_atomic(path, state)
    return normalized


def add_set_rating_dimension(state_path, dimension):
    """Append one Set-specific dimension without rewriting other user-authored state."""
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        existing = state.get("evaluation_rating_dimensions") or []
        if not isinstance(existing, list):
            raise FolderStateReadError("Saved Set rating dimensions must be a list.")
        if any(str(item.get("id") or "") == dimension["id"] or
               str(item.get("label") or "").casefold() == str(dimension["label"]).casefold()
               for item in existing):
            raise ValueError("Set rating dimension already exists.")
        state["evaluation_rating_dimensions"] = existing + [dict(dimension)]
        write_folder_state_atomic(path, state)
    return state["evaluation_rating_dimensions"]


def set_media_dimension_rating(state_path, media_key, dimension_id, rating):
    key, dimension = str(media_key or "").strip(), str(dimension_id or "").strip()
    if not key or not dimension:
        raise ValueError("Rating requires a media key and dimension.")
    try:
        normalized = int(round(float(rating)))
    except (TypeError, ValueError) as exc:
        raise ValueError("Media rating must be between 0 and 5.") from exc
    if normalized < 0 or normalized > 5:
        raise ValueError("Media rating must be between 0 and 5.")
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        ratings = state.get("ratings_by_dimension") or {}
        if not isinstance(ratings, dict):
            raise FolderStateReadError("Saved dimensional ratings must be an object.")
        ratings = dict(ratings)
        by_dimension = ratings.get(key) or {}
        if not isinstance(by_dimension, dict):
            raise FolderStateReadError("Saved dimensional ratings for this media must be an object.")
        by_dimension = dict(by_dimension)
        if normalized:
            by_dimension[dimension] = normalized
        else:
            by_dimension.pop(dimension, None)
        if by_dimension:
            ratings[key] = by_dimension
        else:
            ratings.pop(key, None)
        state["ratings_by_dimension"] = ratings
        write_folder_state_atomic(path, state)
    return normalized


def set_test_vision_assessment(
    state_path, *, media_key=None, assessment=None, ignored_groups=None, disabled_groups=None
):
    """Patch one Test session's VL state without clobbering ratings or other results."""
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        vision = state.get("test_vision")
        vision = dict(vision) if isinstance(vision, dict) else {}
        by_media = vision.get("byMedia")
        by_media = dict(by_media) if isinstance(by_media, dict) else {}

        if disabled_groups is not None:
            vision["disabledGroups"] = list(disabled_groups)
        if media_key is not None:
            key = str(media_key).strip()
            if not key:
                raise ValueError("Test VL update requires a media filename.")
            entry = by_media.get(key)
            entry = dict(entry) if isinstance(entry, dict) else {}
            if assessment is not None:
                entry.update(assessment)
            if ignored_groups is not None:
                entry["ignoredGroups"] = list(ignored_groups)
            if not entry:
                raise ValueError("Cannot update VL exclusions before a result exists.")
            by_media[key] = entry
        vision["byMedia"] = by_media
        state["test_vision"] = vision
        write_folder_state_atomic(path, state)
    return vision


def reject_wholesale_state_map_clear(previous_state, next_state):
    """Reject an ordinary save that would erase a populated protected map."""
    protected_maps = (
        "ratings_by_media",
        "curation_tags_by_media",
        "ratings_by_dimension",
        "caption_tags_by_media",
        "caption_group_tags_by_media",
        "flags",
    )
    for field in protected_maps:
        previous_value = previous_state.get(field)
        next_value = next_state.get(field)
        if not isinstance(previous_value, dict) or len(previous_value) < 2:
            continue
        if not isinstance(next_value, dict) or not next_value:
            raise FolderStateUnsafeWriteError(
                f"Refusing to clear all {field} entries from folder state. "
                "Reload the folder and retry the specific edit."
            )


def set_test_workspace_prompt(state_path, model_id, prompt):
    """Save user-authored Test/Campaign prompt with Set lifecycle, not session lifecycle."""
    model_key = str(model_id or "").strip()
    if not model_key:
        raise ValueError("Test workspace prompt requires a model ID.")
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        prompts = state.get("test_workspace_prompts")
        if prompts is None:
            prompts = {}
        if not isinstance(prompts, dict):
            raise FolderStateReadError("Set Test workspace prompt state is invalid.")
        prompts = dict(prompts)
        prompts[model_key] = str(prompt if prompt is not None else "")
        state["test_workspace_prompts"] = prompts
        write_folder_state_atomic(path, state)
    return prompts[model_key]


def set_test_campaign_settings(state_path, model_id, settings):
    """Patch one model's editable Campaign wizard defaults in its owning Set."""
    model_key = str(model_id or "").strip()
    if not model_key or not isinstance(settings, dict):
        raise ValueError("Campaign defaults require a model and settings.")
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        all_settings = state.get("test_campaign_by_model") or {}
        if not isinstance(all_settings, dict):
            raise FolderStateReadError("Campaign Set settings are invalid.")
        all_settings = dict(all_settings)
        all_settings[model_key] = dict(settings)
        state["test_campaign_by_model"] = all_settings
        write_folder_state_atomic(path, state)
    return all_settings[model_key]


def migrate_test_workspace_prompts(state_path, legacy_prompts):
    """Copy only missing legacy keys, atomically; never restore an older draft."""
    if not isinstance(legacy_prompts, dict):
        raise ValueError("Legacy Test prompts must be a model-keyed object.")
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        saved = state.get("test_workspace_prompts") or {}
        if not isinstance(saved, dict):
            raise FolderStateReadError("Set Test workspace prompt state is invalid.")
        result = dict(saved)
        changed = False
        for model_id, value in legacy_prompts.items():
            key = str(model_id)
            if key not in result:
                result[key] = str(value)
                changed = True
        if changed:
            state["test_workspace_prompts"] = result
            write_folder_state_atomic(path, state)
        return result


def set_caption_guidance(state_path, guidance):
    """Save only the explicitly authored Set guidance, never a stale snapshot."""
    if not isinstance(guidance, str):
        raise ValueError("Captioning guidance must be text.")
    path = Path(state_path)
    with _folder_state_mutation_lock:
        state = read_folder_state(path)
        state["set_caption_guidance"] = guidance.strip()
        write_folder_state_atomic(path, state)
    return guidance.strip()


def write_folder_state_with_owned_drafts(state_path, snapshot):
    """Serialize folder snapshots with independently autosaved Set form drafts."""
    path = Path(state_path)
    with _folder_state_mutation_lock:
        previous = read_folder_state(path)
        next_state = dict(snapshot)
        for field in ("test_workspace_prompts", "test_manual_screening_by_model",
                      "test_campaign_by_model", "evaluation_rating_dimensions", "set_caption_guidance"):
            if field in previous:
                next_state[field] = previous[field]
        reject_wholesale_state_map_clear(previous, next_state)
        write_folder_state_atomic(path, next_state)


def folder_state_exists(state_path):
    path = Path(state_path)
    try:
        path_stat = path.stat()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise FolderStateReadError(f"Could not inspect folder state {path}: {exc}") from exc
    if not stat.S_ISREG(path_stat.st_mode):
        raise FolderStateReadError(f"Folder state path is not a file: {path}")
    return True


def read_folder_state(state_path, *, missing_ok=True):
    path = Path(state_path)
    if not folder_state_exists(path):
        if missing_ok:
            return {}
        raise FolderStateReadError(f"Folder state file does not exist: {path}")
    try:
        with path.open("r", encoding="utf-8") as handle:
            state = json.load(handle)
    except Exception as exc:
        raise FolderStateReadError(f"Could not read folder state {path}: {exc}") from exc
    if not isinstance(state, dict):
        raise FolderStateReadError(f"Folder state is not a JSON object: {path}")
    return state


def write_folder_state_atomic(state_path, state):
    path = Path(state_path)
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary_path = Path(handle.name)
            json.dump(state, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
        normalize_path_permissions(path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            try:
                temporary_path.unlink()
            except OSError:
                pass
