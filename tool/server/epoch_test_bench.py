import copy
import hashlib
import json
import logging
import math
import os
import re
import secrets
import shutil
import threading
import time
from datetime import datetime
from pathlib import Path, PurePosixPath

from . import config as app_config
from .folder_state_store import read_folder_state, set_media_curation_tags, set_media_rating, set_media_dimension_rating, add_set_rating_dimension, set_test_vision_assessment, set_test_workspace_prompt, migrate_test_workspace_prompts, set_test_campaign_settings
from .test_models import get_test_model, get_test_model_for_staging_key, supported_models as registered_test_models, supported_profile_ids
from .training_test_paths import browse_test_source, test_copy_path
from .training_runner import candidate_run_snapshot_from_provenance, candidate_selected_epoch_from_provenance
from .execution_queue import (
    cancel_queued as execution_cancel_queued,
    consume_terminal_job as execution_consume_terminal_job,
    promote_backlog as execution_promote_backlog,
    promote_backlog_many as execution_promote_backlog_many,
    jobs_by_id as execution_jobs_by_id,
    discard_terminal_and_recent as execution_discard_terminal_and_recent,
    get_job as execution_get_job,
    lane_snapshot as execution_lane_snapshot,
    recover_lane as execution_recover_lane,
    request_stop as execution_request_stop,
    transient_receipt as execution_transient_receipt,
    update_job as execution_update_job,
)

TEMPLATE_PATH = get_test_model().TEMPLATE_PATH
TEST_RESULTS_DIR = "test-generations"
TEST_WORKSPACES_DIR = "sets"
TEST_WORKSPACE_STATE_FILE = "workspace.json"
TEST_WORKSPACE_SESSIONS_DIR = "sessions"
TEST_WORKSPACE_VERSION = 1
LEGACY_EXECUTION_LANE = "test-generations"
TEST_ASPECT_RATIO_OPTIONS = tuple(getattr(get_test_model(), "ASPECT_RATIO_OPTIONS", ()))
_status_lock = threading.RLock()
_workspace_lock = threading.RLock()
_recent_sets_cache = {"expires": 0.0, "items": []}
_recent_prompts_cache = {"expires": 0.0, "items": [], "root": None}
_reconcile_lock = threading.Lock()
_startup_reconciled = False
_logger = logging.getLogger(__name__)


def _owning_set_directory(folder_path):
    path = Path(folder_path).resolve()
    for candidate in (path, *path.parents):
        if candidate.name == TEST_RESULTS_DIR:
            return candidate.parent
    return path


def _test_directory(folder_path, model, source=None):
    return test_copy_path(model.STAGING_KEY, _relative_set_folder(folder_path))


def _owner_folder_available(owner_folder):
    owner = str(owner_folder or "").strip().replace("\\", "/").strip("/")
    if not owner:
        return False
    relative = PurePosixPath(owner)
    if relative.is_absolute() or any(part in ("", ".", "..") for part in relative.parts):
        return False
    try:
        path = app_config.safe_join_fs_root(relative.as_posix())
    except (OSError, ValueError):
        return False
    return path.is_dir() and not path.is_symlink()


def browse_keep_lora_destination(stage, source=""):
    model = get_test_model_for_staging_key(stage)
    payload = browse_test_source(model.STAGING_KEY, str(source or ""))
    payload.update({
        "operation": "keep_lora_destination_browse",
        "modelId": model.PROFILE_ID,
        "modelLabel": str(model.profile["label"]),
    })
    return payload


def _lora_files(test_directory):
    if not test_directory.is_dir():
        raise FileNotFoundError("Test staging folder does not exist: " + str(test_directory))
    return sorted(
        [path for path in test_directory.iterdir() if path.is_file() and path.suffix.lower() == ".safetensors"],
        key=lambda path: path.name.lower(),
    )


def _relative_set_folder(folder_path):
    value = _relative_to_fs_root(_owning_set_directory(folder_path))
    return "" if value == "." else value


def test_presence(folder_path):
    set_folder = _owning_set_directory(folder_path)
    staged_count = 0
    for profile_id in supported_profile_ids():
        model = get_test_model(profile_id)
        try:
            staged_count += len(_staged_loras_for_set(set_folder, model))
        except (OSError, ValueError):
            continue
    sessions = list_sessions(set_folder)
    return {
        "folder": _relative_set_folder(set_folder),
        "stagedCount": staged_count,
        "sessionCount": len(sessions),
        "hasTestData": bool(staged_count or sessions),
    }

def recent_test_sets(limit=8):
    """Return recent Test Sets from the bounded central session directory."""
    now = time.monotonic()
    cached_items = _recent_sets_cache.get("items") if isinstance(_recent_sets_cache.get("items"), list) else []
    if now < float(_recent_sets_cache.get("expires") or 0):
        recent = [dict(item) for item in cached_items[:max(1, int(limit or 8))]]
        for item in recent:
            item["ownerAvailable"] = _owner_folder_available(item.get("folder"))
        return recent

    recent_by_key = {}
    seen_sessions = set()
    for central_root in _recent_session_roots():
        if not central_root.is_dir() or central_root.is_symlink():
            continue
        for session in central_root.iterdir():
            if session.is_symlink() or not session.is_dir() or not (session / "test.json").is_file():
                continue
            payload = _read_status(session) or {}
            model_id = str(payload.get("modelId") or payload.get("model") or "").strip()
            owner_folder = str(payload.get("ownerFolder") or "").strip()
            session_key = (owner_folder, session.name)
            if session_key in seen_sessions:
                continue
            seen_sessions.add(session_key)
            key = (owner_folder, model_id)
            try:
                modified = (session / "test.json").stat().st_mtime
            except OSError:
                modified = 0
            item = recent_by_key.setdefault(key, {
                "folder": owner_folder,
                "modelId": model_id,
                "sessionCount": 0,
                "latestSession": "",
                "modified": 0,
            })
            item["sessionCount"] += 1
            if modified >= float(item.get("modified") or 0):
                item["modified"] = modified
                item["latestSession"] = session.name
                item["folder"] = owner_folder

    recent = sorted(
        recent_by_key.values(),
        key=lambda item: (float(item.get("modified") or 0), str(item.get("latestSession") or "")),
        reverse=True,
    )
    _recent_sets_cache["items"] = [dict(item) for item in recent]
    _recent_sets_cache["expires"] = time.monotonic() + 10.0
    result = [dict(item) for item in recent[:max(1, int(limit or 8))]]
    for item in result:
        item["ownerAvailable"] = _owner_folder_available(item.get("folder"))
    return result


def recent_test_prompts(limit=8):
    """Return recent distinct source prompts from Test sessions."""
    now = time.monotonic()
    root_key = tuple(str(path) for path in _recent_session_roots())
    cached_items = _recent_prompts_cache.get("items") if isinstance(_recent_prompts_cache.get("items"), list) else []
    if _recent_prompts_cache.get("root") == root_key and now < float(_recent_prompts_cache.get("expires") or 0):
        return [dict(item) for item in cached_items[:max(1, int(limit or 8))]]

    items = []
    seen_prompts = set()
    sessions = []
    seen_sessions = set()
    for central_root in _recent_session_roots():
        if not central_root.is_dir() or central_root.is_symlink():
            continue
        for session in central_root.iterdir():
            if session.is_symlink() or not session.is_dir() or not (session / "test.json").is_file():
                continue
            payload = _read_status(session) or {}
            owner_folder = str(payload.get("ownerFolder") or "").strip()
            session_key = (owner_folder, session.name)
            if session_key in seen_sessions:
                continue
            seen_sessions.add(session_key)
            try:
                modified = (session / "test.json").stat().st_mtime
            except OSError:
                modified = 0
            sessions.append((modified, session))
    sessions.sort(key=lambda item: item[0], reverse=True)

    for modified, session in sessions:
        payload = _read_status(session) or {}
        prompt = str(payload.get("sourcePrompt") or "").strip()
        if not prompt or prompt in seen_prompts:
            continue
        seen_prompts.add(prompt)
        items.append({
            "prompt": prompt,
            "folder": str(payload.get("ownerFolder") or "").strip(),
            "modelId": str(payload.get("modelId") or payload.get("model") or "").strip(),
            "session": session.name,
            "modified": modified,
        })
        if len(items) >= max(1, int(limit or 8)):
            break
    _recent_prompts_cache["items"] = [dict(item) for item in items]
    _recent_prompts_cache["root"] = root_key
    _recent_prompts_cache["expires"] = time.monotonic() + 10.0
    return items



def remove_candidate(folder_path, file_name, session_name=None, model_id=None, cancel_active=False):
    name = str(file_name or "").strip()
    if (
        not name
        or name in (".", "..")
        or "/" in name
        or "\\" in name
        or not name.lower().endswith(".safetensors")
    ):
        raise ValueError("A staged .safetensors filename is required.")

    resolved_model_id = str(model_id or "").strip()
    if session_name:
        session = _session_directory(folder_path, session_name)
        session_status = _read_status(session) or {}
        resolved_model_id = str(
            session_status.get("modelId")
            or session_status.get("model")
            or resolved_model_id
            or get_test_model().PROFILE_ID
        )

    model = get_test_model(resolved_model_id or get_test_model().PROFILE_ID)
    test_directory = _test_directory(folder_path, model)
    candidate = test_directory / name
    sidecar = candidate.with_suffix(".webcap.json")
    available = {path.name: path for path in _staged_loras_for_set(folder_path, model)}

    if candidate.exists() or candidate.is_symlink():
        if name not in available:
            raise ValueError("Staged Test candidate does not belong to the current Set: " + name)
        if candidate.is_symlink() or not candidate.is_file():
            raise RuntimeError("Staged Test candidate is not a regular file: " + name)
    if sidecar.is_symlink() or (sidecar.exists() and not sidecar.is_file()):
        raise RuntimeError("Staged Test candidate sidecar is not a regular file: " + sidecar.name)

    # Persist explicit X removal before stopping GPU work; a later status poll
    # finishes deleting this staged copy even if the reviewer closes the page.
    if session_name and cancel_active:
        with _status_lock:
            stored = _read_status(session) or {}
            if _session_candidate_has_nonterminal_job(stored, name):
                pending = list(stored.get("pendingCandidateRemovals") or [])
                if name not in pending:
                    pending.append(name)
                    stored["pendingCandidateRemovals"] = pending
                    _atomic_write_json(_status_path(session), stored)
                updated = _sync_inference_session(session)
                if name in (updated.get("pendingCandidateRemovals") or []):
                    return {"operation": "test_remove_candidate", "pendingRemoval": True,
                            "removed": name, "sessionStatus": updated}

    session_status = _remove_candidate_from_session(folder_path, session_name, name) if session_name else None

    if candidate.is_file():
        candidate.unlink()
    if sidecar.is_file():
        sidecar.unlink()

    remaining = _staged_loras_for_set(folder_path, model)
    return {
        "operation": "test_remove_candidate",
        "modelId": model.PROFILE_ID,
        "removed": name,
        "count": len(remaining),
        "files": [path.name for path in remaining],
        "sessionStatus": session_status,
        "candidateVisionScores": _candidate_vision_scores(folder_path, model.PROFILE_ID),
    }

def _safe_output_component(value):
    text = re.sub(r"[^A-Za-z0-9._-]+", "-", str(value or "")).strip("._-")
    return (text[:80] or "candidate")


def _candidate_output_prefix(session_directory, index, candidate):
    session_name = _safe_output_component(Path(session_directory).name)
    label = "base" if candidate.get("kind") == "base" else Path(str(candidate.get("label") or "candidate")).stem
    candidate_name = f"{int(index):03d}-{_safe_output_component(label)}"
    return f"webcap-tests/{session_name}/{candidate_name}/render"


def _cleanup_owned_comfy_directory(directory, filename_prefix):
    directory = Path(directory)
    parts = [part for part in str(filename_prefix or "").replace("\\", "/").split("/") if part]
    if len(parts) < 4 or parts[0] != "webcap-tests":
        raise ValueError("Refusing to clean an unscoped ComfyUI output directory.")
    expected_parent = parts[-2]
    expected_session = parts[-3]
    if directory.is_symlink():
        raise ValueError("Refusing to clean a symlinked ComfyUI output directory.")
    if directory.name != expected_parent or directory.parent.name != expected_session or directory.parent.parent.name != "webcap-tests":
        raise ValueError("ComfyUI output directory does not match the Test Bench prefix.")
    shutil.rmtree(directory)
    for parent in (directory.parent, directory.parent.parent):
        try:
            parent.rmdir()
        except OSError:
            break


def _move_saved_output(output_ref, destination, filename_prefix=None, download_bytes=None):
    if str(output_ref.get("type") or "") != "output":
        raise RuntimeError("ComfyUI Test output was not saved to the output directory.")
    target = Path(destination)
    if target.exists():
        raise FileExistsError("Test result already exists: " + str(target))

    raw_path = str(output_ref.get("fullpath") or "").strip()
    source = None
    if raw_path:
        from . import inference_runtime
        source = inference_runtime.local_saved_output_path(output_ref)
    if source is not None and source.is_file():
        source_directory = source.parent
        try:
            shutil.move(str(source), str(target))
        except OSError as exc:
            raise RuntimeError(
                f"Could not move saved ComfyUI Test output: {exc}\n"
                f"Source: {source}\nDestination: {target}"
            ) from exc
        if filename_prefix:
            try:
                _cleanup_owned_comfy_directory(source_directory, filename_prefix)
            except (OSError, ValueError) as exc:
                app_config.debug_print("[test-generations] Could not clean owned ComfyUI output directory:", exc)
    else:
        if download_bytes is None:
            raise RuntimeError("Test output requires the shared inference downloader.")
        target.write_bytes(download_bytes(output_ref))

    if not target.is_file():
        raise RuntimeError("Saved ComfyUI Test output was not materialized into the Test session.")
    return target

def _atomic_write_json(path, payload):
    tmp = path.with_name("." + path.name + "." + str(os.getpid()) + ".tmp")
    try:
        tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def _relative_to_fs_root(path):
    return Path(path).resolve().relative_to(Path(app_config.FS_ROOT).resolve()).as_posix()


def _session_result_folder(session_directory):
    try:
        return _relative_to_fs_root(session_directory)
    except ValueError:
        return ""


def _session_root(folder_path):
    """Legacy per-set Test Session root."""
    return _owning_set_directory(folder_path) / TEST_RESULTS_DIR


def _central_session_root():
    root = app_config.output_root() / TEST_RESULTS_DIR
    if root.is_symlink():
        raise RuntimeError("Central Test Session storage cannot be symlinked.")
    return root


def _workspace_sets_root():
    root = _central_session_root() / TEST_WORKSPACES_DIR
    if root.is_symlink():
        raise RuntimeError("Test Generations workspace root cannot be symlinked.")
    if root.exists() and not root.is_dir():
        raise RuntimeError("Test Generations workspace root is not a directory.")
    return root


def _workspace_name(folder_path):
    owner = _owning_set_directory(folder_path)
    relative = _relative_set_folder(owner)
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", owner.name.lower()).strip(".-_")[:48].strip(".-_") or "set"
    digest = hashlib.sha256(relative.encode("utf-8")).hexdigest()[:12]
    return slug + "--" + digest


def _workspace_root(folder_path):
    root = _workspace_sets_root() / _workspace_name(folder_path)
    if root.is_symlink():
        raise RuntimeError("Test Generations Set workspace cannot be symlinked.")
    if root.exists() and not root.is_dir():
        raise RuntimeError("Test Generations Set workspace is not a directory.")
    return root


def _workspace_sessions_root(folder_path):
    root = _workspace_root(folder_path) / TEST_WORKSPACE_SESSIONS_DIR
    if root.is_symlink():
        raise RuntimeError("Test Generations session workspace cannot be symlinked.")
    if root.exists() and not root.is_dir():
        raise RuntimeError("Test Generations session workspace is not a directory.")
    return root


def _workspace_state_path(folder_path):
    return _workspace_root(folder_path) / TEST_WORKSPACE_STATE_FILE


def _empty_workspace_state(folder_path):
    return {
        "version": TEST_WORKSPACE_VERSION,
        "ownerFolder": _relative_set_folder(folder_path),
        "promptByModel": {},
    }


def _read_workspace_state(folder_path):
    path = _workspace_state_path(folder_path)
    if not path.exists():
        return _empty_workspace_state(folder_path)
    if path.is_symlink() or not path.is_file():
        raise RuntimeError("Test Generations workspace state is not a regular file.")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError("Test Generations workspace state is unreadable.") from exc
    if not isinstance(payload, dict) or payload.get("version") != TEST_WORKSPACE_VERSION:
        raise RuntimeError("Test Generations workspace state has an unsupported format.")
    expected_owner = _relative_set_folder(folder_path)
    if str(payload.get("ownerFolder") or "") != expected_owner:
        raise RuntimeError("Test Generations workspace state belongs to a different Set.")
    prompts = payload.get("promptByModel")
    if not isinstance(prompts, dict):
        raise RuntimeError("Test Generations workspace prompt state is invalid.")
    payload["promptByModel"] = {str(key): str(value) for key, value in prompts.items()}
    return payload


def _set_prompt_path(folder_path):
    return _owning_set_directory(folder_path) / ".webcap_state.json"


def _migrate_workspace_prompts(folder_path):
    """Preserve legacy authored prompts before Test workspace cleanup."""
    return migrate_test_workspace_prompts(
        _set_prompt_path(folder_path), _read_workspace_state(folder_path)["promptByModel"])


def workspace_prompt(folder_path, model_id=None):
    model = get_test_model(model_id)
    prompts = _migrate_workspace_prompts(folder_path)
    return {
        "modelId": model.PROFILE_ID,
        "present": model.PROFILE_ID in prompts,
        "prompt": str(prompts.get(model.PROFILE_ID, "")),
    }


def save_workspace_prompt(folder_path, model_id, prompt):
    model = get_test_model(model_id)
    with _workspace_lock:
        state = _read_workspace_state(folder_path)
        # Migration must precede the authoritative Set write.
        _migrate_workspace_prompts(folder_path)
        value = set_test_workspace_prompt(_set_prompt_path(folder_path), model.PROFILE_ID, prompt)
        state["promptByModel"][model.PROFILE_ID] = value
    return {
        "modelId": model.PROFILE_ID,
        "prompt": state["promptByModel"][model.PROFILE_ID],
    }


def _recent_session_roots():
    roots = [_central_session_root()]
    sets_root = _workspace_sets_root()
    if sets_root.is_dir():
        for workspace in sets_root.iterdir():
            if workspace.is_symlink() or not workspace.is_dir():
                continue
            sessions = workspace / TEST_WORKSPACE_SESSIONS_DIR
            if sessions.is_symlink():
                raise RuntimeError("Test Generations session workspace cannot be symlinked.")
            if sessions.is_dir():
                roots.append(sessions)
    return roots


def _session_roots(folder_path):
    roots = [
        _workspace_sessions_root(folder_path),
        _central_session_root(),
        _session_root(folder_path),
    ]
    unique = []
    seen = set()
    for root in roots:
        key = str(Path(root).absolute())
        if key in seen:
            continue
        seen.add(key)
        unique.append(Path(root))
    return unique


def _session_belongs_to_folder(folder_path, session_directory, payload=None):
    session = Path(session_directory).resolve()
    status = payload if isinstance(payload, dict) else (_read_status(session) or {})
    owner_folder = str(status.get("ownerFolder") or "").replace("\\", "/").strip("/")
    expected_owner = str(_relative_set_folder(folder_path) or "").replace("\\", "/").strip("/")

    workspace_root = _workspace_sessions_root(folder_path).resolve()
    if session.parent == workspace_root:
        return "ownerFolder" in status and owner_folder == expected_owner

    legacy_root = _session_root(folder_path).resolve()
    if session.parent == legacy_root:
        return True

    central_roots = {
        _central_session_root().resolve(),
    }
    if session.parent not in central_roots:
        return False

    return "ownerFolder" in status and owner_folder == expected_owner


