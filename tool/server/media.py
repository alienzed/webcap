import json
import logging
import math
import os
import shutil
import subprocess
import tempfile
import threading
import traceback
from pathlib import Path

from flask import jsonify
from PIL import Image, ImageOps

from . import config as app_config
from .crop_ops import crop_image_data_url_in_place, crop_image_in_place, transform_image_in_place
from .inpaint_ops import inpaint_image_in_place
from .file_ops import _rename_media_key_in_folder_state
from .folder_state_store import folder_state_exists, read_folder_state, write_folder_state_atomic
from .color_suggestions import COLOR_SUGGESTIONS_VERSION, analyze_image_color_suggestions, is_color_suggestion_image
from .face_focus import FACE_FOCUS_VERSION, analyze_image_face_focus, get_face_focus_detector, is_face_focus_image
from .originals import MEDIA_ALL_EXTS, ensure_original_by_hash, ensure_originals_folder, is_transient_media_name, restore_original_media, restore_original_media_video_only
from .permissions import normalize_path_permissions, run_with_directory_repair
from .rembg_ops import blur_background_in_place, remove_background_in_place
from .scene_complexity import SCENE_COMPLEXITY_METHOD, SCENE_COMPLEXITY_VERSION, analyze_image_scene_complexity, is_scene_complexity_image
from .selection_pose import SELECTION_POSE_VERSION, analyze_image_selection_pose, get_selection_pose_analyzers, is_selection_pose_image

logger = logging.getLogger(__name__)

safe_join_fs_root = app_config.safe_join_fs_root