def _session_directories(folder_path):
    sessions = []
    seen_names = set()
    for root in _session_roots(folder_path):
        if not root.is_dir() or root.is_symlink():
            continue
        for session in root.iterdir():
            if (
                session.name in seen_names
                or session.is_symlink()
                or not session.is_dir()
                or not (session / "test.json").is_file()
            ):
                continue
            payload = _read_status(session) or {}
            if not _session_belongs_to_folder(folder_path, session, payload):
                continue
            seen_names.add(session.name)
            sessions.append(session)
    return sessions


def _session_directory(folder_path, session_name):
    name = str(session_name or "").strip()
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        raise ValueError("A valid Test session name is required.")
    for raw_root in _session_roots(folder_path):
        if raw_root.is_symlink():
            continue
        root = raw_root.resolve()
        session = (root / name).resolve()
        if session.parent != root:
            continue
        if session.is_dir() and not session.is_symlink() and (session / "test.json").is_file():
            payload = _read_status(session) or {}
            if _session_belongs_to_folder(folder_path, session, payload):
                return session
    raise FileNotFoundError("Test session does not exist for this Set: " + name)


def _new_session_directory(folder_path, model=None):
    selected_model = model or get_test_model()
    root = _workspace_sessions_root(folder_path)
    root.mkdir(parents=True, exist_ok=True)
    base = datetime.now().strftime("%Y-%m-%d_%H%M-") + selected_model.SESSION_SLUG
    candidate = root / base
    suffix = 2
    existing_names = {path.name for path in _session_directories(folder_path)}
    while candidate.exists() or candidate.name in existing_names:
        candidate = root / (base + "-" + str(suffix))
        suffix += 1
    candidate.mkdir()
    return candidate

def _status_path(session_directory):
    return Path(session_directory) / "test.json"


def _read_status(session_directory):
    path = _status_path(session_directory)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _session_status(session_directory):
    payload = _read_status(session_directory)
    if not payload:
        return None
    visible = dict(payload)
    visible["session"] = Path(session_directory).name
    if not visible.get("modelId"):
        visible["modelId"] = str(visible.get("model") or get_test_model().PROFILE_ID)
    if not visible.get("resultFolder"):
        visible["resultFolder"] = _session_result_folder(session_directory)
    _project_wildcard_fields(visible)
    return visible


def _session_status_from_payload(session_directory, payload):
    if not payload:
        return None
    visible = dict(payload)
    visible["session"] = Path(session_directory).name
    if not visible.get("modelId"):
        visible["modelId"] = str(visible.get("model") or get_test_model().PROFILE_ID)
    if not visible.get("resultFolder"):
        visible["resultFolder"] = _session_result_folder(session_directory)
    _project_wildcard_fields(visible)
    return visible


def _session_rating_map(session_directory):
    state = read_folder_state(Path(session_directory) / ".webcap_state.json")
    raw = state.get("ratings_by_media") if isinstance(state, dict) else {}
    if not isinstance(raw, dict):
        return {}
    ratings = {}
    for media_key, value in raw.items():
        try:
            rating = int(round(float(value)))
        except (TypeError, ValueError):
            continue
        if 1 <= rating <= 5:
            ratings[str(media_key)] = rating
    return ratings



def _rating_dimensions(folder_path):
    """Global presets and Set additions. IDs, not mutable labels, own saved scores."""
    global_items = app_config.load_config_from_disk().get("evaluation_rating_dimensions") or []
    state_path = _owning_set_directory(folder_path) / ".webcap_state.json"
    local_items = read_folder_state(state_path).get("evaluation_rating_dimensions") or []
    if not isinstance(local_items, list):
        raise ValueError("Set rating dimensions must be a list.")
    # A Set's existing dimension wins over a later global preset with
    # the same name. Do not strand historical Set-specific scores.
    local_labels = {str(item.get("label") or "").strip().casefold()
                    for item in local_items if isinstance(item, dict)}
    visible_globals = [item for item in global_items
                       if str(item.get("label") or "").strip().casefold() not in local_labels]
    seen_ids, seen_labels, merged = set(), set(), []
    for item in [*visible_globals, *local_items]:
        if not isinstance(item, dict):
            raise ValueError("Set rating dimension must be an object.")
        identifier = str(item.get("id") or "").strip()
        label = str(item.get("label") or "").strip()
        if not identifier or not label:
            raise ValueError("Set rating dimension requires an ID and label.")
        if identifier in seen_ids or label.casefold() in seen_labels:
            raise ValueError("Set and global rating dimensions overlap; rename the duplicate.")
        seen_ids.add(identifier)
        seen_labels.add(label.casefold())
        merged.append({"id": identifier, "label": label})
    return {"dimensions": merged, "globalDimensions": global_items, "setDimensions": local_items}


def add_rating_dimension(folder_path, label, scope):
    name = str(label or "").strip()
    if not name or len(name) > 80 or any(ord(ch) < 32 for ch in name) or name.casefold() == "overall":
        raise ValueError("Enter a dimension name of at most 80 characters other than Overall.")
    if scope not in ("set", "global"):
        raise ValueError("Rating dimension scope must be Set or global.")
    catalog = _rating_dimensions(folder_path)
    if any(item["label"].casefold() == name.casefold() for item in catalog["dimensions"]):
        raise ValueError("A rating dimension with that name already exists.")
    item = {"id": secrets.token_hex(8), "label": name}
    if scope == "global":
        saved = app_config.load_config_from_disk()
        saved["evaluation_rating_dimensions"] = catalog["globalDimensions"] + [item]
        app_config.save_config_to_disk(saved)
    else:
        add_set_rating_dimension(_owning_set_directory(folder_path) / ".webcap_state.json", item)
    return _rating_dimensions(folder_path)


def _session_dimension_rating_map(session_directory):
    raw = read_folder_state(Path(session_directory) / ".webcap_state.json").get("ratings_by_dimension") or {}
    if not isinstance(raw, dict):
        raise ValueError("Saved dimensional ratings must be an object.")
    collected = {}
    for media, dimensions in raw.items():
        if not isinstance(dimensions, dict):
            raise ValueError("Saved per-media dimensional ratings must be an object.")
        valid = {}
        for identifier, value in dimensions.items():
            try:
                rating = int(round(float(value)))
            except (ValueError, TypeError):
                continue
            if 1 <= rating <= 5:
                valid[str(identifier)] = rating
        if valid:
            collected[str(media)] = valid
    return collected


def _session_effective_rating_map(session_directory):
    """One equal-weight mean per rated preview; unchanged for legacy Overall-only media."""
    overall = _session_rating_map(session_directory)
    dimensions = _session_dimension_rating_map(session_directory)
    combined = {}
    for media in overall.keys() | dimensions.keys():
        values = ([overall[media]] if media in overall else []) + list(dimensions.get(media, {}).values())
        if values:
            combined[media] = sum(values) / len(values)
    return combined


def _result_media_file(result):
    if not isinstance(result, dict):
        return ""
    return str(result.get("mediaFile") or result.get("outputVideo") or "").strip()


def _with_session_ratings(session_directory, payload):
    if not payload:
        return payload
    visible = dict(payload)
    ratings = _session_rating_map(session_directory)
    dimension_ratings = _session_dimension_rating_map(session_directory)
    effective = _session_effective_rating_map(session_directory)
    results = visible.get("results") if isinstance(visible.get("results"), list) else []
    enriched = []
    for result in results:
        if not isinstance(result, dict):
            enriched.append(result)
            continue
        item = dict(result)
        output_name = _result_media_file(item)
        if output_name in ratings:
            item["rating"] = ratings[output_name]
        item["dimensionRatings"] = dimension_ratings.get(output_name, {})
        item["combinedRating"] = effective.get(output_name)
        enriched.append(item)
    visible["results"] = enriched
    return visible


def _session_vision_state(session_directory):
    state = read_folder_state(Path(session_directory) / ".webcap_state.json")
    vision = state.get("test_vision")
    return vision if isinstance(vision, dict) else {}


def _with_session_vision(session_directory, payload):
    if payload is None:
        return payload
    visible = dict(payload)
    visible["testVision"] = _session_vision_state(session_directory)
    return visible


def update_vision(folder_path, session_name, criteria):
    session = _session_directory(folder_path, session_name)
    media_name = criteria.get("mediaFile")
    assessment = criteria.get("assessment")
    ignored = criteria.get("ignoredGroups")
    disabled = criteria.get("disabledGroups")
    if media_name is None and disabled is None:
        raise ValueError("Test VL update needs a preview or session attribute selection.")
    if disabled is not None and (not isinstance(disabled, list) or any(not isinstance(v, str) for v in disabled)):
        raise ValueError("VL disabled groups must be an array of IDs.")
    if ignored is not None and (not isinstance(ignored, list) or any(not isinstance(v, str) for v in ignored)):
        raise ValueError("VL ignored groups must be an array of IDs.")
    if assessment is not None:
        if not isinstance(assessment, dict) or not isinstance(assessment.get("text"), str) or not isinstance(assessment.get("comparison"), list):
            raise ValueError("VL assessment requires response text and comparison rows.")
        if "modelId" in assessment and not isinstance(assessment["modelId"], str):
            raise ValueError("VL model ID must be text.")
        if any(not isinstance(row, dict) or not all(key in row for key in ("id", "result", "expectedText", "selectedText")) for row in assessment["comparison"]):
            raise ValueError("VL comparison has invalid rows.")
    if media_name is not None:
        media = resolve_result_media(folder_path, session_name, media_name)
        media_name = media.name
        results = (_read_status(session) or {}).get("results", [])
        if not any(_result_media_file(row) == media_name for row in results):
            raise ValueError("VL assessment media must belong to the Test session results.")
    if ignored is not None and assessment is None:
        previous = _session_vision_state(session).get("byMedia", {})
        if media_name not in previous:
            raise ValueError("Cannot update exclusions before a VL assessment exists.")
    vision = set_test_vision_assessment(
        session / ".webcap_state.json", media_key=media_name,
        assessment=assessment, ignored_groups=ignored, disabled_groups=disabled,
    )
    stored = _read_status(session) or {}
    model_id = str(stored.get("modelId") or stored.get("model") or get_test_model().PROFILE_ID)
    return {
        "operation": "test_vision_update",
        "session": session.name,
        "testVision": vision,
        "candidateVisionScores": _candidate_vision_scores(folder_path, model_id),
    }


def _test_auto_vl_question(groups):
    if not groups:
        return "Describe this image using only visible evidence, including distinctive details."
    prefix = ('Inspect the image and choose the best visible option for EVERY numbered attribute below. '
              'Respond with exactly one line per group, e.g. G1: 2. Use only the option number, '
              'or "unclear" if you cannot see it, or "none" if no option fits. '
              'If "(absent)" is an option, select its number when that attribute is absent. '
              'Do not assume any option is present; use only visible evidence.\n\n')
    return prefix + "\n".join(
        str(g["id"]) + " (" + str(g.get("label") or "") + "): " +
        "; ".join(str(i + 1) + "=" + str(option or "(absent)")
                  for i, option in enumerate(g.get("options") or []))
        for g in groups
    )


def _test_auto_vl_compare(answer, groups):
    lines = str(answer or "").splitlines()
    rows = []
    for group in groups:
        options = group.get("options") or []
        group_id = str(group["id"])
        matches = [re.sub(r"^\s*" + re.escape(group_id) + r"\s*[:=-]\s*", "", line, flags=re.I).strip()
                   for line in lines if re.match(r"^\s*" + re.escape(group_id) + r"\s*[:=-]\s*", line, flags=re.I)]
        observed = matches[0] if len(matches) == 1 else ""
        selected = int(observed) if observed.isdecimal() and 0 < int(observed) <= len(options) else None
        expected = group.get("expected")
        expected_text = "unresolved" if expected is None else (options[expected - 1] or "(absent)")
        selected_text = (options[selected - 1] or "(absent)") if selected is not None else (observed or "unclear")
        result = ("unclear" if expected is None else
                  ("match" if selected == expected else "mismatch") if selected is not None else
                  "mismatch" if re.fullmatch(r"none(?: of these)?", observed, flags=re.I) else "unclear")
        rows.append({"id": group_id, "label": group.get("label"), "expected": expected,
                     "selected": selected, "expectedText": expected_text,
                     "selectedText": selected_text, "result": result})
    return rows



def _queue_test_auto_vl(folder_path, session_name, media_file, model_override=None, raise_on_error=False):
    """Reuse the existing durable LLM lane for generation-time and requested Test VL."""
    from .llm_runner import enqueue as enqueue_llm, job_status

    session_dir = _session_directory(folder_path, session_name)
    try:
        # Admission and saved job identity are one critical section. Separate
        # browser tabs must never submit the same preview twice.
        with _status_lock:
            status = _read_status(session_dir) or {}
            if model_override is None and str(status.get("status") or "") in {"stopping", "stopped"}:
                return None
            model = str(model_override or status.get("autoVlModel") or "")
            if not model:
                return None
            jobs = status.get("autoVlJobs") or {}
            existing_id = str(jobs.get(media_file) or "")
            if existing_id:
                if model_override is None:
                    return existing_id
                try:
                    previous_state = str(job_status(existing_id).get("status") or "")
                except FileNotFoundError:
                    previous_state = "absent"
                if previous_state in {"queued", "backlog", "starting", "running", "stopping"}:
                    return existing_id
            if media_file in (_session_vision_state(session_dir).get("byMedia") or {}):
                return None
            visible = open_session(folder_path, session_name)
            groups = visible.get("wildcardEvaluationGroups") or []
            question = _test_auto_vl_question(groups)
            resolve_result_media(folder_path, session_name, media_file)
            # Media bytes are resolved by the existing LLM worker at execution.
            job = enqueue_llm(
                "caption", model,
                {"operation": "vision_question", "messages": [{"role": "user", "content": question}]},
                context={
                    "testAutoVl": True, "testFolder": _relative_set_folder(folder_path),
                    "testSession": session_name, "testMedia": media_file,
                    "testGroups": groups, "testQuestion": question, "testModel": model,
                }, label="Test Ask VL · " + session_name,
            )
            latest = _read_status(session_dir) or {}
            registered = dict(latest.get("autoVlJobs") or {})
            registered[media_file] = str(job["jobId"])
            latest["autoVlJobs"] = registered
            _atomic_write_json(_status_path(session_dir), latest)
            return str(job["jobId"])
    except Exception as exc:
        _logger.exception("Automatic Test VL submission failed for Session %s, media %s", session_name, media_file)
        with _status_lock:
            latest = _read_status(session_dir) or {}
            errors = list(latest.get("autoVlErrors") or [])
            errors.append(media_file + ": " + str(exc))
            latest["autoVlErrors"] = errors
            _atomic_write_json(_status_path(session_dir), latest)
        if raise_on_error:
            raise
        return None


def _cancel_test_auto_vl_jobs(session_directory):
    """Stop only the queued/running auto-VL work owned by this Test session."""
    from .llm_runner import action as llm_action

    status = _read_status(session_directory) or {}
    for job_id in set(str(value).strip() for value in (status.get("autoVlJobs") or {}).values()):
        if not job_id:
            continue
        try:
            llm_action("cancel_job", job_id=job_id)
        except FileNotFoundError:
            # Its transient receipt was already consumed.
            continue
        except Exception:
            # A cancellation failure should not turn a user-requested deletion
            # into an undeletable Test session; retain the diagnostic in logs.
            _logger.exception("Could not cancel Test Auto VL job %s for Session %s", job_id, Path(session_directory).name)


def _evaluation_items(folder_path):
    """All surviving saved previews, across sessions, without launching analysis."""
    for directory in _session_directories(folder_path):
        status = _read_status(directory) or {}
        if status.get("campaignStaging"):
            continue
        evidence = (_session_vision_state(directory).get("byMedia") or {})
        jobs = status.get("autoVlJobs") or {}
        seen = set()
        for result in status.get("results") or []:
            media = _result_media_file(result)
            if not media or media in seen:
                continue
            seen.add(media)
            try:
                resolve_result_media(folder_path, directory.name, media)
                available = True
            except (FileNotFoundError, ValueError):
                available = False
            saved = evidence.get(media)
            completed = isinstance(saved, dict) and isinstance(saved.get("text"), str)
            yield directory.name, media, available, completed, str(jobs.get(media) or "")


def evaluation_progress(folder_path):
    """Read-only evidence coverage, including active jobs in the existing LLM lane."""
    from .llm_runner import job_status
    counts = {"total": 0, "completed": 0, "queued": 0, "running": 0,
              "failed": 0, "stopped": 0, "unavailable": 0, "missing": 0}
    for session, media, available, completed, job_id in _evaluation_items(folder_path):
        if not available:
            counts["unavailable"] += 1
            continue
        counts["total"] += 1
        if completed:
            counts["completed"] += 1
            continue
        if not job_id:
            counts["missing"] += 1
            continue
        try:
            state = str(job_status(job_id).get("status") or "")
        except FileNotFoundError:
            state = "absent"
        if state in {"queued", "backlog", "starting"}:
            counts["queued"] += 1
        elif state in {"running", "stopping"}:
            counts["running"] += 1
        elif state in {"cancelled", "stopped"}:
            counts["stopped"] += 1
        elif state in {"failed", "interrupted", "completed"}:
            # Completed with no saved receipt is an evaluation failure.
            counts["failed"] += 1
        else:
            counts["missing"] += 1
    counts["remaining"] = counts["total"] - counts["completed"]
    counts["actionable"] = counts["missing"] + counts["failed"] + counts["stopped"]
    return counts


def evaluate_missing(folder_path, model):
    """Explicitly enqueue only missing/failed original VL assessments Set-wide."""
    from .llm_runner import job_status
    model = str(model or "").strip()
    if not model:
        raise ValueError("Select a Vision model before evaluating Test renders.")
    queued = 0
    for session, media, available, completed, job_id in _evaluation_items(folder_path):
        if not available or completed:
            continue
        if job_id:
            try:
                state = str(job_status(job_id).get("status") or "")
            except FileNotFoundError:
                state = "absent"
            if state in {"queued", "backlog", "starting", "running", "stopping"}:
                continue
        if _queue_test_auto_vl(folder_path, session, media, model_override=model, raise_on_error=True):
            queued += 1
    return {"submitted": queued, "evaluation": evaluation_progress(folder_path)}


def stop_missing_evaluation(folder_path):
    """Explicit stop limited to outstanding Test VL jobs for this Set."""
    from .llm_runner import cancel_job, job_status
    stopped = 0
    seen = set()
    for session, media, available, completed, job_id in _evaluation_items(folder_path):
        if completed or not job_id or job_id in seen:
            continue
        seen.add(job_id)
        try:
            state = str(job_status(job_id).get("status") or "")
        except FileNotFoundError:
            continue
        if state in {"queued", "backlog", "starting", "running"}:
            cancel_job(job_id)
            stopped += 1
    return {"stopped": stopped, "evaluation": evaluation_progress(folder_path)}


def complete_test_auto_vl(context, answer, elapsed_ms):
    """Apply an LLM receipt to existing session-owned test_vision evidence."""
    folder_path = app_config.safe_join_fs_root(str(context["testFolder"]))
    session = str(context["testSession"])
    media = str(context["testMedia"])
    current = _session_vision_state(_session_directory(folder_path, session))
    if media in (current.get("byMedia") or {}):
        return  # An explicit user assessment takes precedence over pending auto VL.
    update_vision(folder_path, session, {
        "mediaFile": media,
        "assessment": {
            "text": str(answer).strip() or "(empty response)",
            "question": str(context["testQuestion"]),
            "comparison": _test_auto_vl_compare(answer, context.get("testGroups") or []),
            "modelId": str(context["testModel"]),
            "elapsedMs": elapsed_ms,
        },
    })

def _saved_candidate_assessments(folder_path, model_id):
    model = get_test_model(model_id)
    totals = {}
    for candidate in _staged_loras_for_set(folder_path, model):
        payload = _staged_lora_provenance(candidate)
        assessment = payload.get("assessments")
        if isinstance(assessment, dict):
            totals[candidate.name] = assessment
    return totals


def _snapshot_session_assessments(folder_path, sessions):
    """Commit only aggregate contributions before discarding session files."""
    updates = {}
    for session in sessions:
        payload = _read_status(session) or {}
        model_id = str(payload.get("modelId") or payload.get("model") or get_test_model().PROFILE_ID)
        model = get_test_model(model_id)
        snapshot = [(session, payload)]
        ratings = _candidate_rating_scores(folder_path, model_id, session_snapshot=snapshot, include_saved=False)
        vision = _candidate_vision_scores(folder_path, model_id, session_snapshot=snapshot, include_saved=False)
        for name in set(ratings) | set(vision):
            staged = _test_directory(folder_path, model) / name
            if not staged.is_file() or staged.is_symlink():
                continue
            sidecar = staged.with_suffix(".webcap.json")
            if sidecar.is_symlink():
                raise RuntimeError("Candidate assessment sidecar is a symlink: " + sidecar.name)
            if not sidecar.is_file():
                _atomic_write_json(sidecar, {"version": 1, "assessments": {}})
            update = updates.setdefault(sidecar, {"manual": {"sum": 0, "count": 0}, "vision": {"matches": 0.0, "count": 0, "previews": 0}})
            if name in ratings:
                item = ratings[name]
                update["manual"]["sum"] += item["sum"]
                update["manual"]["count"] += item["count"]
            if name in vision:
                item = vision[name]
                for key in ("matches", "count", "previews"):
                    update["vision"][key] += item.get(key, 0)
    for sidecar, update in updates.items():
        payload = json.loads(sidecar.read_text(encoding="utf-8"))
        saved = payload.setdefault("assessments", {})
        for kind, contribution in update.items():
            existing = saved.setdefault(kind, {})
            for key, value in contribution.items():
                existing[key] = existing.get(key, 0) + value
        _atomic_write_json(sidecar, payload)


def reset_candidate_assessments(folder_path, model_id, candidate_name):
    model = get_test_model(model_id)
    name = Path(str(candidate_name or "")).name
    if name != candidate_name or not name.endswith(".safetensors"):
        raise ValueError("A staged Test candidate filename is required.")
    staged = {path.name: path for path in _staged_loras_for_set(folder_path, model)}
    if name not in staged:
        raise FileNotFoundError("Staged candidate not found.")
    sidecar = staged[name].with_suffix(".webcap.json")
    if not sidecar.is_file():
        raise FileNotFoundError("Candidate has no stored assessments.")
    payload = json.loads(sidecar.read_text(encoding="utf-8"))
    payload.pop("assessments", None)
    _atomic_write_json(sidecar, payload)
    return rating_summary(folder_path, model_id)


def _candidate_rating_scores(folder_path, model_id=None, session_snapshot=None, include_saved=True):
    selected_model_id = str(model_id or "").strip()
    default_model_id = get_test_model().PROFILE_ID
    totals = {}
    snapshots = session_snapshot if session_snapshot is not None else (
        (session, _read_status(session) or {}) for session in _session_directories(folder_path)
    )
    for session, payload in snapshots:
        session_model_id = str(payload.get("modelId") or payload.get("model") or default_model_id)
        if selected_model_id and session_model_id != selected_model_id:
            continue
        # A sweep rates LoRA/weight renditions, not the ordinary LoRA candidate.
        if payload.get("sweepWeights"):
            continue
        results = payload.get("results") if isinstance(payload.get("results"), list) else []
        ratings = _session_effective_rating_map(session)
        for result in results:
            if not isinstance(result, dict) or str(result.get("kind") or "") == "base":
                continue
            candidate_name = str(result.get("candidateFile") or result.get("sourceLoRA") or "").strip()
            output_name = _result_media_file(result)
            rating = ratings.get(output_name)
            if not candidate_name or rating is None:
                continue
            aggregate = totals.setdefault(candidate_name, {"sum": 0, "count": 0})
            aggregate["sum"] += rating
            aggregate["count"] += 1
    if include_saved:
        for name, assessment in _saved_candidate_assessments(folder_path, model_id or default_model_id).items():
            saved = assessment.get("manual")
            if isinstance(saved, dict) and saved.get("count", 0) > 0:
                item = totals.setdefault(name, {"sum": 0, "count": 0})
                item["sum"] += saved["sum"]
                item["count"] += saved["count"]
    return {
        name: {
            "average": round(values["sum"] / values["count"], 2),
            "sum": values["sum"],
            "count": values["count"],
        }
        for name, values in totals.items()
        if values["count"]
    }

def _test_vl_partial_credit(expected, observed):
    """Only nested, contiguous word phrases earn partial credit."""
    import re

    a = re.findall(r"[a-z0-9]+", str(expected or "").lower())
    b = re.findall(r"[a-z0-9]+", str(observed or "").lower())
    if not a or not b or a == ["absent"] or b == ["absent"]:
        return 0.0
    if {"no", "not", "without"}.intersection(a + b):
        return 0.0
    shorter, longer = (a, b) if len(a) < len(b) else (b, a)
    if len(shorter) == len(longer):
        return 0.0
    if any(longer[i:i + len(shorter)] == shorter for i in range(len(longer) - len(shorter) + 1)):
        return len(shorter) / len(longer)
    return 0.0



_VL_COLOR_NAMES = frozenset(
    "black white gray grey silver red burgundy maroon orange yellow gold green olive lime "
    "blue cyan teal turquoise navy purple violet lavender magenta pink peach coral mauve "
    "brown tan beige cream".split()
).union({
    "light blue", "sky blue", "dark blue", "navy blue", "royal blue",
    "dark green", "forest green", "olive green", "lime green", "light pink", "hot pink",
})
_VL_NEAR_COLORS = (
    ("peach", "coral"), ("coral", "pink"), ("blue", "cyan"), ("cyan", "teal"),
    ("teal", "turquoise"), ("light blue", "sky blue"), ("light blue", "cyan"),
    ("purple", "violet"), ("purple", "mauve"), ("red", "burgundy"), ("burgundy", "maroon"),
)


def _test_vl_color_weight(expected, observed):
    return 0.5 if any(str(value or "").strip().lower() in _VL_COLOR_NAMES
                      for value in (expected, observed)) else 1.0


def _test_vl_near_color(expected, observed):
    a, b = str(expected or "").strip().lower(), str(observed or "").strip().lower()
    return a != b and any((a == left and b == right) or (a == right and b == left)
                          for left, right in _VL_NEAR_COLORS)


def _candidate_vision_scores(folder_path, model_id=None, session_snapshot=None, include_saved=True):
    """Aggregate saved VL agreements across sessions, like manual candidate ratings."""
    selected_model_id = str(model_id or "").strip()
    default_model_id = get_test_model().PROFILE_ID
    totals = {}
    snapshots = session_snapshot if session_snapshot is not None else (
        (session, _read_status(session) or {}) for session in _session_directories(folder_path)
    )
    for session, payload in snapshots:
        session_model_id = str(payload.get("modelId") or payload.get("model") or default_model_id)
        if selected_model_id and session_model_id != selected_model_id:
            continue
        # A weight sweep measures individual LoRA/weight renditions, not the staged candidate.
        if payload.get("sweepWeights"):
            continue
        vision = _session_vision_state(session)
        by_media = vision.get("byMedia") if isinstance(vision.get("byMedia"), dict) else {}
        disabled = set(vision.get("disabledGroups") or [])
        results = payload.get("results") if isinstance(payload.get("results"), list) else []
        for result in results:
            if not isinstance(result, dict) or str(result.get("kind") or "") == "base":
                continue
            candidate = str(result.get("candidateFile") or result.get("sourceLoRA") or "").strip()
            entry = by_media.get(_result_media_file(result))
            if not candidate or not isinstance(entry, dict):
                continue
            comparison = entry.get("comparison")
            if not isinstance(comparison, list):
                continue
            ignored = set(entry.get("ignoredGroups") or [])
            matches = 0
            counted = 0
            for group in comparison:
                if not isinstance(group, dict) or group.get("id") in disabled or group.get("id") in ignored:
                    continue
                if group.get("result") not in ("match", "mismatch"):
                    continue
                expected, observed = group.get("expectedText"), group.get("selectedText")
                weight = _test_vl_color_weight(expected, observed)
                counted += weight
                if group["result"] == "match":
                    matches += weight
                else:
                    credit = _test_vl_partial_credit(expected, observed)
                    if not credit and _test_vl_near_color(expected, observed):
                        credit = 0.5
                    matches += weight * credit
            if not counted:
                continue
            total = totals.setdefault(candidate, {"matches": 0, "count": 0, "previews": 0})
            total["matches"] += matches
            total["count"] += counted
            total["previews"] += 1
    if include_saved:
        for name, assessment in _saved_candidate_assessments(folder_path, model_id or default_model_id).items():
            saved = assessment.get("vision")
            if isinstance(saved, dict) and saved.get("count", 0) > 0:
                item = totals.setdefault(name, {"matches": 0.0, "count": 0, "previews": 0})
                for key in ("matches", "count", "previews"):
                    item[key] += saved.get(key, 0)
    return totals


def _mark_session_interrupted(session_directory, message="Test Generations session was interrupted by a WebCap restart."):
    status = _read_status(session_directory) or {}
    if status.get("status") not in ("running", "stopping"):
        return _session_status(session_directory)
    status["status"] = "interrupted"
    status["current"] = ""
    status["error"] = str(message or "Test run was interrupted.")
    _atomic_write_json(_status_path(session_directory), status)
    return _session_status(session_directory)


def open_session(folder_path, session_name):
    session = _session_directory(folder_path, session_name)
    return _with_session_vision(session, _with_session_ratings(session, _visible_session_status(folder_path, session)))


def resolve_result_media(folder_path, session_name, media_name):
    session = _session_directory(folder_path, session_name)
    name = str(media_name or "").strip()
    if not name or name in (".", "..") or Path(name).name != name:
        raise ValueError("A valid Test result media filename is required.")
    media = session / name
    if media.is_symlink() or not media.is_file():
        raise FileNotFoundError("Test result media does not exist: " + name)
    return media


def tag_result(folder_path, session_name, media_name, tags):
    """Save browsing labels on the owning Test session, never caption annotations."""
    session = _session_directory(folder_path, session_name)
    media = resolve_result_media(folder_path, session_name, media_name)
    normalized = set_media_curation_tags(session / ".webcap_state.json", media.name, tags)
    return {"session": session.name, "mediaFile": media.name, "tags": normalized}


def rate_result(folder_path, session_name, media_name, rating, dimension_id="overall"):
    session = _session_directory(folder_path, session_name)
    media = resolve_result_media(folder_path, session_name, media_name)
    dimension = str(dimension_id or "overall").strip()
    if dimension == "overall":
        value = set_media_rating(session / ".webcap_state.json", media.name, rating)
    else:
        catalog = _rating_dimensions(folder_path)
        if not any(item["id"] == dimension for item in catalog["dimensions"]):
            raise ValueError("Choose a saved rating dimension for this Set.")
        value = set_media_dimension_rating(session / ".webcap_state.json", media.name, dimension, rating)
    return {
        "operation": "test_rate_result",
        "session": session.name,
        "mediaFile": media.name,
        "dimensionId": dimension,
        "rating": value,
    }



def rating_summary(folder_path, model_id=None):
    return {
        "operation": "test_rating_summary",
        "candidateScores": _candidate_rating_scores(folder_path, model_id),
        "candidateVisionScores": _candidate_vision_scores(folder_path, model_id),
        "sessions": list_sessions(folder_path, model_id=model_id),
    }

def _session_result_path(session_directory, file_name):
    name = str(file_name or "").strip()
    if not name or name in (".", "..") or "/" in name or "\\" in name:
        raise ValueError("Test result filename is invalid.")
    path = Path(session_directory) / name
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise RuntimeError("Test result is not a regular file: " + name)
    return path