VIDEO_EXTS = {".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".ogg", ".wmv", ".mpg", ".mpeg"}
_media_metadata_lock = threading.RLock()


def _parse_target_fps(value):
    try:
        fps = float(value)
    except (TypeError, ValueError):
        raise RuntimeError("Target FPS must be a number")
    if not math.isfinite(fps):
        raise RuntimeError("Target FPS must be finite")
    if fps <= 0:
        raise RuntimeError("Target FPS must be greater than zero")
    return fps


def _safe_media_file_name(value):
    file_name = str(value or "").strip()
    if not file_name:
        raise RuntimeError("Missing media filename")
    if Path(file_name).name != file_name:
        raise RuntimeError("Invalid media filename")
    return file_name


def _parse_fps_value(value):
    text = str(value or "").strip()
    if not text or text == "0/0":
        return None
    try:
        if "/" in text:
            numerator, denominator = text.split("/", 1)
            return float(numerator) / float(denominator)
        return float(text)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _probe_video_stream(path):
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,avg_frame_rate",
        "-of", "json", str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("ffprobe failed: " + (proc.stderr or proc.stdout or "").strip())
    try:
        streams = json.loads(proc.stdout).get("streams") or []
        stream = streams[0]
        width = int(stream["width"])
        height = int(stream["height"])
        fps = _parse_fps_value(stream.get("avg_frame_rate"))
    except (IndexError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError("Could not read video stream: " + str(exc))
    if width <= 0 or height <= 0 or fps is None or fps <= 0:
        raise RuntimeError("Could not read video stream metadata")
    return {"width": width, "height": height, "fps": fps}


def _media_has_audio(path):
    cmd = [
        "ffprobe", "-v", "error", "-select_streams", "a:0",
        "-show_entries", "stream=codec_type", "-of", "json", str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("ffprobe failed while checking audio: " + (proc.stderr or proc.stdout or "").strip())
    try:
        return bool((json.loads(proc.stdout).get("streams") or []))
    except (TypeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Could not read audio stream metadata: " + str(exc))


def _format_target_fps(fps):
    return format(float(fps), ".12g")


def _run_video_fps_ffmpeg(source_path, output_path, target_fps):
    cmd = [
        "ffmpeg", "-y", "-i", str(source_path),
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", "fps=fps={}:round=near".format(_format_target_fps(target_fps)),
        "-c:v", "libx264", "-preset", "slow", "-crf", "12",
        "-pix_fmt", "yuv420p", "-c:a", "copy",
        "-movflags", "+faststart", str(output_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + (proc.stderr or proc.stdout or "").strip())


def _validate_converted_video(source_info, output_path, target_fps, source_has_audio):
    if not output_path.exists() or output_path.stat().st_size <= 0:
        raise RuntimeError("Converted video output is empty")
    output_info = _probe_video_stream(output_path)
    if (output_info["width"], output_info["height"]) != (source_info["width"], source_info["height"]):
        raise RuntimeError("Converted video resolution changed unexpectedly")
    if abs(output_info["fps"] - target_fps) > max(0.05, target_fps * 0.001):
        raise RuntimeError("Converted video FPS does not match requested FPS")
    if source_has_audio and not _media_has_audio(output_path):
        raise RuntimeError("Converted video is missing its original audio stream")


def _convert_video_fps_in_place(source_path, target_fps):
    source_info = _probe_video_stream(source_path)
    source_has_audio = _media_has_audio(source_path)
    originals_dir = ensure_originals_folder(source_path.parent)
    if originals_dir is None:
        raise RuntimeError("Cannot overwrite source in this folder")
    ensure_original_by_hash(source_path, originals_dir)

    fd, tmp_name = tempfile.mkstemp(
        prefix="." + source_path.stem + ".convert-",
        suffix=source_path.suffix or ".mp4",
        dir=str(source_path.parent),
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        _run_video_fps_ffmpeg(source_path, tmp_path, target_fps)
        _validate_converted_video(source_info, tmp_path, target_fps, source_has_audio)
        os.replace(tmp_path, source_path)
        normalize_path_permissions(source_path)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            pass


def media_convert_fps_response(data):
    data = data or {}
    folder = str(data.get("folder") or "").strip()
    if not folder:
        return jsonify({"error": "Missing folder"}), 400
    try:
        file_name = _safe_media_file_name(data.get("fileName") or data.get("media"))
        target_fps = _parse_target_fps(data.get("fps"))
        folder_path = safe_join_fs_root(folder)
        if not folder_path.exists() or not folder_path.is_dir():
            return jsonify({"error": "Source folder does not exist"}), 404
        source_path = (folder_path / file_name).resolve()
        if source_path.parent != folder_path.resolve():
            return jsonify({"error": "Invalid media filename"}), 400
        if not source_path.exists() or not source_path.is_file():
            return jsonify({"error": "Media file not found"}), 404
        if source_path.suffix.lower() not in VIDEO_EXTS:
            return jsonify({"error": "FPS conversion is only available for video files"}), 400
        _convert_video_fps_in_place(source_path, target_fps)
        update_media_metadata(folder_path, scoped_filenames=[file_name])
        return jsonify({"ok": True, "fps": target_fps})
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        app_config.debug_print("[media_convert_fps] ERROR:", exc)
        app_config.debug_traceback()
        return jsonify({"error": str(exc)}), 400


def _convert_webp_to_png(folder_path, file_name):
    folder_path = Path(folder_path).resolve()
    source_path = folder_path / file_name
    if source_path.suffix.lower() != ".webp":
        raise RuntimeError("PNG conversion is only available for WebP images")
    if not source_path.exists() or not source_path.is_file():
        raise FileNotFoundError("Media file not found")

    target_name = source_path.stem + ".png"
    target_path = folder_path / target_name
    if target_path.exists():
        raise FileExistsError("Target PNG already exists: " + target_name)

    originals_dir = ensure_originals_folder(folder_path)
    if originals_dir is None:
        raise RuntimeError("Cannot convert media in this folder")
    target_original_path = originals_dir / target_name
    if target_original_path.exists() or target_original_path.is_symlink():
        raise FileExistsError("Target PNG already exists in originals: " + target_name)

    state_path = folder_path / ".webcap_state.json"
    renamed_folder_state = None
    if folder_state_exists(state_path):
        folder_state = read_folder_state(state_path, missing_ok=False)
        renamed_folder_state = _rename_media_key_in_folder_state(folder_state, file_name, target_name)

    ensure_original_by_hash(source_path, originals_dir)

    fd, tmp_name = tempfile.mkstemp(
        prefix="." + source_path.stem + ".convert-",
        suffix=".png",
        dir=str(folder_path),
    )
    os.close(fd)
    tmp_path = Path(tmp_name)
    target_original_created = False
    target_installed = False
    try:
        with Image.open(source_path) as image:
            if bool(getattr(image, "is_animated", False)) and int(getattr(image, "n_frames", 1) or 1) > 1:
                raise RuntimeError("Animated WebP conversion is not supported")
            icc_profile = image.info.get("icc_profile")
            converted = ImageOps.exif_transpose(image)
            converted.load()
            source_size = converted.size
            save_kwargs = {}
            if icc_profile:
                save_kwargs["icc_profile"] = icc_profile
            converted.save(tmp_path, format="PNG", **save_kwargs)

        with Image.open(tmp_path) as check:
            check.load()
            if check.size != source_size:
                raise RuntimeError("Converted PNG dimensions changed unexpectedly")

        shutil.copy2(tmp_path, target_original_path)
        normalize_path_permissions(target_original_path)
        target_original_created = True

        os.replace(tmp_path, target_path)
        normalize_path_permissions(target_path)
        target_installed = True
        source_path.unlink()

        if renamed_folder_state is not None:
            write_folder_state_atomic(state_path, renamed_folder_state)

        return {"fileName": target_name}
    except Exception:
        if target_installed:
            try:
                if target_path.exists():
                    target_path.unlink()
                original_source = originals_dir / file_name
                if original_source.exists() and not source_path.exists():
                    shutil.copy2(original_source, source_path)
                    normalize_path_permissions(source_path)
            except OSError:
                pass
        if target_original_created:
            try:
                target_original_path.unlink()
            except OSError:
                pass
        raise
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def media_convert_webp_png_response(data):
    data = data or {}
    folder = str(data.get("folder") or "").strip()
    file_name = _safe_media_file_name(data.get("fileName") or data.get("media"))
    if not folder:
        return jsonify({"error": "Missing folder"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        if not folder_path.exists() or not folder_path.is_dir():
            return jsonify({"error": "Source folder does not exist"}), 404
        result = _convert_webp_to_png(folder_path, file_name)
        update_media_metadata(folder_path)
        return jsonify({"ok": True, **result})
    except FileNotFoundError as exc:
        return jsonify({"error": str(exc)}), 404
    except FileExistsError as exc:
        return jsonify({"error": str(exc)}), 409
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        app_config.debug_print("[media_convert_webp_png] ERROR:", exc)
        app_config.debug_traceback()
        return jsonify({"error": str(exc)}), 400


def media_flip_horizontal_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = (data.get("fileName") or data.get("media") or "").strip()
    if not folder or not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        src_media = folder_path / file_name
        if not src_media.exists() or not src_media.is_file():
            return jsonify({"error": "Media file not found"}), 404
        ext = src_media.suffix.lower()
        if ext not in {".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".ogg", ".wmv", ".mpg", ".mpeg"}:
            return jsonify({"error": "Flip is only available for video files"}), 400
        originals_dir = ensure_originals_folder(folder_path)
        if originals_dir is None:
            raise RuntimeError("Cannot overwrite source in this folder")
        ensure_original_by_hash(src_media, originals_dir)
        fd, tmp_name = tempfile.mkstemp(
            prefix="." + src_media.stem + ".flip-",
            suffix=src_media.suffix,
            dir=str(src_media.parent),
        )
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            cmd = [
                "ffmpeg", "-y", "-i", str(src_media),
                "-vf", "hflip",
                "-c:v", "libx264",
                "-pix_fmt", "yuv420p",
                "-movflags", "+faststart",
                "-c:a", "copy",
                str(tmp_path)
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0:
                stderr = (proc.stderr or proc.stdout or "").strip()
                return jsonify({"error": "ffmpeg failed: " + stderr}), 400
            os.replace(tmp_path, src_media)
            normalize_path_permissions(src_media)
        except OSError as exc:
            return jsonify({"error": "Failed to replace original: " + str(exc)}), 500
        finally:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except Exception:
                pass
        update_media_metadata(folder_path)
        return jsonify({"ok": True})
    except Exception as e:
        app_config.debug_print("[media_flip_horizontal] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def get_aspect_ratio(width, height):
    from math import gcd

    g = gcd(width, height)
    return f"{width//g}:{height//g}"


def probe_media_metadata(file_path, face_detector=None, selection_pose_analyzers=None):
    ext = file_path.suffix.lower()
    result = {
        "size": file_path.stat().st_size,
        "mtime": int(file_path.stat().st_mtime),
    }
    if ext in {".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".ogg", ".wmv", ".mpg", ".mpeg"}:
        cmd = [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-count_frames",
            "-show_entries",
            "stream=width,height,avg_frame_rate,codec_name,pix_fmt,bit_rate,nb_frames,nb_read_frames",
            "-show_entries",
            "format=duration",
            "-of",
            "json",
            str(file_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        try:
            info = json.loads(proc.stdout)
            stream = info["streams"][0]
            width = stream["width"]
            height = stream["height"]
            result["resolution"] = f"{width}x{height}"
            result["aspect_ratio"] = get_aspect_ratio(width, height)
            result["fps"] = _parse_fps_value(stream.get("avg_frame_rate"))
            result["codec"] = stream.get("codec_name", "")
            result["color_space"] = stream.get("pix_fmt", "")
            result["bitrate"] = int(stream.get("bit_rate", 0)) // 1000 if stream.get("bit_rate") else None
            result["duration"] = float(info["format"]["duration"])
            fps = result.get("fps")
            duration = result.get("duration")
            frame_count = None
            if stream:
                frame_count = stream.get("nb_read_frames") or stream.get("nb_frames")
            if frame_count not in (None, "", "n/a"):
                try:
                    result["frame_count"] = int(frame_count)
                except Exception:
                    result["frame_count"] = None
            else:
                result["frame_count"] = None
            if result["frame_count"] is None and fps is not None and duration is not None:
                try:
                    result["frame_count"] = int(round(float(fps) * float(duration)))
                except Exception as e:
                    result["frame_count_estimate_error"] = str(e)
        except Exception as e:
            result["error"] = str(e)
    elif ext in {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"}:
        cmd = [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "json",
            str(file_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        try:
            info = json.loads(proc.stdout)
            stream = info["streams"][0]
            width = stream["width"]
            height = stream["height"]
            result["resolution"] = f"{width}x{height}"
            result["aspect_ratio"] = get_aspect_ratio(width, height)
        except Exception as e:
            result["error"] = str(e)
        if is_scene_complexity_image(file_path):
            try:
                result["scene_complexity"] = analyze_image_scene_complexity(file_path)
            except Exception as e:
                result["scene_complexity"] = {
                    "bucket": "unknown",
                    "score": 0.0,
                    "method": SCENE_COMPLEXITY_METHOD,
                    "version": SCENE_COMPLEXITY_VERSION,
                    "error": str(e),
                }
        if face_detector is not None and is_face_focus_image(file_path):
            try:
                result["face_focus"] = analyze_image_face_focus(file_path, face_detector)
            except Exception as e:
                result["face_focus"] = {
                    "bucket": "unknown",
                    "face_count": 0,
                    "error": str(e),
                }
        if selection_pose_analyzers is not None and is_selection_pose_image(file_path):
            try:
                result["selection_pose"] = analyze_image_selection_pose(file_path, selection_pose_analyzers)
            except Exception as e:
                result["selection_pose"] = {
                    "version": SELECTION_POSE_VERSION,
                    "face_direction": "unknown",
                    "expression_primary": "unknown",
                    "expressions": [],
                    "body_orientation": "unknown",
                    "pose_class": "unknown",
                    "arm_position": "unknown",
                    "error": str(e),
                }
    return result


def write_media_metadata_file(metadata_path, metadata):
    metadata_path = Path(metadata_path)
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=metadata_path.parent,
            prefix=metadata_path.name + ".",
            suffix=".tmp",
            delete=False,
        ) as f:
            tmp_path = Path(f.name)
            json.dump(metadata, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, metadata_path)
        normalize_path_permissions(metadata_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass



def merge_technical_media_metadata(folder_path, results):
    """Merge a bounded batch under Prep's existing metadata lock and atomic writer.

    Preserve expensive analysis only for identical source bytes. This method
    never calls the scene-complexity, pose, face, or vision analysis paths.
    """
    folder_path = Path(folder_path)
    metadata_path = folder_path / "media_metadata.json"
    with _media_metadata_lock:
        if metadata_path.is_symlink():
            raise ValueError(f"Refusing symlinked media_metadata.json: {metadata_path}")
        if metadata_path.exists():
            with open(metadata_path, "r", encoding="utf-8") as handle:
                metadata = json.load(handle)
            if not isinstance(metadata, dict):
                raise ValueError(f"media_metadata.json must contain an object: {metadata_path}")
        else:
            metadata = {}
        for name, details in results.items():
            if Path(name).name != name or not isinstance(details, dict):
                raise ValueError("Invalid technical metadata entry.")
            previous = metadata.get(name)
            same_file = (isinstance(previous, dict)
                         and previous.get("mtime") == details.get("mtime")
                         and previous.get("size") == details.get("size"))
            # Curator-authored labels survive technical re-probes after media edits.
            curated = {key: previous[key] for key in ("rating", "tags")
                       if isinstance(previous, dict) and key in previous}
            metadata[name] = ({**previous, **details} if same_file
                              else {**details, **curated})
        if results:
            write_media_metadata_file(metadata_path, metadata)
    return len(results)


def set_media_metadata_analysis_block(folder_path, file_name, block_name, block, model_collection=None):
    folder_path = Path(folder_path)
    file_name = str(file_name or "").strip()
    block_name = str(block_name or "").strip()
    if not file_name or Path(file_name).name != file_name:
        raise ValueError("Media metadata block requires a file in the selected folder.")
    if not block_name:
        raise ValueError("Media metadata block name is required.")
    if not isinstance(block, dict):
        raise ValueError("Media metadata analysis block must be an object.")

    media_path = folder_path / file_name
    if not media_path.exists() or not media_path.is_file():
        raise FileNotFoundError("Media file not found")

    metadata_path = folder_path / "media_metadata.json"
    with _media_metadata_lock:
        if metadata_path.exists():
            with open(metadata_path, "r", encoding="utf-8") as handle:
                metadata = json.load(handle)
            if not isinstance(metadata, dict):
                raise RuntimeError("media_metadata.json must contain an object.")
        else:
            metadata = {}

        current = metadata.get(file_name)
        info = dict(current) if isinstance(current, dict) else {}
        stat = media_path.stat()
        info["mtime"] = int(stat.st_mtime)
        info["size"] = int(stat.st_size)
        if model_collection:
            # One current observation/attempt for each model, written atomically
            # with the active compatibility block. Preserve a legacy active Sight.
            model = str(block.get("model") or "").strip()
            if not model:
                raise ValueError("Per-model metadata requires a model identity.")
            slots = dict(info.get(model_collection) or {})
            previous = info.get(block_name)
            if isinstance(previous, dict) and str(previous.get("model") or "").strip():
                slots.setdefault(str(previous["model"]), dict(previous))
            slots[model] = dict(block)
            info[model_collection] = slots
        info[block_name] = dict(block)
        metadata[file_name] = info
        write_media_metadata_file(metadata_path, metadata)
        return dict(info[block_name])


def _update_media_metadata_locked(folder_path, include_face_focus=False, include_selection_pose=False, scoped_filenames=None, summary=None):
    folder_path = Path(folder_path)
    metadata_path = folder_path / "media_metadata.json"
    if metadata_path.exists():
        with open(metadata_path, "r", encoding="utf-8") as f:
            metadata = json.load(f)
    else:
        metadata = {}
    face_detector = None
    selection_pose_analyzers = None
    pending_entries = []
    checked_count = 0
    scoped_filename_set = None
    if scoped_filenames:
        scoped_filename_set = {str(name or "").strip() for name in scoped_filenames if str(name or "").strip()}
    for entry in folder_path.iterdir():
        if not entry.is_file() or entry.suffix.lower() not in MEDIA_ALL_EXTS or is_transient_media_name(entry.name):
            continue
        if scoped_filename_set is not None and entry.name not in scoped_filename_set:
            continue
        checked_count += 1
        key = entry.name
        stat = entry.stat()
        mtime = int(stat.st_mtime)
        size = stat.st_size
        cached = metadata.get(key)
        cached_face_focus = cached.get("face_focus") if isinstance(cached, dict) else None
        cached_has_current_face_focus = (
            isinstance(cached_face_focus, dict)
            and cached_face_focus.get("version") == FACE_FOCUS_VERSION
        )
        cached_selection_pose = cached.get("selection_pose") if isinstance(cached, dict) else None
        cached_has_current_selection_pose = (
            isinstance(cached_selection_pose, dict)
            and cached_selection_pose.get("version") == SELECTION_POSE_VERSION
        )
        cached_scene_complexity = cached.get("scene_complexity") if isinstance(cached, dict) else None
        cached_has_current_scene_complexity = (
            isinstance(cached_scene_complexity, dict)
            and cached_scene_complexity.get("version") == SCENE_COMPLEXITY_VERSION
        )
        needs_face_focus = bool(include_face_focus) and is_face_focus_image(entry) and not cached_has_current_face_focus
        needs_selection_pose = bool(include_selection_pose) and is_selection_pose_image(entry) and not cached_has_current_selection_pose
        needs_scene_complexity = is_scene_complexity_image(entry) and not cached_has_current_scene_complexity
        if cached and cached.get("mtime") == mtime and cached.get("size") == size and not needs_face_focus and not needs_selection_pose and not needs_scene_complexity:
            continue
        pending_entries.append(entry)
    optional_analysis_warnings = []
    face_focus_unavailable = False
    selection_pose_unavailable = False
    if include_face_focus and any(is_face_focus_image(entry) for entry in pending_entries):
        try:
            face_detector = get_face_focus_detector()
        except Exception as exc:
            face_focus_unavailable = True
            message = "Face Focus analysis unavailable: " + str(exc)
            logger.warning(message)
            optional_analysis_warnings.append(message)
    if include_selection_pose and any(is_selection_pose_image(entry) for entry in pending_entries):
        try:
            selection_pose_analyzers = get_selection_pose_analyzers()
        except Exception as exc:
            selection_pose_unavailable = True
            message = "MediaPipe selection analysis unavailable: " + str(exc)
            logger.warning(message)
            optional_analysis_warnings.append(message)
    generated_count = 0
    for entry in pending_entries:
        cached = metadata.get(entry.name)
        stat = entry.stat()
        unchanged = (
            isinstance(cached, dict)
            and cached.get("mtime") == int(stat.st_mtime)
            and cached.get("size") == stat.st_size
        )
        cached_scene_complexity = cached.get("scene_complexity") if isinstance(cached, dict) else None
        scene_complexity_current = (
            isinstance(cached_scene_complexity, dict)
            and cached_scene_complexity.get("version") == SCENE_COMPLEXITY_VERSION
        )
        needs_scene_complexity = is_scene_complexity_image(entry) and not scene_complexity_current
        needs_face_focus = (
            bool(include_face_focus)
            and is_face_focus_image(entry)
            and not (
                isinstance(cached, dict)
                and isinstance(cached.get("face_focus"), dict)
                and cached["face_focus"].get("version") == FACE_FOCUS_VERSION
            )
        )
        needs_selection_pose = (
            bool(include_selection_pose)
            and is_selection_pose_image(entry)
            and not (
                isinstance(cached, dict)
                and isinstance(cached.get("selection_pose"), dict)
                and cached["selection_pose"].get("version") == SELECTION_POSE_VERSION
            )
        )
        if (
            unchanged
            and not needs_scene_complexity
            and (not needs_face_focus or face_focus_unavailable)
            and (not needs_selection_pose or selection_pose_unavailable)
        ):
            continue
        next_info = probe_media_metadata(entry, face_detector, selection_pose_analyzers)
        if unchanged and isinstance(cached, dict) and isinstance(cached.get("vision_sight"), dict):
            next_info["vision_sight"] = cached["vision_sight"]
        if unchanged and isinstance(cached, dict) and isinstance(cached.get("vision_sights"), dict):
            next_info["vision_sights"] = cached["vision_sights"]
        if unchanged and isinstance(cached, dict) and isinstance(cached.get("vision_sight_attempt"), dict):
            next_info["vision_sight_attempt"] = cached["vision_sight_attempt"]
        if unchanged and isinstance(cached, dict) and isinstance(cached.get("vision_sight_attempts"), dict):
            next_info["vision_sight_attempts"] = cached["vision_sight_attempts"]
        metadata[entry.name] = next_info
        generated_count += 1
        if (include_face_focus and is_face_focus_image(entry)) or (include_selection_pose and is_selection_pose_image(entry)):
            write_media_metadata_file(metadata_path, metadata)
    to_remove = [k for k in metadata if not (folder_path / k).exists() or is_transient_media_name(k)]
    for k in to_remove:
        del metadata[k]
    if generated_count or to_remove or not metadata_path.exists():
        write_media_metadata_file(metadata_path, metadata)
    if summary is not None:
        summary.update({
            "checked": checked_count,
            "pending": len(pending_entries),
            "generated": generated_count,
            "removed": len(to_remove),
            "optionalAnalysisWarnings": optional_analysis_warnings,
            # This is the revision of the exact metadata snapshot returned here,
            # captured while the existing metadata lock is held.
            "revision": str(metadata_path.stat().st_mtime_ns),
        })
    return metadata


def update_media_metadata(folder_path, include_face_focus=False, include_selection_pose=False, scoped_filenames=None, summary=None):
    with _media_metadata_lock:
        return _update_media_metadata_locked(
            folder_path,
            include_face_focus=include_face_focus,
            include_selection_pose=include_selection_pose,
            scoped_filenames=scoped_filenames,
            summary=summary,
        )


def color_suggestions_response(rel_path, file_name):
    rel_path = str(rel_path or "").strip()
    file_name = str(file_name or "").strip()
    try:
        if not file_name:
            return jsonify({"error": "Missing file argument."}), 400
        if Path(file_name).name != file_name:
            return jsonify({"error": "Color suggestions require a file in the selected folder."}), 400

        folder_path = safe_join_fs_root(rel_path)
        if not folder_path.exists() or not folder_path.is_dir():
            return jsonify({"error": f"Folder does not exist: {rel_path}"}), 404

        file_path = folder_path / file_name
        if not file_path.exists() or not file_path.is_file() or is_transient_media_name(file_name):
            return jsonify({"error": f"Media file does not exist: {file_name}"}), 404
        if not is_color_suggestion_image(file_path):
            return jsonify({"error": "Color suggestions currently support still images only."}), 400

        metadata = update_media_metadata(folder_path, scoped_filenames=[file_name])
        info = metadata.get(file_name)
        if not isinstance(info, dict):
            raise RuntimeError(f"Metadata missing for media file: {file_name}")

        cached = info.get("color_suggestions")
        if not isinstance(cached, dict) or cached.get("version") != COLOR_SUGGESTIONS_VERSION:
            cached = analyze_image_color_suggestions(file_path)
            set_media_metadata_analysis_block(folder_path, file_name, "color_suggestions", cached)

        payload = dict(cached)
        payload["file"] = file_name
        return jsonify(payload)
    except Exception as exc:
        logger.exception("COLOR SUGGESTIONS FAILED for %r / %r: %s", rel_path, file_name, exc)
        return jsonify({"error": str(exc)}), 500



def media_restore_response(data):
    data = data or {}
    app_config.debug_print("[caption_restore] Restore request received.")
    folder = data.get("folder", "").strip()
    file_name = data.get("fileName", "").strip()
    if not folder or not file_name:
        app_config.debug_print("[caption_restore] Missing required parameters.")
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        result = restore_original_media(folder_path, file_name)
        if result == "not_found":
            return jsonify({"error": "Original media not found in originals"}), 404
        if result == "exists":
            return jsonify({"error": "Media file already exists in set; restore will not overwrite."}), 409
        return jsonify({"ok": True})
    except Exception as e:
        app_config.debug_print("[caption_restore] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_reset_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = data.get("fileName", "").strip()
    if not folder or not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        ok = restore_original_media_video_only(folder_path, file_name)
        if not ok:
            return jsonify({"error": "Original media not found in originals"}), 404
        return jsonify({"ok": True})
    except Exception as e:
        app_config.debug_print("[caption_reset] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_crop_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = (data.get("fileName") or data.get("media") or "").strip()
    if not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        image_data_url = data.get("imageDataUrl")
        if image_data_url:
            result = crop_image_data_url_in_place(folder_path, file_name, image_data_url)
        else:
            result = crop_image_in_place(folder_path, file_name, data.get("crop"))
        # Keep cached media_metadata.json in sync immediately after in-place crop.
        update_media_metadata(folder_path)
        return jsonify({"ok": True, **result})
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        app_config.debug_print("[media_crop] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_inpaint_response(data):
    data = data or {}
    folder = str(data.get("folder") or "").strip()
    file_name = str(data.get("fileName") or "").strip()
    if not file_name:
        return jsonify({"error": "Missing media filename"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        result = inpaint_image_in_place(folder_path, file_name, data.get("maskDataUrl"))
        update_media_metadata(folder_path, scoped_filenames=[file_name])
        return jsonify({"ok": True, **result})
    except FileNotFoundError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        logger.exception("REMOVE OBJECT FAILED for %r / %r: %s", folder, file_name, exc)
        return jsonify({"error": str(exc)}), 500


def media_image_transform_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = (data.get("fileName") or data.get("media") or "").strip()
    operation = data.get("operation")
    if not file_name or not operation:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        result = transform_image_in_place(folder_path, file_name, operation)
        update_media_metadata(folder_path)
        return jsonify({"ok": True, **result})
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        app_config.debug_print("[media_image_transform] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_remove_background_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = (data.get("fileName") or data.get("media") or "").strip()
    if not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        result = remove_background_in_place(folder_path, file_name)
        update_media_metadata(folder_path)
        return jsonify({"ok": True, **result})
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        app_config.debug_print("[media_remove_background] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_blur_background_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = (data.get("fileName") or data.get("media") or "").strip()
    if not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        result = blur_background_in_place(folder_path, file_name)
        update_media_metadata(folder_path)
        return jsonify({"ok": True, **result})
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        app_config.debug_print("[media_blur_background] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_prune_response(data):
    data = data or {}
    folder = data.get("folder", "").strip()
    file_name = data.get("media", "").strip()
    if not folder or not file_name:
        return jsonify({"error": "Missing required parameters"}), 400
    try:
        folder_path = safe_join_fs_root(folder)
        originals_path = folder_path / "originals"
        originals_path.mkdir(exist_ok=True)
        normalize_path_permissions(originals_path)
        src_media = folder_path / file_name
        if not src_media.exists() or not src_media.is_file():
            return jsonify({"error": "Media file not found"}), 404

        def find_unique_pruned_name(base_name, ext, originals_path):
            candidate = originals_path / (f"pruned_{base_name}{ext}")
            if not candidate.exists():
                return candidate.name
            i = 1
            while True:
                candidate = originals_path / (f"pruned_{base_name}-{i}{ext}")
                if not candidate.exists():
                    return candidate.name
                i += 1

        base = Path(file_name).stem
        ext = Path(file_name).suffix
        dst_media_name = find_unique_pruned_name(base, ext, originals_path)
        dst_media = originals_path / dst_media_name

        if dst_media.exists():
            raise Exception(f"Destination already exists: {dst_media}")
        shutil.move(str(src_media), str(dst_media))
        normalize_path_permissions(dst_media)

        src_caption = folder_path / (Path(file_name).stem + ".txt")
        dst_caption = originals_path / (Path(dst_media_name).stem + ".txt")
        if src_caption.exists():
            with open(src_caption, "r", encoding="utf-8") as fsrc, open(dst_caption, "w", encoding="utf-8") as fdst:
                fdst.write(fsrc.read())
            normalize_path_permissions(dst_caption)
            src_caption.unlink()

        return jsonify({"ok": True})
    except Exception as e:
        app_config.debug_print("[caption_prune] ERROR:", e)
        app_config.debug_traceback()
        return jsonify({"error": str(e)}), 400


def media_metadata_response(rel_path, include_face_focus=False, include_selection_pose=False, scoped_filenames=None):
    rel_path = (rel_path or "").strip()
    try:
        folder_path = safe_join_fs_root(rel_path)
        if not folder_path.exists() or not folder_path.is_dir():
            return jsonify({"error": f"Folder does not exist: {rel_path}"}), 404
        metadata_summary = {}
        metadata_dict = run_with_directory_repair(
            folder_path,
            lambda: update_media_metadata(
                folder_path,
                include_face_focus=include_face_focus,
                include_selection_pose=include_selection_pose,
                scoped_filenames=scoped_filenames,
                summary=metadata_summary,
            ),
        )
        print(
            "[metadata] Checked {checked} media file(s); pending {pending}; generated {generated}; removed {removed}.".format(
                checked=metadata_summary.get("checked", 0),
                pending=metadata_summary.get("pending", 0),
                generated=metadata_summary.get("generated", 0),
                removed=metadata_summary.get("removed", 0),
            ),
            flush=True,
        )
        metadata_list = []
        for filename, info in metadata_dict.items():
            record = {
                "file": filename,
                "resolution": info.get("resolution", "-"),
                "fps": f"{info['fps']:.2f}" if info.get("fps") else "-",
                "aspect": info.get("aspect_ratio", "-"),
                "size": f"{info['size'] / (1024*1024):.2f} MB" if info.get("size") else "-",
                "bitrate": f"{info['bitrate']} kbps" if info.get("bitrate") else "-",
                "codec": info.get("codec", "-"),
                "color": info.get("color_space", "-"),
                "duration": f"{info['duration']:.2f}s" if info.get("duration") else "-",
                "frames": info.get("frame_count", "-"),
            }
            face_focus = info.get("face_focus") if isinstance(info.get("face_focus"), dict) else None
            if face_focus:
                record["face_focus"] = face_focus
                record["face_focus_bucket"] = face_focus.get("bucket", "unknown")
                record["face_count"] = face_focus.get("face_count", 0)
                record["largest_face_height_pct"] = face_focus.get("largest_height_pct")
                record["largest_face_area_pct"] = face_focus.get("largest_area_pct")
                record["largest_face_score"] = face_focus.get("largest_score")
            selection_pose = info.get("selection_pose") if isinstance(info.get("selection_pose"), dict) else None
            if selection_pose:
                record["selection_pose"] = selection_pose
                record["selection_pose_face_direction"] = selection_pose.get("face_direction", "unknown")
                record["selection_pose_expression_primary"] = selection_pose.get("expression_primary", "unknown")
                record["selection_pose_expressions"] = list(selection_pose.get("expressions", []) or [])
                record["selection_pose_body_orientation"] = selection_pose.get("body_orientation", "unknown")
                record["selection_pose_pose_class"] = selection_pose.get("pose_class", "unknown")
                record["selection_pose_arm_position"] = selection_pose.get("arm_position", "unknown")
            vision_sight = info.get("vision_sight") if isinstance(info.get("vision_sight"), dict) else None
            if vision_sight:
                record["vision_sight"] = {
                    "version": vision_sight.get("version"),
                    "model": str(vision_sight.get("model") or ""),
                    "description": str(vision_sight.get("description") or ""),
                    "inventory": dict(vision_sight.get("inventory") or {}),
                }
            color_suggestions = info.get("color_suggestions") if isinstance(info.get("color_suggestions"), dict) else None
            if color_suggestions and color_suggestions.get("version") == COLOR_SUGGESTIONS_VERSION:
                record["color_suggestions"] = color_suggestions
            scene_complexity = info.get("scene_complexity") if isinstance(info.get("scene_complexity"), dict) else None
            if scene_complexity:
                score = scene_complexity.get("score")
                record["scene_complexity"] = scene_complexity
                record["scene_complexity_bucket"] = scene_complexity.get("bucket", "unknown")
                record["scene_complexity_score"] = score
                if isinstance(score, (int, float)):
                    record["scene_complexity_label"] = f"{scene_complexity.get('bucket', 'unknown').title()} ({round(float(score) * 100):d}%)"
                else:
                    record["scene_complexity_label"] = str(scene_complexity.get("bucket", "unknown")).title()
                record["scene"] = record["scene_complexity_label"]
            metadata_list.append(record)
        response = jsonify(metadata_list)
        response.headers["X-WebCap-Metadata-Checked"] = str(metadata_summary.get("checked", 0))
        response.headers["X-WebCap-Metadata-Pending"] = str(metadata_summary.get("pending", 0))
        response.headers["X-WebCap-Metadata-Generated"] = str(metadata_summary.get("generated", 0))
        response.headers["X-WebCap-Metadata-Revision"] = metadata_summary["revision"]
        response.headers["X-WebCap-Metadata-Removed"] = str(metadata_summary.get("removed", 0))
        warnings = metadata_summary.get("optionalAnalysisWarnings") or []
        if warnings:
            response.headers["X-WebCap-Optional-Analysis-Warnings"] = json.dumps(warnings)
        return response
    except Exception as e:
        logger.exception("MEDIA METADATA FAILED for %r: %s", rel_path, e)
        return jsonify({"error": str(e)}), 500