def _staged_lora_provenance(lora_file):
    sidecar = Path(lora_file).with_suffix(".webcap.json")
    try:
        payload = json.loads(sidecar.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _has_webcap_staged_provenance(lora_file, model, provenance=None):
    payload = provenance if provenance is not None else _staged_lora_provenance(lora_file)
    if payload.get("version") != 1:
        return False
    if str(payload.get("stage") or "").strip().lower() != str(model.STAGING_KEY or "").strip().lower():
        return False
    has_run_identity = bool(
        str(payload.get("sourceRunPath") or "").strip()
        and str(payload.get("sourceActionId") or "").strip()
    )
    if not has_run_identity and not str(payload.get("sourceJobId") or "").strip():
        return False
    if not str(payload.get("sourceFolder") or "").strip():
        return False
    if not str(payload.get("sourceFileName") or "").strip():
        return False
    try:
        return int(payload.get("sourceEpoch")) >= 0
    except (TypeError, ValueError):
        return False



def _staged_loras_for_set(folder_path, model):
    directory = _test_directory(folder_path, model)
    if not directory.is_dir():
        return []
    # The deterministic Test folder owns candidate membership. Provenance only
    # enriches run-aware metadata and actions; it is not an admission gate.
    return _lora_files(directory)


def _selected_lora_files_for_set(folder_path, model, selected_files=None, campaign_staging=""):
    available = {path.name: path for path in _staged_loras_for_set(folder_path, model)}
    if campaign_staging:
        if not re.fullmatch(r"epoch-finder-[a-f0-9]{12}", campaign_staging):
            raise ValueError("Invalid campaign staging directory.")
        directory = _test_directory(folder_path, model) / campaign_staging
        if directory.is_symlink() or not directory.is_dir():
            raise FileNotFoundError("Campaign staging directory is unavailable.")
        available = {campaign_staging + "/" + path.name: path for path in _lora_files(directory)}
    if selected_files is None:
        return sorted(available.values(), key=lambda path: path.name.lower())
    if not isinstance(selected_files, (list, tuple)):
        raise ValueError("Selected Test candidates must be a list of staged filenames.")

    selected = []
    seen = set()
    for value in selected_files:
        name = str(value or "").strip()
        if (
            not name
            or name in (".", "..")
            or ("\\" in name)
            or ("/" in name and (not campaign_staging or not name.startswith(campaign_staging + "/") or name.count("/") != 1))
            or not name.lower().endswith(".safetensors")
        ):
            raise ValueError("Selected Test candidates must be staged .safetensors filenames.")
        if name in seen:
            continue
        seen.add(name)
        if name not in available:
            raise ValueError("Selected Test candidate does not belong to the current Set: " + name)
        selected.append(available[name])

    if not selected:
        raise ValueError("Select at least one staged LoRA to test.")
    return sorted(selected, key=lambda path: path.name.lower())

def _staged_candidate_catalog(lora_files, model):
    """Build both Test candidate views using one sidecar read per LoRA.

    Training run lookup and selected-epoch lookup are reused per run, not
    repeated for every staged epoch. This cache exists only for this request.
    """
    runs = {}
    metadata = {}
    resolved_by_identity = {}
    selected_by_run = {}
    for lora_file in lora_files:
        provenance = _staged_lora_provenance(lora_file)
        if not _has_webcap_staged_provenance(lora_file, model, provenance):
            continue

        folder = str(provenance.get("sourceFolder") or "").strip()
        source_job_id = str(provenance.get("sourceJobId") or "").strip()
        epoch = int(provenance.get("sourceEpoch"))
        stage = str(provenance.get("stage") or "").strip().lower()
        run_name = str(provenance.get("sourceRunName") or "").strip()
        run_sequence = str(provenance.get("sourceRunSequence") or "").strip()
        run_summary = provenance.get("runSummary") if isinstance(provenance.get("runSummary"), dict) else {}
        # Include every field used by current and legacy run lookup so that
        # different training runs are never collapsed into one cached result.
        identity = (
            folder, stage, str(provenance.get("sourceRunPath") or "").strip(),
            str(provenance.get("sourceActionId") or "").strip(),
            source_job_id, run_name, run_sequence,
        )
        if identity not in resolved_by_identity:
            try:
                run_dir, resolved_run = candidate_run_snapshot_from_provenance(provenance)
                resolved_by_identity[identity] = (str(run_dir), resolved_run)
            except (LookupError, FileNotFoundError, RuntimeError, ValueError, OSError):
                resolved_by_identity[identity] = None

        resolved = resolved_by_identity[identity]
        if resolved is None:
            job_id = source_job_id
            metadata_run_key = (folder, source_job_id)
            runs_key = source_job_id
        else:
            run_dir, resolved_run = resolved
            job_id = str(resolved_run.get("id") or source_job_id)
            metadata_run_key = run_dir
            runs_key = run_dir
            run_name = str(resolved_run.get("runName") or run_name)
            run_sequence = str(resolved_run.get("sequence") or run_sequence)
            run_summary = resolved_run.get("runSummary") if isinstance(resolved_run.get("runSummary"), dict) else run_summary

        if job_id:
            runs[runs_key] = {
                "jobId": job_id,
                "sourceJobId": source_job_id,
                "folder": folder,
                "runName": run_name,
                "runSequence": run_sequence,
                "runSummary": run_summary,
            }

        if metadata_run_key not in selected_by_run:
            try:
                selected_by_run[metadata_run_key] = candidate_selected_epoch_from_provenance(provenance)
            except (LookupError, FileNotFoundError, RuntimeError, ValueError, OSError):
                selected_by_run[metadata_run_key] = None
        selected = selected_by_run[metadata_run_key]
        metadata[lora_file.name] = {
            "jobId": job_id,
            "sourceJobId": source_job_id,
            "folder": folder,
            "epoch": epoch,
            "stage": stage,
            "sourceFileName": str(provenance.get("sourceFileName") or "").strip(),
            "trainingVariant": str(run_summary.get("trainingVariant") or "") if stage == "h3" else "",
            "selected": bool(selected and int(selected.get("epoch") or 0) == epoch),
            "selectedEpoch": selected,
            "modelProfile": provenance.get("modelProfile") if isinstance(provenance.get("modelProfile"), dict) else None,
        }
    return list(runs.values()), metadata


def _new_session_seed():
    return secrets.randbelow(2 ** 32)


def _result_paths(session_directory, lora_file, stem_override=None, extension=".mp4"):
    raw_stem = str(stem_override or lora_file.stem)
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", raw_stem).strip("._") or "result"
    suffix_text = str(extension or "").strip()
    if not suffix_text.startswith("."):
        suffix_text = "." + suffix_text
    media = Path(session_directory) / (stem + suffix_text)
    caption = Path(session_directory) / (stem + ".txt")
    suffix = 2
    while media.exists() or caption.exists():
        media = Path(session_directory) / (stem + "-" + str(suffix) + suffix_text)
        caption = Path(session_directory) / (stem + "-" + str(suffix) + ".txt")
        suffix += 1
    return media, caption

def _candidate_elapsed_ms(started_at):
    return max(0, int(round((time.monotonic() - started_at) * 1000)))


def _workflow_evidence(model, template, sampling_mode=None, workflow_file=None):
    canonical = json.dumps(
        template,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return {
        "workflowFile": workflow_file or model.template_path(sampling_mode).name,
        "workflowSha256": hashlib.sha256(canonical).hexdigest(),
    }


def supported_models():
    return {
        "operation": "test_models",
        "models": registered_test_models(),
    }



def prepare(folder_path, model_id=None):
    model = get_test_model(model_id)
    template = model.load_template()
    prompt_state = workspace_prompt(folder_path, model.PROFILE_ID)
    set_state = read_folder_state(_set_prompt_path(folder_path))
    campaign_settings = set_state.get("test_campaign_by_model") or {}
    if not isinstance(campaign_settings, dict):
        raise ValueError("Set Test workspace form settings are invalid.")
    try:
        loras = _staged_loras_for_set(folder_path, model)
    except ValueError:
        loras = []
    from .workflow_templates import mode_options
    modes = mode_options(model.PROFILE_ID)
    defaults = model.template_settings(template)
    defaults["seed"] = _new_session_seed()
    setting_options = {}
    prepare_warnings = []
    try:
        from . import inference_runtime
        setting_options = model.setting_options(template, inference_runtime.available_names)
    except (ConnectionError, RuntimeError) as exc:
        prepare_warnings.append(
            "Could not load optional Test setting choices from ComfyUI: " + str(exc)
        )
    candidate_runs, candidate_metadata = _staged_candidate_catalog(loras, model)
    from .checkpoint_ratings import by_checkpoint
    # One filesystem discovery/read pass serves rating scores, history and
    # latest-status selection. Live sessions still use authoritative sync.
    session_snapshot = [
        (session, _read_status(session) or {})
        for session in _session_directories(folder_path)
    ]
    visible_sessions = [
        (session, _visible_session_status(folder_path, session, stored=stored))
        for session, stored in session_snapshot
    ]
    candidate_scores = _candidate_rating_scores(folder_path, model.PROFILE_ID, session_snapshot=session_snapshot)
    return {
        "operation": "test_prepare",
        "modelId": model.PROFILE_ID,
        "modelLabel": str(model.profile["label"]),
        "mediaKind": model.MEDIA_KIND,
        "settings": list(model.settings) + (["samplingMode"] if "samplingMode" not in model.settings and len(modes) > 1 else []),
        "modes": modes,
        "settingOptions": setting_options,
        "warnings": prepare_warnings,
        "workspacePromptPresent": bool(prompt_state["present"]),
        "workspacePrompt": str(prompt_state["prompt"]),
        "campaignSettings": dict(campaign_settings.get(model.PROFILE_ID) or {}),
        "defaultPrompt": model.default_prompt(template),
        "defaults": defaults,
        "defaultStrength": float(defaults.get("strength", 1)),
        "aspectRatioOptions": list(getattr(model, "ASPECT_RATIO_OPTIONS", ())),
        "count": len(loras),
        "files": [path.name for path in loras],
        "removableFiles": [path.name for path in loras],
        "candidateRuns": candidate_runs,
        "candidateMetadata": candidate_metadata,
        "checkpointHumanRatings": by_checkpoint(candidate_metadata, candidate_scores),
        "candidateScores": candidate_scores,
        "candidateVisionScores": _candidate_vision_scores(folder_path, model.PROFILE_ID, session_snapshot=session_snapshot),
        "sessions": list_sessions(folder_path, model_id=model.PROFILE_ID, visible_snapshot=visible_sessions),
        "latest": status(folder_path, model_id=model.PROFILE_ID, visible_snapshot=visible_sessions),
    }

def handle_request(folder_path, mode, selection_criteria=None):
    operation = str(mode or "").strip().lower()
    if operation == "test_prepare":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return prepare(folder_path, model_id=criteria.get("modelId"))
    if operation == "test_save_workspace_prompt":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        saved = save_workspace_prompt(folder_path, criteria.get("modelId"), criteria.get("prompt"))
        return {
            "operation": "test_save_workspace_prompt",
            **saved,
        }
    if operation == "test_save_campaign_settings":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return {"operation": operation, "settings": set_test_campaign_settings(
            _set_prompt_path(folder_path), get_test_model(criteria.get("modelId")).PROFILE_ID,
            criteria.get("settings"))}
    if operation == "test_status":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return status(folder_path, model_id=criteria.get("modelId"))
    if operation == "test_sessions":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return {"operation": "test_sessions", "sessions": list_sessions(folder_path, model_id=criteria.get("modelId"))}
    if operation == "test_queue":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return queued_jobs(folder_path, model_id=criteria.get("modelId"))
    if operation == "test_queue_cancel":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return cancel_queued(folder_path, criteria.get("jobId"))
    if operation == "test_queue_clear":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return clear_queued(folder_path, model_id=criteria.get("modelId"))
    if operation == "test_open_session":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return open_session(folder_path, criteria.get("session"))
    if operation == "test_delete_session":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return delete_session(folder_path, criteria.get("session"))
    if operation == "test_clear_sessions":
        deleted = clear_sessions(folder_path)
        return {
            "operation": "test_clear_sessions",
            "deleted": deleted,
            "sessions": [],
            "latest": _latest_status(folder_path),
        }
    if operation == "test_reset_candidate_assessments":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return reset_candidate_assessments(folder_path, criteria.get("modelId"), criteria.get("candidateFile"))
    if operation == "test_rating_summary":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return rating_summary(folder_path, model_id=criteria.get("modelId"))
    if operation == "test_evaluation_progress":
        return {"operation": operation, "evaluation": evaluation_progress(folder_path)}
    if operation == "test_evaluate_missing":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return {"operation": operation, **evaluate_missing(folder_path, criteria.get("model"))}
    if operation == "test_evaluation_stop":
        return {"operation": operation, **stop_missing_evaluation(folder_path)}
    if operation == "test_vision_update":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return update_vision(folder_path, criteria.get("session"), criteria)
    if operation == "test_rating_dimensions":
        return _rating_dimensions(folder_path)
    if operation == "test_rating_dimension_add":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return add_rating_dimension(folder_path, criteria.get("label"), criteria.get("scope"))
    if operation == "test_rate_result":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return rate_result(
            folder_path,
            criteria.get("session"),
            criteria.get("mediaFile"),
            criteria.get("rating"),
            criteria.get("dimensionId", "overall"),
        )
    if operation == "test_stop":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return stop(folder_path, session_name=criteria.get("session"))
    if operation == "test_remove_candidate":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        return remove_candidate(
            folder_path,
            criteria.get("fileName"),
            session_name=criteria.get("session"),
            model_id=criteria.get("modelId"),
            cancel_active=criteria.get("cancelActive") is True,
        )
    if operation == "test_enqueue":
        criteria = selection_criteria if isinstance(selection_criteria, dict) else {}
        save_workspace_prompt(folder_path, criteria.get("modelId"), criteria.get("prompt"))
        if int(criteria.get("repeat") or 1) != 1 or criteria.get("autoVl"):
            return enqueue_repeated(folder_path, criteria)
        return enqueue(
            folder_path,
            criteria.get("prompt"),
            settings=criteria.get("settings"),
            aspect_ratio=criteria.get("aspectRatio"),
            megapixels=criteria.get("megapixels"),
            duration=criteria.get("duration"),
            seed=criteria.get("seed"),
            name=criteria.get("name"),
            selected_files=criteria.get("selectedFiles"),
            candidate_strengths=criteria.get("candidateStrengths"),
            sweep_weights=criteria.get("sweepWeights"),
            include_base=criteria.get("includeBase"),
            model_id=criteria.get("modelId"),
            wildcard_dimensions=criteria.get("wildcardDimensions"),
            variation_group_index=criteria.get("variationGroupIndex"),
        )
    raise ValueError("Unsupported Test Generations operation: " + operation)

# Shared inference migration -------------------------------------------------


SHARED_EXECUTION_LANE = "inference"


def _normalize_wildcard_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _consume_wildcard_fragment(text, position, fragment):
    fragment = _normalize_wildcard_text(fragment)
    while position < len(text) and text[position].isspace():
        position += 1
    if fragment:
        if not text.startswith(fragment, position):
            return None
        position += len(fragment)
    while position < len(text) and text[position].isspace():
        position += 1
    return position


def _parse_wildcard_nodes(source):
    text = str(source or "")

    def parse_sequence(position, stop_chars=None):
        stop_chars = stop_chars or set()
        nodes = []
        literal_start = position

        while position < len(text):
            char = text[position]
            if char in stop_chars:
                if literal_start < position:
                    nodes.append(("literal", text[literal_start:position]))
                return nodes, position

            if char == "{":
                try:
                    options, next_position = parse_group(position)
                except ValueError:
                    # An unmatched opening brace is literal text. A later valid
                    # group can still contribute to the session summary.
                    position += 1
                    continue
                if literal_start < position:
                    nodes.append(("literal", text[literal_start:position]))
                nodes.append(("group", options))
                position = next_position
                literal_start = position
                continue

            # Stray closing braces are literal too: summary extraction must
            # not discard unrelated valid wildcard groups.

            position += 1

        if literal_start < position:
            nodes.append(("literal", text[literal_start:position]))
        return nodes, position

    def parse_group(position):
        position += 1
        options = []
        while True:
            nodes, position = parse_sequence(position, {"|", "}"})
            options.append(nodes)
            if position >= len(text):
                raise ValueError("Unclosed wildcard group.")
            if text[position] == "|":
                position += 1
                continue
            return options, position + 1

    nodes, position = parse_sequence(0)
    if position != len(text):
        raise ValueError("Wildcard prompt could not be parsed.")
    return nodes


def _wildcard_nodes_have_group(nodes):
    return any(kind == "group" for kind, _value in nodes)


def _singleton_wildcard_literal(options):
    if len(options) != 1 or any(kind != "literal" for kind, _value in options[0]):
        return ""
    return "{" + "".join(value for _kind, value in options[0]) + "}"


def _match_wildcard_nodes(nodes, resolved, node_index=0, position=0):
    if node_index >= len(nodes):
        return position, []

    kind, value = nodes[node_index]
    if kind == "literal":
        next_position = _consume_wildcard_fragment(resolved, position, value)
        if next_position is None:
            return None
        return _match_wildcard_nodes(nodes, resolved, node_index + 1, next_position)

    for option in value:
        option_match = _match_wildcard_nodes(option, resolved, 0, position)
        if option_match is None:
            continue
        option_position, nested_values = option_match
        tail_match = _match_wildcard_nodes(nodes, resolved, node_index + 1, option_position)
        if tail_match is None:
            continue

        tail_position, tail_values = tail_match
        selected_text = _normalize_wildcard_text(resolved[position:option_position])
        if _wildcard_nodes_have_group(option) and nested_values:
            selected_values = nested_values
        else:
            selected_values = [selected_text] if selected_text else []
        return tail_position, selected_values + tail_values

    singleton = _singleton_wildcard_literal(value)
    if singleton:
        # Impact Wildcards can leave one-choice braces verbatim. They are not
        # a resolved selection, but must not invalidate surrounding choices.
        end = _consume_wildcard_fragment(resolved, position, singleton)
        if end is not None:
            tail = _match_wildcard_nodes(nodes, resolved, node_index + 1, end)
            if tail is not None:
                return tail
    return None


def _strip_wildcard_comments(text):
    text = re.sub(r"(?m)^[ \t]*#[^\r\n]*(?:\r?\n|$)", " ", text)
    return re.sub(
        r"(?<!\S)#[^\r\n]*?(?:\.(?=\s+[A-Z])|(?=\r?\n)|$)",
        "",
        text,
    )


def _match_wildcard_source(source, resolved, matcher):
    # Treat comments as non-prompt content even if the resolver echoes them.
    # Try a cleaned resolved prompt as well as one where Impact removed them.
    candidate = _strip_wildcard_comments(source)
    resolved_candidates = [resolved]
    uncommented_resolved = _normalize_wildcard_text(_strip_wildcard_comments(resolved))
    if uncommented_resolved != resolved:
        resolved_candidates.insert(0, uncommented_resolved)
    nodes = _parse_wildcard_nodes(candidate)
    for text in resolved_candidates:
        matched = matcher(nodes, text)
        if matched is not None and matched[0] == len(text):
            return candidate, nodes, matched[1]
    return None


def _resolved_wildcard_values(source_prompt, resolved_prompt):
    source = str(source_prompt or "")
    resolved = _normalize_wildcard_text(resolved_prompt)
    if "{" not in source:
        return []

    matched = _match_wildcard_source(source, resolved, _match_wildcard_nodes)
    if matched is not None:
        return matched[2]
    return [selection for selection in _recover_wildcard_selections(source, resolved)[2] if selection]


_WILDCARD_SUMMARY_LOW_TERMS = {
    "view", "shot", "camera", "angle", "perspective", "lighting",
    "background", "setting", "scene", "breast", "breasts", "body",
    "physique", "music", "beat", "audio", "sound", "woman", "man",
    "person", "people",
}
_WILDCARD_SUMMARY_MID_TERMS = {
    "hair", "skin", "eye", "eyes", "face", "smile", "freckles",
    "glasses", "clothing", "outfit", "shirt", "dress", "skirt",
    "pants", "trousers", "jacket", "coat", "top", "bottom", "trim",
    "bikini", "swimsuit", "shoe", "shoes",
}
_WILDCARD_SUMMARY_PLACE_TERMS = {
    "bedroom", "beach", "pool", "apartment", "studio", "room", "street",
    "forest", "city", "park", "kitchen", "bathroom", "office", "outdoors",
    "outdoor", "indoors", "indoor",
}
_WILDCARD_SUMMARY_ACTION_PREFIXES = (
    "standing", "sitting", "kneeling", "walking", "running", "rotating",
    "stretching", "holding", "looking", "posing", "lying", "dancing",
    "turning", "leaning", "arching", "slowly", "raising", "lowering",
)
_WILDCARD_SUMMARY_GENERIC_SET_TERMS = {
    "set", "dataset", "training", "train", "images", "image",
    "videos", "video", "data", "test",
}


def _match_top_level_wildcard_selections(nodes, resolved, node_index=0, position=0):
    if node_index >= len(nodes):
        return position, []

    kind, value = nodes[node_index]
    if kind == "literal":
        next_position = _consume_wildcard_fragment(resolved, position, value)
        if next_position is None:
            return None
        return _match_top_level_wildcard_selections(
            nodes,
            resolved,
            node_index + 1,
            next_position,
        )

    for option in value:
        option_match = _match_wildcard_nodes(option, resolved, 0, position)
        if option_match is None:
            continue
        option_position, _nested_values = option_match
        tail_match = _match_top_level_wildcard_selections(
            nodes,
            resolved,
            node_index + 1,
            option_position,
        )
        if tail_match is None:
            continue
        tail_position, tail_values = tail_match
        selected_text = _normalize_wildcard_text(resolved[position:option_position])
        return tail_position, [selected_text] + tail_values

    singleton = _singleton_wildcard_literal(value)
    if singleton:
        end = _consume_wildcard_fragment(resolved, position, singleton)
        if end is not None:
            tail = _match_top_level_wildcard_selections(nodes, resolved, node_index + 1, end)
            if tail is not None:
                return tail[0], [""] + tail[1]
    return None


def _top_level_wildcard_spans(source):
    starts = []
    spans = []
    for index, char in enumerate(str(source or "")):
        if char == "{":
            starts.append(index)
        elif char == "}" and starts:
            spans.append((starts.pop(), index + 1))
    # Ignore unmatched braces; prefer complete outer groups over nested ones.
    top_level = []
    for span in sorted(spans):
        if not top_level or span[0] >= top_level[-1][1]:
            top_level.append(span)
    return top_level


def _wildcard_neighbor_literal(nodes, node_index, direction):
    index = node_index + direction
    while 0 <= index < len(nodes):
        kind, value = nodes[index]
        if kind == "literal":
            text = _normalize_wildcard_text(value)
            if text:
                return text
        index += direction
    return ""


def _recover_wildcard_selections(source, resolved):
    """Recover only choices unambiguously anchored in the resolved prompt.

    The normal whole-prompt matcher takes precedence. This local fallback never
    guesses a value for an empty, nested or ambiguous group.
    """
    source = _strip_wildcard_comments(str(source or ""))
    resolved = _normalize_wildcard_text(_strip_wildcard_comments(resolved))
    nodes = _parse_wildcard_nodes(source)
    selections = []
    for index, (kind, options) in enumerate(nodes):
        if kind != "group":
            continue
        before = " ".join(_wildcard_neighbor_literal(nodes, index, -1).split()[-2:])
        after = " ".join(_wildcard_neighbor_literal(nodes, index, 1).split()[:2])
        matches = []
        for option in options:
            if any(option_kind != "literal" for option_kind, _ in option):
                continue
            choice = _normalize_wildcard_text("".join(value for _, value in option))
            if not choice:
                continue
            token = r"(?<!\w)" + re.escape(choice) + r"(?!\w)"
            # Prefer the source's left context. Finding an option elsewhere
            # beside the right context is not proof it was selected here.
            if before:
                prefix = re.escape(before) + r"\s*" + token
                if after and re.search(prefix + r"\s*" + re.escape(after), resolved):
                    matches.append((3, choice))
                elif re.search(prefix, resolved):
                    matches.append((2, choice))
            elif after:
                # With no left context, the first group must match the start.
                if re.search(r"^" + token + r"\s*" + re.escape(after), resolved):
                    matches.append((1, choice))
            elif resolved == choice:
                matches.append((1, choice))
        if matches:
            strongest = max(score for score, _choice in matches)
            choices = {choice for score, choice in matches if score == strongest}
            selections.append(next(iter(choices)) if len(choices) == 1 else "")
        else:
            selections.append("")
    return source, nodes, selections


def _wildcard_summary_suffix(after_literal):
    raw = str(after_literal or "").lstrip()
    if not raw or raw[0] in ",;:":
        return ""
    text = _normalize_wildcard_text(raw)
    candidate = re.split(
        r"[,.;:!?]|\b(?:and|with|while|who|which|that|she|he|they|is|are|was|were)\b",
        text,
        maxsplit=1,
        flags=re.IGNORECASE,
    )[0]
    words = _normalize_wildcard_text(candidate).split()
    return " ".join(words[:4])


def _clean_wildcard_summary_selection(value):
    text = _normalize_wildcard_text(value).strip(" ,.;:")
    text = re.sub(r"^(?:with|in|on|at)\s+", "", text, flags=re.IGNORECASE)
    text = re.sub(r"^(?:a|an|the)\s+", "", text, flags=re.IGNORECASE)
    return text


def _wildcard_set_concept(owner_folder):
    name = Path(str(owner_folder or "").replace("\\", "/")).name
    name = re.sub(r"[_-]+", " ", name).casefold()
    terms = [
        term for term in re.findall(r"[a-z0-9]+", name)
        if len(term) > 2 and term not in _WILDCARD_SUMMARY_GENERIC_SET_TERMS
    ]
    return " ".join(terms), terms


def _wildcard_summary_semantic_base(item):
    before_words = _normalize_wildcard_text(item.get("before")).split()
    after_words = _normalize_wildcard_text(item.get("after")).split()
    context = " ".join([
        str(item.get("phrase") or ""),
        " ".join(before_words[-3:]),
        " ".join(after_words[:4]),
        str(item.get("groupSource") or ""),
    ]).casefold()
    words = set(re.findall(r"[a-z-]+", context))

    if words.intersection(_WILDCARD_SUMMARY_LOW_TERMS):
        score = 0
    elif words.intersection(_WILDCARD_SUMMARY_MID_TERMS):
        score = 30
    else:
        score = 50

    raw = _normalize_wildcard_text(item.get("raw")).casefold()
    if words.intersection(_WILDCARD_SUMMARY_PLACE_TERMS):
        score = min(score, 0)
    if raw.startswith(_WILDCARD_SUMMARY_ACTION_PREFIXES):
        score = min(score, 0)
    return score


def _wildcard_summary_score(item, source_prompt, owner_folder):
    score = _wildcard_summary_semantic_base(item)
    concept, concept_terms = _wildcard_set_concept(owner_folder)
    source = str(source_prompt or "").casefold()
    concept_positions = []

    if concept:
        position = source.find(concept)
        if position >= 0:
            concept_positions.append(position)
    if not concept_positions:
        for term in concept_terms:
            position = source.find(term)
            if position >= 0:
                concept_positions.append(position)

    bonus = 0
    if concept_positions:
        start, end = item.get("span") or (0, 0)
        distance = min(
            0 if start <= position <= end else min(abs(start - position), abs(end - position))
            for position in concept_positions
        )
        if distance <= 80:
            bonus = 70
        elif distance <= 160:
            bonus = 55
        elif distance <= 260:
            bonus = 35
        elif distance <= 400:
            bonus = 15

    phrase = str(item.get("phrase") or "").casefold()
    if concept and concept in phrase:
        bonus = max(bonus, 80)
    elif concept_terms:
        matched_terms = sum(1 for term in concept_terms if term in phrase)
        required_terms = max(1, min(2, len(concept_terms)))
        if matched_terms >= required_terms:
            bonus = max(bonus, 70)

    return score + bonus


def _wildcard_summary_items(source_prompt, resolved_prompt):
    source = str(source_prompt or "")
    resolved = _normalize_wildcard_text(resolved_prompt)
    if "{" not in source:
        return []

    matched = _match_wildcard_source(source, resolved, _match_top_level_wildcard_selections)
    source, nodes, selections = (
        matched if matched is not None else _recover_wildcard_selections(source, resolved)
    )

    spans = _top_level_wildcard_spans(source)
    group_nodes = [
        (node_index, value)
        for node_index, (kind, value) in enumerate(nodes)
        if kind == "group"
    ]
    if len(spans) != len(group_nodes) or len(selections) != len(group_nodes):
        return []

    items = []
    for group_index, ((node_index, _group), selected) in enumerate(zip(group_nodes, selections)):
        if not selected:
            continue
        before = _wildcard_neighbor_literal(nodes, node_index, -1)
        after = _wildcard_neighbor_literal(nodes, node_index, 1)
        suffix = _wildcard_summary_suffix(after)
        phrase = _clean_wildcard_summary_selection(selected)
        if phrase and suffix and suffix.casefold() not in phrase.casefold():
            phrase = phrase + " " + suffix
        if not phrase:
            continue

        anchor = suffix or phrase.split()[-1]
        start, end = spans[group_index]
        items.append({
            "index": group_index,
            "raw": selected,
            "phrase": phrase,
            "anchor": anchor,
            "before": before,
            "after": after,
            "span": (start, end),
            "groupSource": source[start:end],
        })
    return items


def _resolved_wildcard_summary(source_prompt, resolved_prompt, owner_folder="", exclude_group_index=None):
    items = _wildcard_summary_items(source_prompt, resolved_prompt)
    if exclude_group_index is not None:
        items = [item for item in items if item["index"] != exclude_group_index]
    if not items:
        return []

    aggregates = []
    by_anchor = {}
    for item in items:
        anchor = str(item.get("anchor") or "").strip()
        key = anchor.casefold() if anchor else "group-" + str(item.get("index"))
        score = _wildcard_summary_score(item, source_prompt, owner_folder)
        aggregate = by_anchor.get(key)
        if aggregate is None:
            aggregate = {
                "anchor": anchor,
                "items": [],
                "score": score,
                "index": int(item.get("index") or 0),
            }
            by_anchor[key] = aggregate
            aggregates.append(aggregate)
        aggregate["items"].append(item)
        aggregate["score"] = max(int(aggregate.get("score") or 0), score)

    for aggregate in aggregates:
        group_items = aggregate["items"]
        anchor = str(aggregate.get("anchor") or "").strip()
        if len(group_items) == 1:
            aggregate["phrase"] = str(group_items[0].get("phrase") or "")
            continue

        components = []
        anchor_folded = anchor.casefold()
        for item in group_items:
            phrase = str(item.get("phrase") or "").strip()
            phrase_folded = phrase.casefold()
            suffix = " " + anchor_folded if anchor_folded else ""
            if anchor_folded and phrase_folded.endswith(suffix):
                component = phrase[:-(len(anchor) + 1)].strip()
            elif phrase_folded == anchor_folded:
                component = ""
            else:
                component = phrase
            if component and component.casefold() not in {value.casefold() for value in components}:
                components.append(component)
        aggregate["phrase"] = " ".join(components + ([anchor] if anchor else [])).strip()

    ranked = sorted(
        aggregates,
        key=lambda item: (-int(item.get("score") or 0), int(item.get("index") or 0)),
    )
    return [
        str(item.get("phrase") or "").strip()
        for item in ranked
        if str(item.get("phrase") or "").strip()
    ]


def _expand_wildcard_option(nodes):
    """Expand nested alternatives into visible choices for one top-level group."""
    phrases = [""]
    for kind, value in nodes:
        if kind == "literal":
            pieces = [value]
        else:
            pieces = [
                phrase
                for option in value
                for phrase in _expand_wildcard_option(option)
            ]
        phrases = [prefix + piece for prefix in phrases for piece in pieces]
    return phrases


def _wildcard_evaluation_groups(source_prompt, resolved_prompt):
    """Produce all choices, with the expected selection kept separate for local comparison."""
    source = _strip_wildcard_comments(str(source_prompt or ""))
    resolved = _normalize_wildcard_text(str(resolved_prompt or ""))
    if not source or "{" not in source:
        return []

    matched = _match_wildcard_source(source, resolved, _match_top_level_wildcard_selections)
    if matched is not None:
        source, nodes, selections = matched
    else:
        source, nodes, selections = _recover_wildcard_selections(source, resolved)

    groups = []
    for node_index, (kind, alternatives) in enumerate(nodes):
        if kind != "group":
            continue
        options = []
        for alternative in alternatives:
            for text in _expand_wildcard_option(alternative):
                choice = _normalize_wildcard_text(text)
                if choice not in options:
                    options.append(choice)
        selected = selections[len(groups)] if len(selections) > len(groups) else ""
        # The recovery matcher cannot prove that an empty alternative was chosen.
        expected = options.index(selected) + 1 if selected in options and (selected or matched is not None) else None
        following = _wildcard_neighbor_literal(nodes, node_index, 1)
        label = _wildcard_summary_suffix(following)
        if not label:
            preceding = _wildcard_neighbor_literal(nodes, node_index, -1)
            label = " ".join(preceding.split()[-4:]).strip(" ,.;:")
        groups.append({
            "id": "G" + str(len(groups) + 1),
            "label": label or "attribute",
            "options": options,
            "expected": expected,
        })
    return groups


def resolve_test_wildcards(prompt, seed):
    """Choose actual wildcard values in WebCap; stable across equal test seeds."""
    source = _strip_wildcard_comments(str(prompt or ""))
    output, selections = [], []
    for kind, item in _parse_wildcard_nodes(source):
        if kind == "literal":
            output.append(item)
            continue
        options = [value for branch in item for value in _expand_wildcard_option(branch)]
        if not options:
            raise ValueError("Test wildcard has no options.")
        index = len(selections)
        digest = hashlib.sha256(
            (str(seed) + "\x00" + source + "\x00" + str(index)).encode("utf-8")
        ).digest()
        chosen = int.from_bytes(digest[:8], "big") % len(options)
        output.append(options[chosen])
        selections.append({"id": "G" + str(index + 1),
                           "option": _normalize_wildcard_text(options[chosen]),
                           "selected": chosen + 1})
    return "".join(output).strip(), selections


def _test_wildcard_dimensions(folder_path, prompt, dimensions):
    """Bind only exact source group/tag options; customized options remain valid."""
    if not dimensions:
        return []
    options = []
    for kind, item in _parse_wildcard_nodes(_strip_wildcard_comments(prompt)):
        if kind == "group":
            values = []
            for branch in item:
                for value in _expand_wildcard_option(branch):
                    normalized = _normalize_wildcard_text(value)
                    if normalized not in values:
                        values.append(normalized)
            options.append(values)
    if not isinstance(dimensions, list) or len(dimensions) != len(options):
        return []
    from .epoch_reference import reference_vocabulary
    vocabulary = {
        entry["group"]: {tag["term"] for tag in entry["terms"]}
        for entry in reference_vocabulary(_relative_set_folder(folder_path), None)
    } if any(isinstance(row, dict) and row.get("annotationGroup") for row in dimensions) else {}
    result = []
    for index, (row, choices) in enumerate(zip(dimensions, options)):
        if not isinstance(row, dict) or row.get("options") != choices:
            return []
        group = str(row.get("annotationGroup") or "").strip()
        if group and not set(choices).issubset(vocabulary.get(group, set())):
            group = ""
        result.append({"id": "G" + str(index + 1),
                       "label": str(row.get("label") or ("Attribute " + str(index + 1))),
                       "options": choices, "annotationGroup": group,
                       "role": str(row.get("role") or "")})
    return result


def _project_wildcard_fields(payload):
    visible = payload
    source = visible.get("sourcePrompt")
    resolved = visible.get("resolvedPrompt") or visible.get("prompt")
    visible["wildcardValues"] = _resolved_wildcard_values(source, resolved)
    # Each Test rendition may resolve different wildcard values (notably
    # exhaustive variations). Project them from its saved actual prompt, not
    # from the session-wide resolved prompt.
    results = visible.get("results")
    if isinstance(results, list):
        by_prompt = {str(resolved or ""): visible["wildcardValues"]}
        rendered_results = []
        for item in results:
            if not isinstance(item, dict) or not item.get("prompt") or isinstance(item.get("wildcardValues"), list):
                rendered_results.append(item)
                continue
            item_prompt = str(item["prompt"])
            if item_prompt not in by_prompt:
                by_prompt[item_prompt] = _resolved_wildcard_values(source, item_prompt)
            rendered_results.append({**item, "wildcardValues": list(by_prompt[item_prompt])})
        visible["results"] = rendered_results
    groups = _wildcard_evaluation_groups(source, resolved)
    dimensions = visible.get("wildcardDimensions") or []
    selections = visible.get("wildcardSelections") or []
    for index, group in enumerate(groups):
        if index < len(dimensions) and dimensions[index].get("options") == group["options"]:
            dimension = dimensions[index]
            group.update({key: dimension[key] for key in ("label", "annotationGroup", "role")
                          if dimension.get(key)})
        if index < len(selections) and selections[index].get("option") in group["options"]:
            group["expected"] = group["options"].index(selections[index]["option"]) + 1
    visible["wildcardEvaluationGroups"] = groups
    visible["wildcardSummary"] = _resolved_wildcard_summary(
        source, resolved, visible.get("ownerFolder"),
    )
    variations = visible.get("variationCases") or []
    if variations:
        # Exhaustive cases freeze every other top-level group. The separately
        # resolved session prompt is not the prompt submitted for these cases.
        case_prompt = variations[0]["prompt"]
        varied_index = visible["variationGroupIndex"]
        matched = _match_wildcard_source(
            str(source or ""), _normalize_wildcard_text(case_prompt),
            _match_top_level_wildcard_selections,
        )
        _, _, fixed_selections = (
            matched if matched is not None else _recover_wildcard_selections(source, case_prompt)
        )
        visible["fixedWildcardValues"] = [
            selection for index, selection in enumerate(fixed_selections)
            if index != varied_index and selection
        ]
        visible["fixedWildcardSummary"] = _resolved_wildcard_summary(
            source, case_prompt, visible.get("ownerFolder"),
            exclude_group_index=varied_index,
        )
    return visible


def _deterministic_variation_cases(prompt, group_index, seed):
    """Expand one flat wildcard group; freeze the other groups for every candidate."""
    nodes = _parse_wildcard_nodes(_strip_wildcard_comments(prompt))
    groups = [value for kind, value in nodes if kind == "group"]
    if group_index < 0 or group_index >= len(groups):
        raise ValueError("Selected variation group is no longer present in the prompt.")
    if any(_wildcard_nodes_have_group(option) for option in groups[group_index]):
        raise ValueError("Select a flat wildcard group for exhaustive variation.")
    resolved_groups = []
    for group in groups:
        options = list(dict.fromkeys(
            _normalize_wildcard_text(text)
            for option in group for text in _expand_wildcard_option(option)
        ))
        resolved_groups.append(options)
    selected = resolved_groups[group_index]
    if any(not option for option in selected):
        raise ValueError("Selected variation group options must be nonempty.")
    if len(selected) < 2:
        raise ValueError("Select a variation group with at least two distinct options.")
    if len(selected) > 32:
        raise ValueError("A single exhaustive variation group supports at most 32 options.")
    fixed = [
        options[int(hashlib.sha256(
            (str(seed) + ":" + str(index)).encode("utf-8")
        ).hexdigest()[:8], 16) % len(options)]
        for index, options in enumerate(resolved_groups)
    ]
    cases = []
    for chosen in selected:
        pieces = []
        index = 0
        for kind, value in nodes:
            if kind == "literal":
                pieces.append(value)
            else:
                pieces.append(chosen if index == group_index else fixed[index])
                index += 1
        cases.append({"label": chosen, "prompt": "".join(pieces)})
    return cases


def _new_inference_request(folder_path, prompt, settings=None, seed=None, name=None,
                           selected_files=None, candidate_strengths=None, include_base=True, model_id=None,
                           aspect_ratio=None, megapixels=None, duration=None, sweep_weights=None, campaign_staging="", variation_group_index=None):
    from . import inference_runtime

    model = get_test_model(model_id)
    prompt = str(prompt or "").strip()
    if not prompt:
        raise ValueError("A test prompt is required.")
    loras = _selected_lora_files_for_set(folder_path, model, selected_files=selected_files, campaign_staging=campaign_staging)
    strength_by_file = {}
    if candidate_strengths is not None:
        if not isinstance(candidate_strengths, dict):
            raise ValueError("Test candidate strengths must be an object keyed by staged filename.")
        for path in loras:
            raw_strength = candidate_strengths.get(path.name)
            if raw_strength is None:
                continue
            try:
                strength = float(raw_strength)
            except (TypeError, ValueError) as exc:
                raise ValueError("Test candidate strength must be numeric.") from exc
            if strength < -2 or strength > 2:
                raise ValueError("Test candidate strength must be between -2 and 2.")
            strength_by_file[path.name] = strength
    weights = None
    if sweep_weights is not None:
        if not isinstance(sweep_weights, list) or not sweep_weights:
            raise ValueError("Weight sweep requires a nonempty list of weights.")
        weights = []
        for item in sweep_weights:
            if isinstance(item, bool):
                raise ValueError("Sweep weights must be numeric.")
            try:
                value = float(item)
            except (TypeError, ValueError) as exc:
                raise ValueError("Sweep weights must be numeric.") from exc
            if not math.isfinite(value) or value < -2 or value > 2:
                raise ValueError("Sweep weights must be between -2 and 2.")
            if value in weights:
                raise ValueError("Weight sweep cannot contain duplicate weights.")
            weights.append(value)
        weights.sort()
    session_name = str(name or "").strip()
    if len(session_name) > 120:
        raise ValueError("Test session name must be 120 characters or fewer.")

    requested_settings = dict(settings) if isinstance(settings, dict) else {}
    legacy = {
        "aspectRatio": aspect_ratio,
        "megapixels": megapixels,
        "duration": duration,
        "seed": seed,
    }
    for key, value in legacy.items():
        if key not in requested_settings and value is not None:
            requested_settings[key] = value

    template = model.load_template(requested_settings.get("samplingMode"))
    normalized_settings = model.normalize_settings(template, _new_session_seed, requested_settings)

    resolved_prompt, selections = resolve_test_wildcards(prompt, normalized_settings["seed"])
    from .workflow_templates import workflow_snapshot
    request = {
        "modelId": model.PROFILE_ID,
        "mediaKind": model.MEDIA_KIND,
        "name": session_name,
        "sourcePrompt": prompt,
        "prompt": resolved_prompt,
        "wildcardSelections": selections,
        "settings": dict(normalized_settings),
        "workflow": copy.deepcopy(template),
        "workflowBindingsVersion": 3,
        **workflow_snapshot(template),
        "candidateStrengths": strength_by_file,
        "campaignStaging": campaign_staging,
    }
    if weights is not None:
        request["sweepWeights"] = weights
    if variation_group_index is not None:
        if isinstance(variation_group_index, bool) or not isinstance(variation_group_index, int):
            raise ValueError("Variation group must be a wildcard group index.")
        request["variationCases"] = _deterministic_variation_cases(
            prompt, variation_group_index, normalized_settings["seed"]
        )
        request["variationGroupIndex"] = variation_group_index
    request.update(_workflow_evidence(model, template, normalized_settings.get("samplingMode")))
    return request, loras, include_base is not False

def committed_inference_outcome(job):
    metadata = job.get("metadata") if isinstance(job, dict) and isinstance(job.get("metadata"), dict) else {}
    job_id = str(job.get("id") or "").strip() if isinstance(job, dict) else ""
    folder = str(metadata.get("folder") or "").strip()
    session_id = str(metadata.get("sessionId") or "").strip()
    if not job_id or not session_id:
        return None
    folder_path = app_config.safe_join_fs_root(folder) if folder else Path(app_config.FS_ROOT).resolve()
    try:
        session_directory = _session_directory(folder_path, session_id)
    except FileNotFoundError:
        return None
    status = _read_status(session_directory) or {}

    for result in status.get("results") if isinstance(status.get("results"), list) else []:
        if not isinstance(result, dict) or str(result.get("jobId") or "") != job_id:
            continue
        media_file = str(result.get("mediaFile") or "").strip()
        try:
            committed_media = _session_result_path(session_directory, media_file)
        except (ValueError, RuntimeError):
            committed_media = None
        if committed_media is None or not committed_media.is_file():
            continue
        return {
            "status": "completed",
            "result": {
                "status": "completed",
                "session": session_id,
                "mediaFile": media_file,
            },
            "error": "",
        }

    if job_id in {str(value) for value in (status.get("skippedJobIds") or [])}:
        return {
            "status": "completed",
            "result": {"status": "skipped", "session": session_id},
            "error": "",
        }

    if job_id in {str(value) for value in (status.get("cancelledJobIds") or [])}:
        return {
            "status": "cancelled",
            "result": {},
            "error": "",
        }

    for failure in status.get("failures") if isinstance(status.get("failures"), list) else []:
        if isinstance(failure, dict) and str(failure.get("jobId") or "") == job_id:
            return {
                "status": "failed",
                "result": {},
                "error": str(failure.get("error") or "Test generation failed."),
            }
    return None


def _set_session_cancel_marker(session_directory, job_id, present, reduce_total=False):
    if session_directory is None:
        return False
    job_id = str(job_id or "").strip()
    if not job_id:
        return False
    with _status_lock:
        status = _read_status(session_directory) or {}
        cancelled = set(str(value) for value in (status.get("cancelledJobIds") or []))
        changed = False
        if present and job_id not in cancelled:
            cancelled.add(job_id)
            if reduce_total:
                status["total"] = max(0, int(status.get("total") or 0) - 1)
            changed = True
        elif not present and job_id in cancelled:
            cancelled.remove(job_id)
            if reduce_total:
                status["total"] = int(status.get("total") or 0) + 1
            changed = True
        if changed:
            status["cancelledJobIds"] = sorted(cancelled)
            _atomic_write_json(_status_path(session_directory), status)
        return changed


def _cancel_shared_pending_job(job_id, session_directory=None, reduce_total=False):
    from .inference_runner import action as inference_action
    marked = _set_session_cancel_marker(
        session_directory,
        job_id,
        True,
        reduce_total=reduce_total,
    )
    try:
        return inference_action("cancel", job_id=str(job_id or "").strip())["job"]
    except Exception:
        if marked:
            _set_session_cancel_marker(
                session_directory,
                job_id,
                False,
                reduce_total=reduce_total,
            )
        raise


def _session_job_records(status, missing_job_ids=None):
    job_ids = status.get("inferenceJobs") if isinstance(status.get("inferenceJobs"), list) else []
    results = status.get("results") if isinstance(status.get("results"), list) else []
    failures = status.get("failures") if isinstance(status.get("failures"), list) else []
    terminal_job_ids = {
        str(item.get("jobId") or "")
        for item in results + failures
        if isinstance(item, dict) and str(item.get("jobId") or "").strip()
    }
    terminal_job_ids.update(
        str(value)
        for key in ("skippedJobIds", "cancelledJobIds")
        for value in (status.get(key) or [])
        if str(value or "").strip()
    )

    jobs = []
    known_jobs = execution_jobs_by_id(job_ids)
    for raw_job_id in job_ids:
        job_id = str(raw_job_id or "").strip()
        if not job_id:
            continue
        if job_id in known_jobs:
            jobs.append(known_jobs[job_id])
            continue
        try:
            jobs.append(execution_transient_receipt(job_id))
        except FileNotFoundError:
            if job_id not in terminal_job_ids and missing_job_ids is not None:
                missing_job_ids.append(job_id)
    return jobs


def _job_candidate_identity(job):
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    kind = str(metadata.get("candidateKind") or "")
    candidate_file = str(metadata.get("candidateFile") or "")
    label = "Base" if kind == "base" else (candidate_file or str(metadata.get("label") or ""))
    return kind, candidate_file, label


def _session_has_nonterminal_jobs(session_directory):
    status = _read_status(session_directory) or {}
    if status.get("deferredJobId") and not status.get("inferenceJobs"):
        try:
            return str(execution_get_job(status["deferredJobId"]).get("status") or "") in {
                "queued", "backlog", "starting", "running", "stopping"
            }
        except FileNotFoundError:
            # A swap to child jobs may be in progress; the Session still owns work.
            return True
    if not status.get("inferenceJobs"):
        return False
    return any(
        str(job.get("status") or "") in {"backlog", "queued", "starting", "running", "stopping"}
        for job in _session_job_records(status)
    )


def _session_candidate_has_nonterminal_job(status, candidate_name):
    if status.get("deferredJobId") and not status.get("inferenceJobs"):
        return any(
            str(candidate.get("fileName") or "") == candidate_name
            for candidate in (status.get("candidates") or [])
        )
    for job in _session_job_records(status):
        job_status = str(job.get("status") or "")
        if job_status not in {"backlog", "queued", "starting", "running", "stopping"}:
            continue
        _kind, candidate_file, _label = _job_candidate_identity(job)
        if candidate_file == candidate_name:
            return True
    return False


def _stop_removing_candidate_jobs(session_directory, status, candidate_name):
    """Cancel pending and stop active renditions of an explicitly rejected LoRA."""
    for job in _session_job_records(status):
        if _job_candidate_identity(job)[1] != candidate_name:
            continue
        job_id = str(job.get("id") or "")
        for _attempt in range(5):
            try:
                state = str(execution_get_job(job_id).get("status") or "")
            except FileNotFoundError:
                break
            if state in {"backlog", "queued"}:
                try:
                    _cancel_shared_pending_job(job_id, session_directory=session_directory, reduce_total=True)
                except ValueError as exc:
                    if "Only pending execution jobs can be cancelled." not in str(exc):
                        raise
                    continue
            elif state in {"starting", "running", "stopping"}:
                try:
                    execution_request_stop(job_id)
                except ValueError as exc:
                    if "Only active execution jobs can be stopped." not in str(exc):
                        raise
                    continue
            break
        else:
            raise RuntimeError("Test candidate job changed state repeatedly while stopping: " + job_id)


def _sync_inference_session(session_directory):
    with _status_lock:
        status = _read_status(session_directory) or {}
        if not isinstance(status.get("inferenceJobs"), list):
            return _session_status(session_directory)

        if status.get("deferredSession") and not status.get("inferenceJobs"):
            promise_id = str(status.get("deferredJobId") or "")
            try:
                promise = execution_get_job(promise_id) if promise_id else None
            except FileNotFoundError:
                promise = None
            if promise is not None and (promise.get("metadata") or {}).get("candidateKind") == "session":
                visible = dict(status)
                visible["status"] = "queued"
                visible["session"] = Path(session_directory).name
                visible["queued"] = int(status.get("total") or 0)
                visible["running"] = 0
                visible["queuePosition"] = int(promise.get("queuePosition") or 0)
                visible["resultFolder"] = visible.get("resultFolder") or _session_result_folder(session_directory)
                _project_wildcard_fields(visible)
                return visible
            # The atomic queue swap may have committed before the Session
            # status write. Recover its rendition IDs from queue metadata.
            from .inference_runner import EXECUTION_LANE
            snapshot = execution_lane_snapshot(EXECUTION_LANE, include_terminal=True)
            job_ids = [
                str(job.get("id") or "")
                for job in snapshot.get("jobs", [])
                if (job.get("metadata") or {}).get("client") == "test"
                and (job.get("metadata") or {}).get("candidateKind") in {"lora", "base"}
                and (job.get("metadata") or {}).get("sessionId") == Path(session_directory).name
                and (job.get("metadata") or {}).get("folder") == status.get("ownerFolder")
            ]
            if job_ids:
                status["inferenceJobs"] = job_ids
                status["deferredJobId"] = ""
                _atomic_write_json(_status_path(session_directory), status)
            elif promise_id:
                status["status"] = "stopped"
                status["deferredJobId"] = ""
                status["error"] = "Queued Test Session was cancelled before execution."
                _atomic_write_json(_status_path(session_directory), status)
                return _session_status_from_payload(session_directory, status)
            else:
                # A queued promise can finish empty when X eliminated all its
                # candidates. Finalize the persisted X removal, if any.
                if not status.get("pendingCandidateRemovals"):
                    return _session_status_from_payload(session_directory, status)

        missing_job_ids = []
        for candidate_name in status.get("pendingCandidateRemovals") or []:
            _stop_removing_candidate_jobs(session_directory, status, candidate_name)
        jobs = _session_job_records(status, missing_job_ids=missing_job_ids)
        results = status.get("results") if isinstance(status.get("results"), list) else []
        failures = status.get("failures") if isinstance(status.get("failures"), list) else []
        result_job_ids = {
            str(item.get("jobId") or "") for item in results if isinstance(item, dict)
        }
        failure_job_ids = {
            str(item.get("jobId") or "") for item in failures if isinstance(item, dict)
        }
        skipped_job_ids = set(str(value) for value in (status.get("skippedJobIds") or []))
        cancelled_job_ids = set(str(value) for value in (status.get("cancelledJobIds") or []))
        changed = False

        if missing_job_ids:
            missing = set(missing_job_ids)
            status["inferenceJobs"] = [
                str(job_id)
                for job_id in (status.get("inferenceJobs") or [])
                if str(job_id or "").strip() and str(job_id or "").strip() not in missing
            ]
            status["total"] = max(
                len(results) + len(failures),
                int(status.get("total") or 0) - len(missing),
            )
            changed = True
            _logger.warning(
                "Dropped %d stale Test inference job reference(s) from Session %s: %s",
                len(missing),
                Path(session_directory).name,
                ", ".join(sorted(missing)),
            )

        stopping_session = str(status.get("status") or "") in {"stopping", "stopped"}
        for job in jobs:
            job_id = str(job.get("id") or "")
            job_status = str(job.get("status") or "")
            if (
                job_status in {"failed", "interrupted"}
                and job_id not in result_job_ids
                and job_id not in failure_job_ids
            ):
                _kind, candidate_file, label = _job_candidate_identity(job)
                metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
                failure = {
                    "jobId": job_id,
                    "sourceLoRA": label or candidate_file or "Generation",
                    "kind": metadata.get("candidateKind"),
                    "candidateFile": candidate_file,
                    "variationIndex": metadata.get("variationIndex"),
                    "error": str(job.get("error") or "Test generation failed."),
                    "elapsedMs": 0,
                }
                if status.get("sweepWeights") and metadata.get("candidateStrength") is not None:
                    failure["strength"] = float(metadata["candidateStrength"])
                failures.append(failure)
                failure_job_ids.add(job_id)
                changed = True
            if (
                job_status in {"cancelled", "stopped"}
                and not stopping_session
                and job_id not in cancelled_job_ids
            ):
                cancelled_job_ids.add(job_id)
                status["total"] = max(0, int(status.get("total") or 0) - 1)
                changed = True

        if changed:
            status["failures"] = failures
            status["failed"] = len(failures)
            status["cancelledJobIds"] = sorted(cancelled_job_ids)
            status["skippedJobIds"] = sorted(skipped_job_ids)
            _atomic_write_json(_status_path(session_directory), status)

        # Finalize only after this candidate has no runnable child job.
        for candidate_name in list(status.get("pendingCandidateRemovals") or []):
            if _session_candidate_has_nonterminal_job(status, candidate_name):
                continue
            owner_folder = app_config.safe_join_fs_root(str(status.get("ownerFolder") or ""))
            _remove_candidate_from_session(
                owner_folder, Path(session_directory).name, candidate_name, return_status=False
            )
            model = get_test_model(status.get("modelId") or status.get("model"))
            candidate_file = _test_directory(owner_folder, model) / candidate_name
            sidecar = candidate_file.with_suffix(".webcap.json")
            if candidate_file.is_file():
                candidate_file.unlink()
            if sidecar.is_file():
                sidecar.unlink()
            status = _read_status(session_directory) or {}
            status["pendingCandidateRemovals"] = [
                item for item in (status.get("pendingCandidateRemovals") or [])
                if item != candidate_name
            ]
            _atomic_write_json(_status_path(session_directory), status)
        results = status.get("results") if isinstance(status.get("results"), list) else []
        failures = status.get("failures") if isinstance(status.get("failures"), list) else []

        active = next(
            (
                job for job in jobs
                if str(job.get("status") or "") in {"starting", "running", "stopping"}
            ),
            None,
        )
        pending = [job for job in jobs if str(job.get("status") or "") in {"backlog", "queued"}]
        queued = [job for job in pending if str(job.get("status") or "") == "queued"]
        completed = len(status.get("results") if isinstance(status.get("results"), list) else [])
        failed = len(status.get("failures") if isinstance(status.get("failures"), list) else [])
        visible = dict(status)
        visible["completed"] = completed
        visible["failed"] = failed
        visible["queued"] = len(pending)
        visible["running"] = 1 if active is not None else 0
        visible["session"] = Path(session_directory).name
        visible["resultFolder"] = visible.get("resultFolder") or _session_result_folder(session_directory)
        _project_wildcard_fields(visible)

        if active is not None:
            metadata = active.get("metadata") if isinstance(active.get("metadata"), dict) else {}
            details = active.get("details") if isinstance(active.get("details"), dict) else {}
            visible["status"] = "stopping" if stopping_session or str(active.get("status") or "") == "stopping" else "running"
            visible["current"] = str(metadata.get("label") or metadata.get("candidateFile") or "Generation")
            started_at = float(active.get("startedAt") or 0)
            visible["candidateStartedAt"] = int(started_at * 1000) if started_at else None
            visible["comfyJobId"] = str(details.get("providerJobId") or "")
            visible["comfyStatus"] = str(details.get("providerStatus") or "")
            visible["progress"] = copy.deepcopy(details.get("providerProgress") or {})
            return visible

        visible["current"] = ""
        visible["comfyJobId"] = ""
        visible["comfyStatus"] = ""
        visible["progress"] = {}
        visible["candidateStartedAt"] = None

        if stopping_session:
            # Do not publish a terminal Session while its children remain runnable.
            terminal_status = "stopping" if pending else "stopped"
        elif pending:
            # Backlog has no active provider work. A partially completed session
            # with only backlogged children must not masquerade as running after
            # restart or while it is waiting behind Training.
            terminal_status = "running" if queued and (completed or failed) else "queued"
        else:
            terminal_status = "complete"

        visible["status"] = terminal_status
        if terminal_status in {"complete", "stopped"} and str(status.get("status") or "") != terminal_status:
            status["status"] = terminal_status
            status["current"] = ""
            status["completed"] = completed
            status["failed"] = failed
            status["comfyJobId"] = ""
            status["comfyStatus"] = ""
            _atomic_write_json(_status_path(session_directory), status)

        if terminal_status in {"complete", "stopped"}:
            for job in jobs:
                if str(job.get("status") or "") not in {"completed", "failed", "cancelled", "stopped", "interrupted"}:
                    continue
                job_id = str(job.get("id") or "")
                try:
                    execution_consume_terminal_job(job_id)
                except FileNotFoundError:
                    try:
                        execution_transient_receipt(job_id, consume=True)
                    except FileNotFoundError:
                        pass
        return visible

def _record_skipped_inference(session_directory, job_id):
    with _status_lock:
        status = _read_status(session_directory) or {}
        skipped = set(str(value) for value in (status.get("skippedJobIds") or []))
        if job_id not in skipped:
            skipped.add(job_id)
            status["skippedJobIds"] = sorted(skipped)
            status["total"] = max(0, int(status.get("total") or 0) - 1)
            _atomic_write_json(_status_path(session_directory), status)


def _record_failed_inference(session_directory, job_id, candidate_label, candidate_file, exc, elapsed_ms, strength=None, variation_index=None, candidate_kind=None):
    with _status_lock:
        status = _read_status(session_directory) or {}
        failures = status.get("failures") if isinstance(status.get("failures"), list) else []
        if any(str(item.get("jobId") or "") == job_id for item in failures if isinstance(item, dict)):
            return
        failure = {
            "jobId": job_id,
            "sourceLoRA": candidate_label,
            "kind": candidate_kind,
            "variationIndex": variation_index,
            "error": str(exc),
            "elapsedMs": int(elapsed_ms or 0),
        }
        if candidate_file:
            failure["candidateFile"] = candidate_file
        if strength is not None:
            failure["strength"] = float(strength)
        failures.append(failure)
        status["failures"] = failures
        status["failed"] = len(failures)
        status["current"] = ""
        status["error"] = ""
        _atomic_write_json(_status_path(session_directory), status)



def _resolve_staged_test_lora(lora_file, available):
    """Select a deterministic ComfyUI LoRA for a selected Test candidate.

    A staged absolute path can match both "epoch.safetensors" and
    "set/epoch.safetensors". Prefer the longest matching ComfyUI path; if only
    the basename identifies multiple entries, use a stable first choice and
    log that the selection was a fallback.
    """
    from . import inference_runtime

    def normalized_path(value):
        return "/".join(
            part for part in str(value).replace("\\", "/").split("/") if part
        ).casefold()

    staged = normalized_path(lora_file)
    candidates = [(str(name), normalized_path(name)) for name in available]
    suffix_matches = [
        (name, normalized) for name, normalized in candidates
        if staged == normalized or staged.endswith("/" + normalized)
    ]
    if suffix_matches:
        longest = max(len(normalized) for _, normalized in suffix_matches)
        matches = [name for name, normalized in suffix_matches if len(normalized) == longest]
    else:
        basename = Path(staged).name
        matches = [
            name for name, normalized in candidates if normalized.rsplit("/", 1)[-1] == basename
        ]
    if not matches:
        return inference_runtime.resolve_name(str(lora_file), available, "staged LoRA")
    selected = sorted(matches, key=lambda name: (name.casefold(), name))[0]
    if len(matches) > 1:
        _logger.warning(
            "Test LoRA %s matches multiple ComfyUI paths; using %s (choices: %s)",
            lora_file, selected, ", ".join(sorted(matches, key=str.casefold)),
        )
    return selected



def execute_inference(job_id, request, context):
    from . import inference_runtime

    folder = str(context.get("folder") or "").strip()
    session_id = str(context.get("sessionId") or "").strip()
    candidate_kind = str(context.get("candidateKind") or "").strip()
    candidate_file = str(context.get("candidateFile") or "").strip()
    candidate_label = str(context.get("candidateLabel") or "").strip() or (
        "Base" if candidate_kind == "base" else candidate_file
    )
    if not session_id or candidate_kind not in {"base", "lora"}:
        raise RuntimeError("Test inference is missing its Session candidate context.")

    folder_path = app_config.safe_join_fs_root(folder) if folder else Path(app_config.FS_ROOT).resolve()
    session_directory = _session_directory(folder_path, session_id)
    model = get_test_model(request.get("modelId"))
    lora_file = None
    if candidate_kind == "lora":
        staging = str(context.get("campaignStaging") or "")
        if staging:
            files = _selected_lora_files_for_set(folder_path, model, selected_files=[candidate_file], campaign_staging=staging)
            lora_file = files[0]
        else:
            available = {path.name: path for path in _staged_loras_for_set(folder_path, model)}
            lora_file = available.get(candidate_file)
        if lora_file is None or not lora_file.is_file():
            _logger.warning("Queued Test skipped removed staged LoRA: %s", candidate_file)
            _record_skipped_inference(session_directory, str(job_id))
            return {"status": "skipped", "session": session_id, "candidateFile": candidate_file}

    started = time.monotonic()
    media_path = None
    caption_path = None
    try:
        frozen_template = request.get("workflow")
        if not isinstance(frozen_template, dict):
            raise ValueError("Test inference job has no frozen workflow.")
        from .workflow_templates import frozen_workflow
        workflow_file = str(request.get("workflowFile") or "")
        if request.get("workflowBindings") is not None:
            frozen_template = frozen_workflow(model, request)
        evidence = _workflow_evidence(model, frozen_template, (request.get("settings") or {}).get("samplingMode"),
                                      workflow_file=workflow_file if request.get("workflowBindings") else None)
        source_mode = str((request.get("settings") or {}).get("samplingMode") or "")
        legacy_frozen = (
            model.PROFILE_ID == "minimax_h3"
            and request.get("workflowBindingsVersion") in (None, 1)
            and workflow_file == model.LEGACY_WORKFLOW_FILES.get(source_mode)
        )
        if workflow_file != evidence["workflowFile"] and not legacy_frozen:
            raise ValueError("Test inference workflow identity does not match the selected model.")
        if str(request.get("workflowSha256") or "") != evidence["workflowSha256"]:
            raise ValueError("Test inference workflow fingerprint is invalid.")

        template = model.resolve_assets(
            copy.deepcopy(frozen_template),
            inference_runtime.available_names,
            inference_runtime.resolve_name,
            **({"candidate_node": "148"} if legacy_frozen else {}),
        )
        settings = model.normalize_settings(
            template,
            _new_session_seed,
            dict(request.get("settings") or {}),
        )
        prompt = str(context.get("variationPrompt") or request.get("prompt") or "").strip()
        if not prompt:
            raise ValueError("Test inference job has no resolved prompt.")

        wildcard_values = _resolved_wildcard_values(
            request.get("sourcePrompt"),
            prompt,
        )
        execution_update_job(
            str(job_id),
            details={"wildcardValues": list(wildcard_values)},
        )
        with _status_lock:
            status_payload = _read_status(session_directory) or {}
            if not request.get("variationCases"):
                status_payload["resolvedPrompt"] = prompt
                status_payload["prompt"] = prompt
            _atomic_write_json(_status_path(session_directory), status_payload)

        comfy_lora_name = None
        if lora_file is not None:
            comfy_lora_name = _resolve_staged_test_lora(
                lora_file, model.available_lora_names(inference_runtime.available_names)
            )

        output_prefix = _candidate_output_prefix(
            session_directory,
            int(context.get("candidateIndex") or 1),
            {"kind": candidate_kind, "label": candidate_label},
        )
        build_workflow = model.build_legacy_workflow if legacy_frozen else model.build_workflow
        workflow = build_workflow(
            template,
            prompt,
            comfy_lora_name,
            settings=settings,
            strength_model=float(context.get("candidateStrength")) if candidate_kind == "lora" else 1,
            filename_prefix=output_prefix,
        )
        if model.PROFILE_ID == "minimax_h3":
            from .h3_sampling import fixed_lora_slots, submitted_sampling
            # Only sessions queued before the new binding contract may retain
            # their original, verified legacy CLIP wiring.
            older_frozen_template = legacy_frozen and not request.get("workflowBindingsVersion")
            sampling = submitted_sampling(
                workflow, settings["samplingMode"],
                fixed_slots=fixed_lora_slots(template, candidate_node="148" if legacy_frozen else None),
                allow_legacy_test_clip=older_frozen_template,
            )
            if not sampling["conditioningUsesLoraClip"]:
                _logger.warning(
                    "H3 Test uses original CLIP wiring from a verified frozen older workflow: %s",
                    workflow_file,
                )
        else:
            sampling = None
        provider_job_id = inference_runtime.queue_managed_workflow(str(job_id), workflow)
        execution_update_job(
            str(job_id),
            details={
                "session": session_id,
                "resultFolder": _session_result_folder(session_directory),
            },
        )
        with _status_lock:
            status_payload = _read_status(session_directory) or {}
            if str(status_payload.get("status") or "") not in {"stopping", "stopped"}:
                status_payload["status"] = "running"
                status_payload["current"] = candidate_label
            status_payload["candidateStartedAt"] = int(time.time() * 1000)
            status_payload["comfyJobId"] = provider_job_id
            status_payload["comfyStatus"] = "pending"
            _atomic_write_json(_status_path(session_directory), status_payload)

        output_ref = inference_runtime.wait_for_output(
            provider_job_id,
            str(job_id),
            model.find_output_ref,
        )
        output_extension = Path(str(output_ref.get("filename") or "")).suffix
        if not output_extension:
            raise RuntimeError("ComfyUI Test output has no file extension.")
        sweep = bool(request.get("sweepWeights"))
        media_path, caption_path = _result_paths(
            session_directory,
            lora_file,
            stem_override=(
                "base" if candidate_kind == "base" else
                (lora_file.stem + "-w" + str(context["candidateStrength"]) if sweep else None)
            ),
            extension=output_extension,
        )
        _move_saved_output(
            output_ref,
            media_path,
            filename_prefix=output_prefix,
            download_bytes=inference_runtime.download_output,
        )
        caption_path.write_text(prompt, encoding="utf-8")

        result = {
            "jobId": str(job_id),
            "kind": candidate_kind,
            "sourceLoRA": candidate_label,
            "mediaFile": media_path.name,
            "mediaKind": model.MEDIA_KIND,
            "prompt": prompt,
            "wildcardValues": list(wildcard_values),
            "variationIndex": context.get("variationIndex"),
            "variationLabel": context.get("variationLabel"),
            "seed": model.workflow_seed(workflow),
            "elapsedMs": _candidate_elapsed_ms(started),
            "samplingMode": settings.get("samplingMode", "turbo"),
            "submittedSampling": sampling,
            "samplingSteps": sampling["steps"] if sampling is not None else None,
            "workflowFile": request.get("workflowFile"),
            "workflowSha256": request.get("workflowSha256"),
            "workflowBindings": request.get("workflowBindings"),
            "workflowLabel": request.get("workflowLabel"),
            "workflowBindingsSha256": request.get("workflowBindingsSha256"),
            "effectiveWorkflow": workflow,
            "effectiveWorkflowSha256": hashlib.sha256(json.dumps(workflow, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest(),
        }
        if candidate_kind == "lora":
            result["candidateFile"] = candidate_file
            if sweep:
                result["strength"] = float(context["candidateStrength"])
            provenance = _staged_lora_provenance(lora_file)
            if provenance:
                result["provenance"] = provenance

        with _status_lock:
            status_payload = _read_status(session_directory) or {}
            results = status_payload.get("results") if isinstance(status_payload.get("results"), list) else []
            if not any(str(item.get("jobId") or "") == str(job_id) for item in results if isinstance(item, dict)):
                results.append(result)
            status_payload["results"] = results
            status_payload["completed"] = len(results)
            status_payload["current"] = ""
            status_payload["comfyStatus"] = "completed"
            _atomic_write_json(_status_path(session_directory), status_payload)
        _queue_test_auto_vl(folder_path, session_id, media_path.name)
        return {"status": "completed", "session": session_id, "mediaFile": media_path.name}
    except inference_runtime.InferenceStopped:
        raise
    except Exception as exc:
        for owned_path in (caption_path, media_path):
            if owned_path and Path(owned_path).is_file():
                Path(owned_path).unlink()
        _record_failed_inference(
            session_directory,
            str(job_id),
            candidate_label,
            candidate_file,
            exc,
            _candidate_elapsed_ms(started),
            strength=context.get("candidateStrength") if request.get("sweepWeights") and candidate_kind == "lora" else None,
            variation_index=context.get("variationIndex"),
            candidate_kind=candidate_kind,
        )
        raise


def _test_session_renditions(folder, session_name, request, candidates):
    contexts = []
    labels = []
    for index, candidate in enumerate(candidates, start=1):
        label_root = str(request.get("name") or "").strip() or session_name
        labels.append(label_root + " · " + candidate["label"])
        contexts.append({
            "folder": folder,
            "sessionId": session_name,
            "candidateKind": candidate["kind"],
            "candidateFile": candidate["file"],
            "candidateLabel": candidate["label"],
            "candidateIndex": index,
            "variationIndex": candidate.get("variationIndex"),
            "variationLabel": candidate.get("variationLabel"),
            "variationPrompt": candidate.get("variationPrompt"),
            "candidateProvenance": dict(candidate.get("provenance") or {}),
            "candidateStrength": candidate.get("strength"),
            "campaignStaging": str(request.get("campaignStaging") or ""),
        })
    return contexts, labels


def expand_queued_session(job_id):
    """Materialize frozen renditions only when the session is at dispatch."""
    from .inference_runner import enqueue_test_many

    stored = execution_get_job(job_id, include_payload=True)
    metadata = stored.get("metadata") or {}
    if metadata.get("client") != "test" or metadata.get("candidateKind") != "session":
        raise ValueError("Only a queued Test Session can expand.")
    folder = str(metadata.get("folder") or "")
    session_name = str(metadata.get("sessionId") or "")
    folder_path = app_config.safe_join_fs_root(folder)
    session_directory = _session_directory(folder_path, session_name)
    with _status_lock:
        status = _read_status(session_directory) or {}
        if str(status.get("deferredJobId") or "") != job_id:
            raise RuntimeError("Test Session is no longer waiting for this queue promise.")
        frozen = stored.get("payload") or {}
        request = copy.deepcopy(frozen.get("request") or {})
        candidates = request.pop("sessionCandidates", None)
        if not isinstance(candidates, list) or not candidates:
            raise RuntimeError("Queued Test Session has no frozen renditions.")
        # X may reject a candidate while the session is still a deferred promise.
        # Do not materialize GPU work for candidates already marked for deletion.
        rejected = set(status.get("pendingCandidateRemovals") or [])
        if rejected:
            candidates = [item for item in candidates if item.get("file") not in rejected]
            status["candidates"] = [
                item for item in (status.get("candidates") or [])
                if item.get("fileName") not in rejected
            ]
            status["total"] = len(candidates)
        if not candidates:
            # All frozen renditions were explicitly eliminated before dispatch.
            # Do not try to replace the promise with an empty execution batch.
            from .inference_runner import action as inference_action
            inference_action("cancel", job_id=job_id)
            status["status"] = "stopped"
            status["deferredJobId"] = ""
            status["error"] = ""
            _atomic_write_json(_status_path(session_directory), status)
            _sync_inference_session(session_directory)
            return []
        contexts, labels = _test_session_renditions(folder, session_name, request, candidates)
        # One durable queue transaction replaces the promise with its child jobs.
        # If interrupted before the status write, polling recovers their IDs.
        jobs = enqueue_test_many(
            request, contexts, labels=labels, replace_pending_job_id=job_id,
        )
        status["inferenceJobs"] = [job["jobId"] for job in jobs]
        status["deferredJobId"] = ""
        status["migrationComplete"] = True
        _atomic_write_json(_status_path(session_directory), status)
    return status["inferenceJobs"]


def _enqueue_frozen_test_request(folder_path, request, loras, include_base, legacy_job_id="", auto_vl_model=""):
    from .inference_runner import enqueue_test_many

    model = get_test_model(request.get("modelId"))
    session_directory = _new_session_directory(folder_path, model=model)
    folder = _relative_set_folder(folder_path)
    candidates = []
    if include_base:
        candidates.append({"kind": "base", "label": "Base", "file": ""})
    sweep_weights = request.get("sweepWeights")
    if sweep_weights is not None:
        for path in loras:
            provenance = _staged_lora_provenance(path)
            for weight in sweep_weights:
                candidates.append({
                    "kind": "lora",
                    "label": path.name + " · Weight " + str(weight),
                    "file": path.name,
                    "provenance": provenance,
                    "strength": weight,
                })
    else:
        candidates.extend(
            {
                "kind": "lora",
                "label": path.name,
                "file": (str(request.get("campaignStaging") or "") + "/" + path.name) if request.get("campaignStaging") else path.name,
                "provenance": _staged_lora_provenance(path),
                "strength": float((request.get("candidateStrengths") or {}).get(path.name, (request.get("settings") or {}).get("strength", 1))),
            }
            for path in loras
        )
    variations = request.get("variationCases") or []
    if variations:
        expanded = []
        for candidate in candidates:
            for index, variation in enumerate(variations):
                expanded.append({
                    **candidate,
                    "label": candidate["label"] + " · " + variation["label"],
                    "variationIndex": index,
                    "variationLabel": variation["label"],
                    "variationPrompt": variation["prompt"],
                })
        candidates = expanded
    payload = {
        "status": "queued",
        "modelId": model.PROFILE_ID,
        "mediaKind": model.MEDIA_KIND,
        "ownerFolder": folder,
        "session": session_directory.name,
        "name": str(request.get("name") or ""),
        "sourcePrompt": str(request.get("sourcePrompt") or ""),
        "wildcardSelections": copy.deepcopy(request.get("wildcardSelections") or []),
        "wildcardDimensions": copy.deepcopy(request.get("wildcardDimensions") or []),
        "variationCases": copy.deepcopy(variations),
        "variationGroupIndex": request.get("variationGroupIndex"),
        "resolvedPrompt": str(request.get("prompt") or ""),
        "prompt": str(request.get("prompt") or ""),
        "total": len(candidates),
        "completed": 0,
        "failed": 0,
        "failures": [],
        "current": "",
        "error": "",
        "startedAt": int(time.time() * 1000),
        "candidateStartedAt": None,
        "comfyJobId": "",
        "comfyStatus": "",
        "comfyLastContactAt": None,
        "settings": dict(request.get("settings") or {}),
        "workflowFile": str(request.get("workflowFile") or ""),
        "workflowLabel": request.get("workflowLabel"),
        "workflowBindings": request.get("workflowBindings"),
        "workflowBindingsSha256": request.get("workflowBindingsSha256"),
        "workflowSha256": str(request.get("workflowSha256") or ""),
        "includeBase": bool(include_base),
        "candidates": [
            {
                "kind": candidate["kind"],
                "fileName": candidate["file"],
                "label": candidate["label"],
                "provenance": dict(candidate.get("provenance") or {}),
                "strength": candidate.get("strength") if candidate["kind"] == "lora" else None,
            }
            for candidate in candidates
        ],
        "results": [],
        "resultFolder": _session_result_folder(session_directory),
        "inferenceJobs": [],
        "deferredSession": not bool(legacy_job_id),
        "deferredJobId": "",
        "legacyJobId": str(legacy_job_id or ""),
        "migrationComplete": False,
        "autoVlModel": str(auto_vl_model or ""),
        "autoVlJobs": {},
        "campaignStaging": str(request.get("campaignStaging") or ""),
    }
    if sweep_weights is not None:
        payload["sweepWeights"] = list(sweep_weights)
    payload.update(payload["settings"])
    with _status_lock:
        _atomic_write_json(_status_path(session_directory), payload)

    if not legacy_job_id:
        from .inference_runner import enqueue_test_session, start_requested_inference
        deferred_id = ""
        try:
            # Preserve immutable prompt, settings and candidate choices once.
            frozen_request = dict(request)
            frozen_request["sessionCandidates"] = copy.deepcopy(candidates)
            placeholder = enqueue_test_session(
                frozen_request, folder, session_directory.name,
                label=str(request.get("name") or "").strip() or "Test Session",
            )
            deferred_id = placeholder["jobId"]
            with _status_lock:
                current_status = _read_status(session_directory) or {}
                current_status["deferredJobId"] = deferred_id
                current_status["migrationComplete"] = True
                _atomic_write_json(_status_path(session_directory), current_status)
            execution_promote_backlog_many("inference", [deferred_id])
            start_requested_inference()
        except Exception:
            if deferred_id:
                try:
                    from .inference_runner import action as inference_action
                    inference_action("cancel", job_id=deferred_id)
                except Exception:
                    _logger.exception("Could not cancel failed Test Session promise %s.", deferred_id)
                    raise
            shutil.rmtree(session_directory)
            raise
        return _sync_inference_session(session_directory)

    queued_ids = []
    try:
        contexts, labels = _test_session_renditions(folder, session_directory.name, request, candidates)
        queued_ids = [
            job["jobId"] for job in enqueue_test_many(request, contexts, labels=labels, deferred=True)
        ]

        with _status_lock:
            current_status = _read_status(session_directory) or {}
            current_status["inferenceJobs"] = list(queued_ids)
            current_status["migrationComplete"] = True
            _atomic_write_json(_status_path(session_directory), current_status)

        if not legacy_job_id:
            execution_promote_backlog_many("inference", queued_ids)
            from .inference_runner import start_requested_inference
            start_requested_inference()
    except Exception as exc:
        rollback_errors = []
        rollback_pending = False
        for job_id in queued_ids:
            try:
                queued_job = execution_get_job(job_id)
                job_status = str(queued_job.get("status") or "")
                if job_status in {"backlog", "queued"}:
                    _cancel_shared_pending_job(
                        job_id,
                        session_directory=session_directory,
                        reduce_total=True,
                    )
                elif job_status in {"starting", "running"}:
                    execution_request_stop(job_id)
                    rollback_pending = True
                elif job_status == "stopping":
                    rollback_pending = True
            except Exception as rollback_exc:
                rollback_errors.append((job_id, rollback_exc))
                _logger.exception("Could not roll back partially queued Test rendition %s.", job_id)
        if rollback_errors or rollback_pending:
            with _status_lock:
                current_status = _read_status(session_directory) or {}
                current_status["migrationComplete"] = False
                current_status["status"] = "stopping" if rollback_pending else str(current_status.get("status") or "queued")
                current_status["error"] = (
                    "Test Session enqueue failed and active or unresolved rendition work remains. "
                    "The Session was preserved for recovery."
                )
                _atomic_write_json(_status_path(session_directory), current_status)
            raise RuntimeError(current_status["error"]) from exc
        shutil.rmtree(session_directory)
        raise
    return _sync_inference_session(session_directory)


def _find_legacy_migration_session(folder_path, legacy_job_id):
    for session in _session_directories(folder_path):
        status_payload = _read_status(session) or {}
        if str(status_payload.get("legacyJobId") or "") == str(legacy_job_id or ""):
            return session, status_payload
    return None


def reconcile_startup():
    global _startup_reconciled
    if _startup_reconciled:
        return
    with _reconcile_lock:
        if _startup_reconciled:
            return

        interrupted = execution_recover_lane(
            LEGACY_EXECUTION_LANE,
            reason="Legacy Test Generations execution was interrupted by a WebCap restart.",
        )
        for job in interrupted:
            metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
            details = job.get("details") if isinstance(job.get("details"), dict) else {}
            prompt_id = str(details.get("comfyJobId") or details.get("providerJobId") or "").strip()
            if prompt_id:
                try:
                    from . import inference_runtime
                    terminal_status = inference_runtime.cancel_job_and_wait_status(prompt_id)
                    if not terminal_status:
                        _logger.error(
                            "Interrupted legacy Test provider job %s did not confirm cancellation.",
                            prompt_id,
                        )
                except Exception:
                    _logger.exception("Could not cancel interrupted legacy Test provider job %s.", prompt_id)
            folder = str(metadata.get("folder") or "").strip()
            session_name = str(details.get("session") or "").strip()
            if folder and session_name:
                try:
                    session_directory = _session_directory(app_config.safe_join_fs_root(folder), session_name)
                    with _status_lock:
                        legacy_status = _read_status(session_directory) or {}
                        legacy_status["status"] = "failed"
                        legacy_status["current"] = ""
                        legacy_status["error"] = "Test Generations execution was interrupted by a WebCap restart."
                        _atomic_write_json(_status_path(session_directory), legacy_status)
                except (FileNotFoundError, ValueError):
                    pass

        legacy = execution_lane_snapshot(LEGACY_EXECUTION_LANE, include_terminal=False)
        for job in legacy.get("jobs", []):
            if str(job.get("status") or "") != "queued":
                continue
            legacy_job_id = str(job.get("id") or "")
            stored = execution_get_job(legacy_job_id, include_payload=True)
            metadata = stored.get("metadata") if isinstance(stored.get("metadata"), dict) else {}
            request = stored.get("payload") if isinstance(stored.get("payload"), dict) else {}
            folder = str(metadata.get("folder") or "").strip()
            if not folder or not request:
                _logger.error("Legacy Test queue job %s is missing its frozen request.", legacy_job_id)
                continue
            try:
                folder_path = app_config.safe_join_fs_root(folder)
                existing = _find_legacy_migration_session(folder_path, legacy_job_id)
                if existing:
                    session_directory, existing_status = existing
                    if not existing_status.get("migrationComplete"):
                        cleanup_failed = False
                        cleanup_pending = False
                        for child_id in existing_status.get("inferenceJobs") or []:
                            try:
                                child_job = execution_get_job(str(child_id))
                                child_status = str(child_job.get("status") or "")
                                if child_status in {"backlog", "queued"}:
                                    _cancel_shared_pending_job(
                                        str(child_id),
                                        session_directory=session_directory,
                                        reduce_total=True,
                                    )
                                elif child_status in {"starting", "running"}:
                                    execution_request_stop(str(child_id))
                                    cleanup_pending = True
                                elif child_status == "stopping":
                                    cleanup_pending = True
                            except FileNotFoundError:
                                continue
                            except Exception:
                                cleanup_failed = True
                                _logger.exception(
                                    "Could not stop partially migrated Test rendition %s; preserving Session %s.",
                                    child_id,
                                    session_directory.name,
                                )
                        if cleanup_failed or cleanup_pending:
                            _logger.error(
                                "Legacy Test migration recovery for %s remains incomplete; Session %s was left intact.",
                                legacy_job_id,
                                session_directory.name,
                            )
                            continue
                        shutil.rmtree(session_directory)
                    else:
                        execution_cancel_queued(legacy_job_id)
                        continue

                model = get_test_model(request.get("modelId") or request.get("model"))
                selected = _selected_lora_files_for_set(
                    folder_path,
                    model,
                    selected_files=request.get("selectedFiles"),
                )
                _enqueue_frozen_test_request(
                    folder_path,
                    {
                        "modelId": model.PROFILE_ID,
                        "mediaKind": model.MEDIA_KIND,
                        "name": str(request.get("name") or ""),
                        "sourcePrompt": str(request.get("sourcePrompt") or ""),
                        "prompt": str(request.get("resolvedPrompt") or ""),
                        "settings": dict(request.get("settings") or {}),
                        "workflow": copy.deepcopy(request.get("workflow") or {}),
                        "workflowBindingsVersion": request.get("workflowBindingsVersion"),
                        "workflowBindings": request.get("workflowBindings"),
                        "workflowLabel": request.get("workflowLabel"),
                        "workflowBindingsSha256": request.get("workflowBindingsSha256"),
                        "workflowFile": str(request.get("workflowFile") or ""),
                        "workflowSha256": str(request.get("workflowSha256") or ""),
                    },
                    [path for path in selected if path.is_file()],
                    request.get("includeBase") is not False,
                    legacy_job_id=legacy_job_id,
                )
                execution_cancel_queued(legacy_job_id)
            except Exception:
                _logger.exception(
                    "Could not migrate legacy Test queue job %s; leaving it intact for manual recovery.",
                    legacy_job_id,
                )
        execution_discard_terminal_and_recent(LEGACY_EXECUTION_LANE)
        _startup_reconciled = True


def enqueue(folder_path, prompt, settings=None, seed=None, name=None, selected_files=None,
            candidate_strengths=None, include_base=True, model_id=None, aspect_ratio=None, megapixels=None, duration=None,
            sweep_weights=None, campaign_staging="", auto_vl_model="", wildcard_dimensions=None,
            variation_group_index=None):
    reconcile_startup()
    request, loras, include_base = _new_inference_request(
        folder_path,
        prompt,
        settings=settings,
        seed=seed,
        name=name,
        selected_files=selected_files,
        candidate_strengths=candidate_strengths,
        sweep_weights=sweep_weights,
        include_base=include_base,
        model_id=model_id,
        aspect_ratio=aspect_ratio,
        megapixels=megapixels,
        duration=duration,
        campaign_staging=campaign_staging,
        variation_group_index=variation_group_index,
    )
    request["wildcardDimensions"] = _test_wildcard_dimensions(folder_path, prompt, wildcard_dimensions)
    latest = _enqueue_frozen_test_request(folder_path, request, loras, include_base, auto_vl_model=auto_vl_model)
    return {
        "operation": "test_enqueue",
        "job": {
            "id": latest["session"],
            "folder": _relative_set_folder(folder_path),
            "runName": str(latest.get("name") or ""),
            "modelId": str(latest.get("modelId") or ""),
            "status": str(latest.get("status") or ""),
            "testTotal": int(latest.get("total") or 0),
            "createdAt": float(latest.get("startedAt") or 0) / 1000,
            "queuePosition": int(latest.get("queuePosition") or 0) or min(
                [
                    int(job.get("queuePosition") or 0)
                    for job in _session_job_records(_read_status(_session_directory(folder_path, latest["session"])) or {})
                    if str(job.get("status") or "") == "queued"
                ] or [0]
            ),
        },
        "queued": latest.get("status") == "queued",
        "latest": latest,
    }




def enqueue_repeated(folder_path, criteria):
    """Repeat the normal Test Session submission; no batch state or coordinator."""
    from .storyboard_llm_runtime import list_vision_models

    count = criteria.get("repeat", 1)
    if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 20:
        raise ValueError("Repeat must be an integer between 1 and 20.")
    auto_vl = criteria.get("autoVl") is True
    vl_model = str(criteria.get("vlModel") or "") if auto_vl else ""
    if auto_vl:
        available = {str(item.get("id") or "") for item in list_vision_models()}
        if not vl_model or vl_model not in available:
            raise ValueError("Select an available Vision model.")

    accepted = []
    used_seeds = set()
    for index in range(count):
        settings = dict(criteria.get("settings") or {})
        if count > 1:
            seed = secrets.randbits(32)
            while seed in used_seeds:
                seed = secrets.randbits(32)
            used_seeds.add(seed)
            settings["seed"] = str(seed)
        try:
            submitted = enqueue(
                folder_path, criteria.get("prompt"), settings=settings,
                name=criteria.get("name"), seed=criteria.get("seed"),
                aspect_ratio=criteria.get("aspectRatio"),
                megapixels=criteria.get("megapixels"), duration=criteria.get("duration"),
                selected_files=criteria.get("selectedFiles"),
                candidate_strengths=criteria.get("candidateStrengths"),
                include_base=criteria.get("includeBase"),
                model_id=criteria.get("modelId"),
                sweep_weights=criteria.get("sweepWeights"),
                auto_vl_model=vl_model,
                wildcard_dimensions=criteria.get("wildcardDimensions"),
                variation_group_index=criteria.get("variationGroupIndex"),
            )
        except Exception as exc:
            if not accepted:
                raise
            # Already accepted Sessions remain authoritative and must be shown.
            first = dict(accepted[0])
            first["sessions"] = [item["latest"] for item in accepted]
            first["errors"] = ["Repeat " + str(index + 1) + " could not enqueue: " + str(exc)]
            return first
        accepted.append(submitted)

    first = dict(accepted[0])
    first["sessions"] = [item["latest"] for item in accepted]
    return first


def queued_jobs(folder_path, model_id=None):
    reconcile_startup()
    jobs = []
    selected_model_id = str(model_id or "").strip()
    for session_directory in sorted(
        _session_directories(folder_path),
        key=lambda path: path.name.lower(),
    ):
        # Terminal history cannot be queued. Avoid loading its inference job
        # records merely to build the queued-session list.
        stored = _read_status(session_directory) or {}
        if str(stored.get("status") or "") in {"complete", "stopped", "failed", "interrupted"}:
            continue
        visible = _sync_inference_session(session_directory)
        if not visible or visible.get("status") != "queued":
            continue
        if selected_model_id and str(visible.get("modelId") or visible.get("model") or "") != selected_model_id:
            continue
        child_jobs = _session_job_records(_read_status(session_directory) or {})
        positions = [
            int(job.get("queuePosition") or 0)
            for job in child_jobs
            if str(job.get("status") or "") == "queued" and int(job.get("queuePosition") or 0) > 0
        ]
        if visible.get("queuePosition"):
            positions.append(int(visible["queuePosition"]))
        jobs.append({
            "id": session_directory.name,
            "folder": _relative_set_folder(folder_path),
            "runName": str(visible.get("name") or ""),
            "modelId": str(visible.get("modelId") or ""),
            "status": "queued",
            "testTotal": int(visible.get("total") or 0),
            "createdAt": float(visible.get("startedAt") or 0) / 1000,
            "queuePosition": min(positions) if positions else 0,
        })
    jobs.sort(key=lambda item: (int(item.get("queuePosition") or 0) or 10 ** 9, item["createdAt"]))
    return {"operation": "test_queue", "jobs": jobs}

def cancel_queued(folder_path, job_id):
    reconcile_startup()
    session_directory = _session_directory(folder_path, str(job_id or "").strip())
    visible = _sync_inference_session(session_directory)
    if visible.get("status") != "queued":
        raise RuntimeError("Only a fully queued Test session can be cancelled here.")
    status_payload = _read_status(session_directory) or {}
    promise_id = str(status_payload.get("deferredJobId") or "")
    if promise_id and not status_payload.get("inferenceJobs"):
        from .inference_runner import action as inference_action
        inference_action("cancel", job_id=promise_id)
        _cancel_test_auto_vl_jobs(session_directory)
        shutil.rmtree(session_directory)
        return {
            "operation": "test_queue_cancel",
            "removed": str(job_id),
            "jobs": queued_jobs(
                folder_path,
                model_id=str(visible.get("modelId") or visible.get("model") or ""),
            )["jobs"],
        }
    for child in _session_job_records(status_payload):
        if str(child.get("status") or "") in {"backlog", "queued"}:
            _cancel_shared_pending_job(
                str(child.get("id") or ""),
                session_directory=session_directory,
                reduce_total=True,
            )
    _cancel_test_auto_vl_jobs(session_directory)
    shutil.rmtree(session_directory)
    return {
        "operation": "test_queue_cancel",
        "removed": str(job_id),
        "jobs": queued_jobs(
            folder_path,
            model_id=str(visible.get("modelId") or visible.get("model") or ""),
        )["jobs"],
    }



def clear_queued(folder_path, model_id=None):
    removed = 0
    for job in list(queued_jobs(folder_path, model_id=model_id)["jobs"]):
        cancel_queued(folder_path, job["id"])
        removed += 1
    return {"operation": "test_queue_clear", "removed": removed, "jobs": queued_jobs(folder_path, model_id=model_id)["jobs"]}

def _visible_session_status(folder_path, session_directory, stored=None):
    status_payload = stored if stored is not None else (_read_status(session_directory) or {})
    if isinstance(status_payload.get("inferenceJobs"), list) and str(status_payload.get("status") or "") not in {"complete", "stopped", "failed", "interrupted"}:
        return _sync_inference_session(session_directory)
    if isinstance(status_payload.get("inferenceJobs"), list):
        return _session_status_from_payload(session_directory, status_payload)
    payload = _session_status_from_payload(session_directory, status_payload)
    if payload and str(payload.get("status") or "") in {"starting", "running", "stopping"}:
        _mark_session_interrupted(session_directory)
        payload = _session_status(session_directory)
    return payload



def list_sessions(folder_path, model_id=None, session_snapshot=None, visible_snapshot=None):
    sessions = []
    selected_model_id = str(model_id or "").strip()
    default_model_id = get_test_model().PROFILE_ID
    snapshots = session_snapshot if session_snapshot is not None else [
        (session, _read_status(session) or {}) for session in _session_directories(folder_path)
    ]
    visible = visible_snapshot if visible_snapshot is not None else [
        (session, _visible_session_status(folder_path, session, stored=stored))
        for session, stored in snapshots
    ]
    for session, payload in sorted(visible, key=lambda item: item[0].name.lower(), reverse=True):
        if not payload or payload.get("status") == "queued" or payload.get("campaignStaging"):
            continue
        session_model_id = str(payload.get("modelId") or payload.get("model") or default_model_id)
        if selected_model_id and session_model_id != selected_model_id:
            continue
        sessions.append({
            "session": session.name,
            "name": str(payload.get("name") or ""),
            "modelId": str(payload.get("modelId") or payload.get("model") or ""),
            "ownerFolder": str(payload.get("ownerFolder") or _relative_set_folder(folder_path)),
            "status": str(payload.get("status") or ""),
            "startedAt": int(payload.get("startedAt") or 0),
            "candidateStartedAt": int(payload.get("candidateStartedAt") or 0),
            "completed": int(payload.get("completed") or 0),
            "failed": int(payload.get("failed") or 0),
            "total": int(payload.get("total") or 0),
            "queued": int(payload.get("queued") or 0),
            "running": int(payload.get("running") or 0),
            "resultFolder": str(payload.get("resultFolder") or ""),
        })
    return sessions


def _latest_status(folder_path, model_id=None, session_snapshot=None, visible_snapshot=None):
    selected_model = str(model_id or "").strip()
    snapshots = session_snapshot if session_snapshot is not None else [
        (session, _read_status(session) or {}) for session in _session_directories(folder_path)
    ]
    visible = visible_snapshot if visible_snapshot is not None else [
        (session, _visible_session_status(folder_path, session, stored=stored))
        for session, stored in snapshots
    ]
    payloads = []
    for session, payload in sorted(visible, key=lambda item: item[0].name.lower(), reverse=True):
        if not payload or payload.get("campaignStaging"):
            continue
        if selected_model and str(payload.get("modelId") or payload.get("model") or "") != selected_model:
            continue
        payloads.append(payload)
    for payload in payloads:
        if payload.get("status") in {"running", "stopping"}:
            return payload
    return payloads[0] if payloads else {"status": "idle"}


def _visible_status(folder_path, model_id=None, session_snapshot=None, visible_snapshot=None):
    return _latest_status(folder_path, model_id=model_id, session_snapshot=session_snapshot, visible_snapshot=visible_snapshot)


def status(folder_path, model_id=None, session_snapshot=None, visible_snapshot=None):
    payload = _visible_status(folder_path, model_id=model_id, session_snapshot=session_snapshot, visible_snapshot=visible_snapshot)
    session_name = str(payload.get("session") or "").strip() if isinstance(payload, dict) else ""
    if not session_name:
        return payload
    session = _session_directory(folder_path, session_name)
    return _with_session_vision(session, _with_session_ratings(session, payload))


def stop(folder_path, session_name=None):
    reconcile_startup()
    session_id = str(session_name or "").strip()
    if session_id:
        session_directory = _session_directory(folder_path, session_id)
        payload = _visible_session_status(folder_path, session_directory)
    else:
        payload = _latest_status(folder_path)
        session_id = str(payload.get("session") or "").strip()
        session_directory = _session_directory(folder_path, session_id) if session_id else None
    if not session_id or session_directory is None or payload.get("status") not in {"running", "stopping"}:
        raise RuntimeError("No active Test Generations session to stop.")
    with _status_lock:
        status_payload = _read_status(session_directory) or {}
        if not isinstance(status_payload.get("inferenceJobs"), list):
            raise RuntimeError("This historical Test Session has no active shared inference work.")
        status_payload["status"] = "stopping"
        _atomic_write_json(_status_path(session_directory), status_payload)

    _cancel_test_auto_vl_jobs(session_directory)
    for job in _session_job_records(status_payload):
        job_id = str(job.get("id") or "")
        # The worker can claim a queued rendition between our snapshot and
        # cancellation. Recheck only that child rather than abandoning the
        # remainder of the Session's stop request.
        for _attempt in range(5):
            try:
                live_job = execution_get_job(job_id)
            except FileNotFoundError:
                break  # Already completed or cancelled while stopping.
            job_status = str(live_job.get("status") or "")
            if job_status in {"backlog", "queued"}:
                try:
                    _cancel_shared_pending_job(job_id, session_directory=session_directory)
                except ValueError as exc:
                    if "Only pending execution jobs can be cancelled." not in str(exc):
                        raise
                    continue
            elif job_status in {"starting", "running", "stopping"}:
                try:
                    # An earlier Backlog request must not resurrect a stopped Session.
                    execution_request_stop(job_id)
                except ValueError as exc:
                    if "Only active execution jobs can be stopped." not in str(exc):
                        raise
                    continue
            break
        else:
            raise RuntimeError("Test rendition changed state repeatedly while stopping: " + job_id)
    return _sync_inference_session(session_directory)


def _invalidate_recent_session_caches():
    _recent_sets_cache["items"] = []
    _recent_sets_cache["expires"] = 0.0
    _recent_prompts_cache["items"] = []
    _recent_prompts_cache["root"] = None
    _recent_prompts_cache["expires"] = 0.0


def _all_owned_session_directories(folder_path):
    sessions = []
    seen_paths = set()
    for root in _session_roots(folder_path):
        if not root.is_dir() or root.is_symlink():
            continue
        for session in root.iterdir():
            if session.is_symlink() or not session.is_dir() or not (session / "test.json").is_file():
                continue
            key = str(session.resolve())
            if key in seen_paths:
                continue
            payload = _read_status(session) or {}
            if not _session_belongs_to_folder(folder_path, session, payload):
                continue
            seen_paths.add(key)
            sessions.append(session)
    return sessions


def session_cleanup_status(folder_path):
    sessions = _all_owned_session_directories(folder_path)
    active = sorted(
        session.name
        for session in sessions
        if _session_has_nonterminal_jobs(session)
    )
    return {
        "count": len(sessions),
        "active": active,
    }



def archive_run_session_cleanup_status(folder_path, run_dir, action_id):
    """Only whole Test sessions exclusively tied to this training run are disposable."""
    wanted_run = Path(run_dir).resolve()
    wanted_action = str(action_id or "").strip()
    matches = []
    for session in _all_owned_session_directories(folder_path):
        payload = _read_status(session) or {}
        candidates = payload.get("candidates")
        if not isinstance(candidates, list) or not candidates:
            continue  # Legacy/unattributed sessions remain available.
        has_run_candidate = False
        exclusively_this_run = True
        for candidate in candidates:
            if not isinstance(candidate, dict):
                exclusively_this_run = False
                break
            if candidate.get("kind") == "base":
                exclusively_this_run = False
                break  # Baseline evidence is not owned by a training run.
            provenance = candidate.get("provenance")
            try:
                source_run, source = candidate_run_snapshot_from_provenance(provenance)
            except (LookupError, FileNotFoundError, RuntimeError, ValueError, OSError):
                exclusively_this_run = False
                break
            if Path(source_run).resolve() != wanted_run or str(source.get("actionId") or "").strip() != wanted_action:
                exclusively_this_run = False
                break
            has_run_candidate = True
        if has_run_candidate and exclusively_this_run:
            matches.append(session)
    return {
        "count": len(matches),
        "sessions": matches,
        "active": sorted(session.name for session in matches if _session_has_nonterminal_jobs(session)),
    }


def clear_archived_run_sessions(folder_path, sessions):
    """Discard only the previously identified run-owned sessions; keep Set workspace."""
    active = sorted(session.name for session in sessions if _session_has_nonterminal_jobs(session))
    if active:
        raise RuntimeError("Cannot clear active Test Generations sessions: " + ", ".join(active))
    for session in sessions:
        _cancel_test_auto_vl_jobs(session)
        shutil.rmtree(session)
    if sessions:
        _invalidate_recent_session_caches()
    return [session.name for session in sessions]


def clear_sessions(folder_path):
    sessions = [
        session for session in _all_owned_session_directories(folder_path)
        if not (_read_status(session) or {}).get("campaignStaging")
    ]
    active = sorted(
        session.name
        for session in sessions
        if _session_has_nonterminal_jobs(session)
    )
    if active:
        raise RuntimeError(
            "Cannot clear Test Generations sessions while active work remains: " + ", ".join(active)
        )
    _snapshot_session_assessments(folder_path, sessions)
    for session in sessions:
        _cancel_test_auto_vl_jobs(session)
        shutil.rmtree(session)

    # Campaigns and Set-authored drafts share the workspace root, not the Test
    # history lifecycle. Leave them intact when clearing Test sessions.
    if sessions:
        _invalidate_recent_session_caches()
    return len(sessions)


def delete_session(folder_path, session_name):
    session = _session_directory(folder_path, session_name)
    session_payload = _read_status(session) or {}
    model_id = str(session_payload.get("modelId") or session_payload.get("model") or get_test_model().PROFILE_ID)
    if isinstance(session_payload.get("inferenceJobs"), list) and _session_has_nonterminal_jobs(session):
        raise RuntimeError("Cannot delete an active Test Generations session. Stop it first.")
    _snapshot_session_assessments(folder_path, [session])
    _cancel_test_auto_vl_jobs(session)
    shutil.rmtree(session)
    _invalidate_recent_session_caches()
    return {
        "operation": "test_delete_session",
        "deleted": Path(session_name).name,
        "modelId": model_id,
        "candidateVisionScores": _candidate_vision_scores(folder_path, model_id),
        "sessions": list_sessions(folder_path, model_id=model_id),
        "latest": _latest_status(folder_path, model_id=model_id),
    }

def _remove_candidate_from_session(folder_path, session_name, candidate_name, return_status=True):
    session = _session_directory(folder_path, session_name)
    session_payload = _read_status(session) or {}
    status_payload = session_payload
    results = status_payload.get("results") if isinstance(status_payload.get("results"), list) else []
    failures = status_payload.get("failures") if isinstance(status_payload.get("failures"), list) else []
    removed_results = [
        result for result in results
        if isinstance(result, dict)
        and str(result.get("candidateFile") or result.get("sourceLoRA") or "") == candidate_name
    ]
    removed_failures = [
        failure for failure in failures
        if isinstance(failure, dict)
        and str(failure.get("candidateFile") or failure.get("sourceLoRA") or "") == candidate_name
    ]
    if _session_candidate_has_nonterminal_job(status_payload, candidate_name):
        raise RuntimeError("Cannot remove an active Test Generations candidate. Stop its generation first.")
    for result in removed_results:
        output_name = _result_media_file(result)
        if output_name:
            for path in (
                _session_result_path(session, output_name),
                _session_result_path(session, Path(output_name).with_suffix(".txt").name),
            ):
                if path.is_file():
                    path.unlink()
    candidates = status_payload.get("candidates") if isinstance(status_payload.get("candidates"), list) else []
    retained_candidates = [
        item for item in candidates
        if str(item.get("fileName") or "") != candidate_name
    ]
    if removed_results or removed_failures:
        status_payload["results"] = [item for item in results if item not in removed_results]
        status_payload["failures"] = [item for item in failures if item not in removed_failures]
        status_payload["completed"] = max(0, int(status_payload.get("completed") or 0) - len(removed_results))
        status_payload["failed"] = max(0, int(status_payload.get("failed") or 0) - len(removed_failures))
        status_payload["total"] = max(
            0,
            int(status_payload.get("total") or 0) - len(removed_results) - len(removed_failures),
        )
    if len(retained_candidates) != len(candidates):
        status_payload["candidates"] = retained_candidates
    if removed_results or removed_failures or len(retained_candidates) != len(candidates):
        _atomic_write_json(_status_path(session), status_payload)
    return _visible_session_status(folder_path, session) if return_status else None


def activity_snapshot(folder_path=None):
    active = []
    snapshot = execution_lane_snapshot("inference", include_terminal=False)
    seen = set()
    for job in snapshot.get("jobs", []):
        metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        if metadata.get("client") != "test" or str(job.get("status") or "") not in {"starting", "running", "stopping"}:
            continue
        key = (str(metadata.get("folder") or ""), str(metadata.get("sessionId") or ""))
        if key in seen:
            continue
        seen.add(key)
        try:
            set_folder = app_config.safe_join_fs_root(key[0])
            session_directory = _session_directory(set_folder, key[1])
            visible = _sync_inference_session(session_directory)
        except Exception:
            continue
        owner_folder = str(visible.get("ownerFolder") or key[0])
        active.append({
            "folder": owner_folder,
            "modelId": str(visible.get("modelId") or visible.get("model") or ""),
            "session": key[1],
            "status": str(visible.get("status") or "running"),
            "completed": int(visible.get("completed") or 0),
            "total": int(visible.get("total") or 0),
            "ownerAvailable": _owner_folder_available(owner_folder),
        })
    current = test_presence(folder_path) if folder_path is not None else None
    return {
        "active": active,
        "current": current,
        "recent": recent_test_sets(),
        "recentPrompts": recent_test_prompts(),
    }

