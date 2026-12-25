"""
config.py

Centralized config and root path logic for the backend.
"""

from pathlib import Path, PureWindowsPath
import json
import copy
import os
import re
import tempfile
import traceback
import sys

from .permissions import normalize_path_permissions
from .training_profiles import PROFILE_IDS

CONFIG_PATH = Path(__file__).resolve().parents[1] / 'config.json'
CONFIG_EXAMPLE_PATH = Path(__file__).resolve().parents[1] / 'config.example.json'

config = {}
FS_ROOT = Path(".")
FS_DEBUG = False

H3_CALIBRATION_FRAMES = {"17", "34", "68"}
H3_CALIBRATION_ASPECTS = {"169", "square", "43"}
H3_CALIBRATION_MAX_SHAPES = {
    "square": (768, 768), "43": (1024, 768), "169": (1344, 768),
}

def debug_print(*args, **kwargs):
    if FS_DEBUG:
        print(*args, **kwargs)


def debug_traceback():
    if FS_DEBUG:
        traceback.print_exc()


def _as_clean_str(value, field_name):
    text = str(value or "").strip()
    if not text:
        raise ValueError(f"Missing or empty {field_name}")
    return text


def load_default_requirements_block():
    try:
        with open(CONFIG_EXAMPLE_PATH, 'r', encoding='utf-8') as f:
            raw = json.load(f)
        requirements = raw.get('requirements')
        if isinstance(requirements, dict):
            return copy.deepcopy(requirements)
    except Exception:
        pass
    return {}


def requirement_defaults_are_empty(payload):
    requirements = payload.get('requirements') if isinstance(payload, dict) else None
    if not isinstance(requirements, dict):
        return True
    items = requirements.get('items')
    keywords = requirements.get('keywordsByItem')
    has_items = isinstance(items, list) and len(items) > 0
    has_keywords = isinstance(keywords, dict) and len(keywords) > 0
    return not (has_items or has_keywords)


def apply_requirement_defaults(payload):
    normalized = copy.deepcopy(payload) if isinstance(payload, dict) else {}
    if requirement_defaults_are_empty(normalized):
        defaults = load_default_requirements_block()
        if defaults:
            existing = normalized.get('requirements') if isinstance(normalized.get('requirements'), dict) else {}
            merged = copy.deepcopy(defaults)
            merged.update(existing)
            normalized['requirements'] = merged
    return normalized


def _normalize_requirement_term_key(value):
    return re.sub(r"\s+", " ", str(value or "").strip()).lower()


def _normalize_wrapper_affix_value(value):
    return re.sub(r"\s+", " ", str(value or "").replace("\r", " ").replace("\n", " ").strip())


def _validate_h3_calibration(value):
    if not isinstance(value, dict):
        raise ValueError("Config.training.h3_calibration must be an object.")
    if set(value) - {"hardware", "results", "safe_shapes"}:
        raise ValueError("Config.training.h3_calibration has unsupported fields.")
    hardware = value.get("hardware")
    if not isinstance(hardware, dict) or set(hardware) != {"total_ram_mib", "gpu_model", "total_vram_mib"}:
        raise ValueError("Config.training.h3_calibration.hardware must contain exactly total_ram_mib, gpu_model, and total_vram_mib.")
    total_ram = hardware.get("total_ram_mib")
    total_vram = hardware.get("total_vram_mib")
    gpu_model = str(hardware.get("gpu_model") or "").strip()
    if any(isinstance(item, bool) or not isinstance(item, int) or item <= 0 for item in (total_ram, total_vram)) or not gpu_model:
        raise ValueError("Config.training.h3_calibration.hardware values are invalid.")
    results = value.get("results")
    if not isinstance(results, dict):
        raise ValueError("Config.training.h3_calibration.results must be an object.")
    plan_path = Path(__file__).resolve().parents[2] / "scripts" / "h3_shape_probe_plan.json"
    try:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        valid_keys = {
            str(ladder["frames"]) + "f/" + str(ladder["aspect"]) + "-" + str(shape[0]) + "x" + str(shape[1])
            for ladder in plan["ladders"] for shape in ladder["shapes"]
        }
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise RuntimeError("Could not read the authoritative H3 probe plan for config validation.") from error
    normalized_results = {}
    for key, result in results.items():
        if key not in valid_keys:
            raise ValueError("Config.training.h3_calibration.results has an unknown candidate: " + str(key))
        if not isinstance(result, dict) or result.get("status") not in {"completed", "oom", "unsafe_slow", "unsafe_vram"}:
            raise ValueError("Each persisted H3 calibration result must have a conclusive status.")
        allowed = {"status", "median_step_seconds", "minimum_gpu_free_mib", "peak_gpu_memory_mib", "spill_evidence"}
        if set(result) - allowed:
            raise ValueError("A persisted H3 calibration result has unsupported fields.")
        normalized = {"status": result["status"]}
        for field in ("minimum_gpu_free_mib", "peak_gpu_memory_mib"):
            if field in result:
                if isinstance(result[field], bool) or not isinstance(result[field], int) or result[field] < 0:
                    raise ValueError("Persisted H3 calibration measurements must be non-negative integers.")
                normalized[field] = result[field]
        if "median_step_seconds" in result:
            if isinstance(result["median_step_seconds"], bool) or not isinstance(result["median_step_seconds"], (int, float)) or result["median_step_seconds"] <= 0:
                raise ValueError("Persisted H3 calibration median_step_seconds must be positive.")
            normalized["median_step_seconds"] = float(result["median_step_seconds"])
        if result["status"] == "completed" and "median_step_seconds" not in normalized:
            raise ValueError("Completed H3 calibration results require median_step_seconds.")
        if "spill_evidence" in result:
            if not isinstance(result["spill_evidence"], bool):
                raise ValueError("Persisted H3 calibration spill_evidence must be true or false.")
            normalized["spill_evidence"] = result["spill_evidence"]
        normalized_results[key] = normalized
    source_shapes = value.get("safe_shapes")
    if source_shapes is None:
        return {"hardware": {"total_ram_mib": total_ram, "gpu_model": gpu_model, "total_vram_mib": total_vram}, "results": normalized_results}
    if not isinstance(source_shapes, dict):
        raise ValueError("Config.training.h3_calibration.safe_shapes must be an object.")
    safe_shapes = {}
    for raw_frames, by_aspect in source_shapes.items():
        frames = str(raw_frames)
        if frames not in H3_CALIBRATION_FRAMES:
            raise ValueError("Config.training.h3_calibration.safe_shapes has an unsupported frame count: " + frames)
        if not isinstance(by_aspect, dict):
            raise ValueError("Each Config.training.h3_calibration.safe_shapes entry must be an object.")
        normalized_aspects = {}
        for aspect, raw_shape in by_aspect.items():
            aspect = str(aspect)
            if aspect not in H3_CALIBRATION_ASPECTS:
                raise ValueError("Config.training.h3_calibration.safe_shapes has an unsupported aspect: " + aspect)
            if not isinstance(raw_shape, list) or len(raw_shape) != 2:
                raise ValueError("Each calibrated H3 shape must be a two-value array.")
            try:
                width, height = (int(raw_shape[0]), int(raw_shape[1]))
            except (TypeError, ValueError):
                raise ValueError("Each calibrated H3 shape must contain integer dimensions.")
            if width <= 0 or height <= 0 or width % 32 or height % 32:
                raise ValueError("Each calibrated H3 shape must use positive dimensions divisible by 32.")
            if aspect == "square" and width != height:
                raise ValueError("A calibrated square H3 shape must have equal dimensions.")
            if aspect in ("169", "43") and width <= height:
                raise ValueError("A calibrated landscape H3 shape must be wider than tall.")
            maximum = H3_CALIBRATION_MAX_SHAPES[aspect]
            if width > maximum[0] or height > maximum[1]:
                raise ValueError(
                    "A calibrated H3 shape exceeds the app-owned model/probe envelope "
                    + str(maximum[0]) + "x" + str(maximum[1]) + "."
                )
            normalized_aspects[aspect] = [width, height]
        safe_shapes[frames] = normalized_aspects
    return {"hardware": {"total_ram_mib": total_ram, "gpu_model": gpu_model, "total_vram_mib": total_vram}, "results": normalized_results, "safe_shapes": safe_shapes}


def validate_config_payload(payload):
    if not isinstance(payload, dict):
        raise ValueError("Config must be a JSON object.")

    out = copy.deepcopy(payload)
    filesystem = out.get("filesystem")
    if not isinstance(filesystem, dict):
        raise ValueError("Config.filesystem must be an object.")

    root = _as_clean_str(filesystem.get("root"), "filesystem.root")
    output_root = str(filesystem.get("output_root") or "").strip()
    app_data_root = str(filesystem.get("app_data_root") or "").strip()
    if app_data_root and not Path(app_data_root).expanduser().is_absolute():
        raise ValueError("Config.filesystem.app_data_root must be blank or an absolute path.")
    models = str(filesystem.get("models") or "").strip()
    out["filesystem"] = {
        "root": root,
        "output_root": output_root,
        "app_data_root": app_data_root,
        "models": models,
    }

    # Shared rating dimensions are optional presets; each Set owns its additions.
    raw_dimensions = out.get("evaluation_rating_dimensions", [])
    if not isinstance(raw_dimensions, list):
        raise ValueError("Config.evaluation_rating_dimensions must be a list.")
    dimensions, seen_ids, seen_names = [], set(), set()
    for item in raw_dimensions:
        if not isinstance(item, dict):
            raise ValueError("Each global rating dimension must be an object.")
        identifier, label = str(item.get("id") or "").strip(), str(item.get("label") or "").strip()
        if not identifier or len(identifier) > 64 or not label or len(label) > 80 or any(ord(ch) < 32 for ch in label):
            raise ValueError("Global rating dimensions require an ID and a short name.")
        if label.casefold() == "overall" or identifier in seen_ids or label.casefold() in seen_names:
            raise ValueError("Global rating dimensions must have unique IDs and names other than Overall.")
        seen_ids.add(identifier)
        seen_names.add(label.casefold())
        dimensions.append({"id": identifier, "label": label})
    out["evaluation_rating_dimensions"] = dimensions

    out["debug"] = bool(out.get("debug", False))

    theme = str(out.get("theme") or "light").strip().lower()
    if theme not in {"light", "dark"}:
        raise ValueError("Config.theme must be light or dark.")
    out["theme"] = theme

    director_model = out.get("director_model", "")
    if not isinstance(director_model, str):
        raise ValueError("Config.director_model must be a string.")
    out["director_model"] = director_model.strip()
    out["auto_schema_model"] = out.get("auto_schema_model") is True

    vision_model = out.get("vision_model", "")
    if not isinstance(vision_model, str):
        raise ValueError("Config.vision_model must be a string.")
    out["vision_model"] = vision_model.strip()

    working_model_profile = out.get("working_model_profile", "")
    if not isinstance(working_model_profile, str):
        raise ValueError("Config.working_model_profile must be a string.")
    out["working_model_profile"] = working_model_profile.strip()

    generate_model = out.get("generate_model", "")
    if not isinstance(generate_model, str):
        raise ValueError("Config.generate_model must be a string.")
    out["generate_model"] = generate_model.strip()

    training = out.get("training")
    if training is None:
        training = {}
    if not isinstance(training, dict):
        raise ValueError("Config.training must be an object when provided.")
    normalized_training = {}
    for key in ("diffusion_pipe_wsl", "activate_script", "wsl_distribution", "conda_executable", "conda_environment"):
        if key in training:
            normalized_training[key] = str(training.get(key) or "").strip()
    h3_split_cache_phase = training.get("h3_split_cache_phase", False)
    if not isinstance(h3_split_cache_phase, bool):
        raise ValueError("Config.training.h3_split_cache_phase must be true or false.")
    normalized_training["h3_split_cache_phase"] = h3_split_cache_phase
    repeat_reference_epochs = training.get("repeat_reference_epochs", 90)
    if isinstance(repeat_reference_epochs, bool) or not isinstance(repeat_reference_epochs, int) or repeat_reference_epochs <= 0:
        raise ValueError("Config.training.repeat_reference_epochs must be a positive integer.")
    normalized_training["repeat_reference_epochs"] = repeat_reference_epochs
    test_copy_roots = training.get("test_copy_roots", {})
    if not isinstance(test_copy_roots, dict):
        raise ValueError("Config.training.test_copy_roots must be an object.")
    supported_test_copy_roots = ("h3", "krea2", "wan21", "hi", "lo")
    unknown_test_copy_roots = set(test_copy_roots) - set(supported_test_copy_roots)
    if unknown_test_copy_roots:
        raise ValueError("Config.training.test_copy_roots has an unknown stage: " + str(sorted(unknown_test_copy_roots)[0]))
    normalized_training["test_copy_roots"] = {
        stage: str(test_copy_roots.get(stage) or "").strip()
        for stage in supported_test_copy_roots
    }
    raw_test_copy_subfolder = training.get("test_copy_subfolder", "")
    if not isinstance(raw_test_copy_subfolder, str):
        raise ValueError("Config.training.test_copy_subfolder must be a string.")
    test_copy_subfolder = raw_test_copy_subfolder.strip()
    if test_copy_subfolder and (
        test_copy_subfolder in (".", "..")
        or "/" in test_copy_subfolder
        or "\\" in test_copy_subfolder
        or PureWindowsPath(test_copy_subfolder).is_absolute()
        or PureWindowsPath(test_copy_subfolder).drive
    ):
        raise ValueError("Config.training.test_copy_subfolder must be one directory name.")
    normalized_training["test_copy_subfolder"] = test_copy_subfolder
    enabled_profiles = training.get("enabled_profiles", list(PROFILE_IDS))
    if not isinstance(enabled_profiles, list):
        raise ValueError("Config.training.enabled_profiles must be an array.")
    normalized_enabled_profiles = []
    for raw_profile_id in enabled_profiles:
        profile_id = str(raw_profile_id or "").strip().lower()
        if profile_id not in PROFILE_IDS:
            raise ValueError("Unknown training profile in Config.training.enabled_profiles: " + profile_id)
        if profile_id not in normalized_enabled_profiles:
            normalized_enabled_profiles.append(profile_id)
    if not normalized_enabled_profiles:
        raise ValueError("At least one training profile must be enabled.")
    normalized_training["enabled_profiles"] = normalized_enabled_profiles
    if "h3_calibration" in training:
        normalized_training["h3_calibration"] = _validate_h3_calibration(training["h3_calibration"])
    if normalized_training:
        out["training"] = normalized_training
    elif "training" in out:
        out["training"] = {}

    storyboard = out.get("storyboard")
    if storyboard is None:
        storyboard = {}
    if not isinstance(storyboard, dict):
        raise ValueError("Config.storyboard must be an object when provided.")
    director = storyboard.get("director")
    if director is None:
        director = {}
    if not isinstance(director, dict):
        raise ValueError("Config.storyboard.director must be an object when provided.")
    mode = str(director.get("mode") or "local").strip().lower()
    if mode not in {"local", "remote"}:
        raise ValueError("Config.storyboard.director.mode must be local or remote.")

    legacy_endpoint = str(director.get("endpoint") or "").strip()
    raw_remote_endpoints = director.get("remote_endpoints")
    if raw_remote_endpoints is None:
        raw_remote_endpoints = []
    if not isinstance(raw_remote_endpoints, list):
        raise ValueError("Config.storyboard.director.remote_endpoints must be an array when provided.")

    remote_endpoints = []
    seen_endpoint_ids = set()
    for index, raw_endpoint in enumerate(raw_remote_endpoints):
        if not isinstance(raw_endpoint, dict):
            raise ValueError("Each Director remote endpoint must be an object.")
        endpoint_id = str(raw_endpoint.get("id") or "").strip()
        name = str(raw_endpoint.get("name") or "").strip()
        endpoint = str(raw_endpoint.get("endpoint") or "").strip().rstrip("/")
        enabled = raw_endpoint.get("enabled", True)
        if not endpoint_id:
            raise ValueError("Director remote endpoint id is required.")
        if endpoint_id == "local" or "::" in endpoint_id:
            raise ValueError("Director remote endpoint id cannot be 'local' or contain '::'.")
        if endpoint_id in seen_endpoint_ids:
            raise ValueError("Director remote endpoint ids must be unique.")
        if not endpoint.startswith(("http://", "https://")):
            raise ValueError("Director remote endpoint must start with http:// or https://.")
        if not isinstance(enabled, bool):
            raise ValueError("Director remote endpoint enabled must be true or false.")
        seen_endpoint_ids.add(endpoint_id)
        remote_endpoints.append({
            "id": endpoint_id,
            "name": name or ("Remote " + str(index + 1)),
            "endpoint": endpoint,
            "enabled": enabled,
        })

    # Preserve existing single-remote configurations on upgrade. The legacy
    # fields remain readable for one release so old config files and browser
    # preferences continue to resolve, but new UI writes remote_endpoints.
    if legacy_endpoint and not any(item["endpoint"] == legacy_endpoint.rstrip("/") for item in remote_endpoints):
        legacy_id = "remote"
        suffix = 2
        while legacy_id in seen_endpoint_ids:
            legacy_id = "remote-" + str(suffix)
            suffix += 1
        remote_endpoints.insert(0, {
            "id": legacy_id,
            "name": "Remote",
            "endpoint": legacy_endpoint.rstrip("/"),
            "enabled": True,
        })

    normalized_director = {
        "mode": mode,
        "endpoint": legacy_endpoint,
        "remote_endpoints": remote_endpoints,
        "llama_server": str(director.get("llama_server") or "").strip(),
    }
    port = director.get("port", 8189)
    if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
        raise ValueError("Config.storyboard.director.port must be an integer between 1 and 65535.")
    normalized_director["port"] = port

    for key, minimum, maximum in (
        ("context_size", 1024, 1048576),
        ("max_tokens", 1, 262144),
    ):
        default_value = 16384 if key == "max_tokens" else None
        value = director.get(key, default_value)
        if value is None:
            normalized_director[key] = None
            continue
        if isinstance(value, bool) or not isinstance(value, int) or value < minimum or value > maximum:
            raise ValueError(
                "Config.storyboard.director." + key + " must be null for Auto or an integer between "
                + str(minimum) + " and " + str(maximum) + "."
            )
        normalized_director[key] = value
    guidance = out.get("generation_model_guidance", {})
    if not isinstance(guidance, dict):
        raise ValueError("Config.generation_model_guidance must be an object.")
    allowed = {"minimax_h3", "krea2_raw"}
    if any(key not in allowed or not isinstance(value, str) for key, value in guidance.items()):
        raise ValueError("Config.generation_model_guidance must contain text for supported generation models.")
    out["generation_model_guidance"] = {key: value for key, value in guidance.items() if value.strip()}
    from .llm_guidance import MODULE_IDS
    guidance_overrides = out.get("llm_guidance", {})
    if not isinstance(guidance_overrides, dict):
        raise ValueError("Config.llm_guidance must be an object.")
    if any(key not in MODULE_IDS or not isinstance(value, str) for key, value in guidance_overrides.items()):
        raise ValueError("Config.llm_guidance must contain text for supported guidance modules.")
    # Empty editor values reset to the built-in default; never persist empty prompts.
    out["llm_guidance"] = {key: value for key, value in guidance_overrides.items() if value.strip()}
    out["storyboard"] = {"director": normalized_director}

    analysis = out.get("analysis")
    if analysis is None:
        analysis = {}
    if not isinstance(analysis, dict):
        raise ValueError("Config.analysis must be an object when provided.")
    out["analysis"] = {
        "enableFaceAnalysis": bool(analysis.get("enableFaceAnalysis", False)),
        "enableMediaPipeAnalysis": bool(analysis.get("enableMediaPipeAnalysis", False)),
    }

    primer = out.get("primer")
    if primer is None:
        primer = {}
    if not isinstance(primer, dict):
        raise ValueError("Config.primer must be an object when provided.")
    out["primer"] = {
        "template": str(primer.get("template") or "").replace("\r\n", "\n"),
    }

    # Retired app-wide sequence setting. The default Primer template now
    # supplies both the fallback caption structure and template-assist guidance.
    out.pop("caption_assist", None)

    requirements = out.get("requirements")
    if requirements is not None and not isinstance(requirements, dict):
        raise ValueError("Config.requirements must be an object when provided.")
    if isinstance(requirements, dict):
        wrappers = requirements.get("termWrappersByTerm")
        prefixes = requirements.get("termWrapperPrefixesByTerm")
        if wrappers is not None and not isinstance(wrappers, dict):
            raise ValueError("Config.requirements.termWrappersByTerm must be an object when provided.")
        if prefixes is not None and not isinstance(prefixes, dict):
            raise ValueError("Config.requirements.termWrapperPrefixesByTerm must be an object when provided.")
        clean_wrappers = {}
        if isinstance(prefixes, dict):
            for raw_term, raw_prefix in prefixes.items():
                term_key = _normalize_requirement_term_key(raw_term)
                prefix_value = _normalize_wrapper_affix_value(raw_prefix)
                if not term_key or not prefix_value:
                    continue
                clean_wrappers[term_key] = {
                    "prefix": prefix_value,
                    "suffix": "",
                }
        if isinstance(wrappers, dict):
            for raw_term, raw_wrapper in wrappers.items():
                term_key = _normalize_requirement_term_key(raw_term)
                if not term_key:
                    continue
                if not isinstance(raw_wrapper, dict):
                    raise ValueError("Each Config.requirements.termWrappersByTerm entry must be an object.")
                prefix_value = _normalize_wrapper_affix_value(raw_wrapper.get("prefix"))
                suffix_value = _normalize_wrapper_affix_value(raw_wrapper.get("suffix"))
                if not prefix_value and not suffix_value:
                    clean_wrappers.pop(term_key, None)
                    continue
                clean_wrappers[term_key] = {
                    "prefix": prefix_value,
                    "suffix": suffix_value,
                }
        out["requirements"]["termWrappersByTerm"] = clean_wrappers
        out["requirements"].pop("termWrapperPrefixesByTerm", None)

        group_wrappers = requirements.get("termWrappersByGroup")
        if group_wrappers is not None and not isinstance(group_wrappers, dict):
            raise ValueError("Config.requirements.termWrappersByGroup must be an object when provided.")
        clean_group_wrappers = {}
        if isinstance(group_wrappers, dict):
            for raw_group, raw_terms in group_wrappers.items():
                group_key = str(raw_group or "").strip()
                if not group_key:
                    continue
                if not isinstance(raw_terms, dict):
                    raise ValueError("Each Config.requirements.termWrappersByGroup group must be an object.")
                clean_terms = {}
                for raw_term, raw_wrapper in raw_terms.items():
                    term_key = _normalize_requirement_term_key(raw_term)
                    if not term_key:
                        continue
                    if not isinstance(raw_wrapper, dict):
                        raise ValueError("Each Config.requirements.termWrappersByGroup term entry must be an object.")
                    prefix_value = _normalize_wrapper_affix_value(raw_wrapper.get("prefix"))
                    suffix_value = _normalize_wrapper_affix_value(raw_wrapper.get("suffix"))
                    if not prefix_value and not suffix_value:
                        continue
                    clean_terms[term_key] = {
                        "prefix": prefix_value,
                        "suffix": suffix_value,
                    }
                if clean_terms:
                    clean_group_wrappers[group_key] = clean_terms
        out["requirements"]["termWrappersByGroup"] = clean_group_wrappers

    return out

def load_config_from_disk():
    if not CONFIG_PATH.exists():
        with open(CONFIG_EXAMPLE_PATH, 'r', encoding='utf-8') as f:
            defaults = apply_requirement_defaults(validate_config_payload(json.load(f)))
        try:
            with open(CONFIG_PATH, 'x', encoding='utf-8') as f:
                json.dump(defaults, f, indent=2)
                f.write("\n")
        except FileExistsError:
            # Another startup created the file after the existence check.
            pass
    with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
        raw = json.load(f)
    return apply_requirement_defaults(validate_config_payload(raw))


def save_config_to_disk(payload):
    normalized = apply_requirement_defaults(validate_config_payload(payload))
    temporary = CONFIG_PATH.with_suffix(CONFIG_PATH.suffix + ".tmp")
    with open(temporary, 'w', encoding='utf-8') as f:
        json.dump(normalized, f, indent=2)
        f.write("\n")
    os.replace(temporary, CONFIG_PATH)
    return normalized


def reload_runtime_config():
    global config, FS_ROOT, FS_DEBUG
    loaded = load_config_from_disk()
    config = loaded
    FS_ROOT = Path(config['filesystem']['root'])
    FS_DEBUG = bool(config.get('debug', False))
    return config


def get_config_snapshot():
    return copy.deepcopy(config)


def output_root():
    configured = str((config.get("filesystem") or {}).get("output_root") or "").strip()
    return Path(configured) if configured else Path(FS_ROOT) / "output"


def _default_app_data_root():
    if sys.platform.startswith("win"):
        local_app_data = str(os.environ.get("LOCALAPPDATA") or "").strip()
        if local_app_data:
            return Path(local_app_data) / "WebCap"
        return Path.home() / "AppData" / "Local" / "WebCap"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "WebCap"
    xdg_data_home = str(os.environ.get("XDG_DATA_HOME") or "").strip()
    if xdg_data_home:
        candidate = Path(xdg_data_home).expanduser()
        if candidate.is_absolute():
            return candidate / "WebCap"
    return Path.home() / ".local" / "share" / "WebCap"


def app_data_root():
    configured = str((config.get("filesystem") or {}).get("app_data_root") or "").strip()
    if configured:
        path = Path(configured).expanduser()
        if not path.is_absolute():
            raise ValueError("Config.filesystem.app_data_root must be blank or an absolute path.")
        return path
    return _default_app_data_root()


def app_state_root():
    return app_data_root() / "state"


def inference_workflows_root():
    return app_state_root() / "inference-workflows"


def app_cache_root():
    return app_data_root() / "cache"


def app_diagnostics_root():
    return app_state_root() / "diagnostics"


def work_root():
    return output_root() / "work"


def h3_probe_root():
    return work_root() / "h3-probes"


def execution_queue_state_path():
    return app_state_root() / "execution_queue.json"


def training_queue_state_path():
    return app_state_root() / "training_queue.json"


def training_history_state_path():
    return app_state_root() / "recent_runs.json"


def generate_reference_root():
    return work_root() / "generate-references"


reload_runtime_config()

def safe_join_fs_root(rel_path):
    rel_path = rel_path.strip().replace('..', '').replace('\\', '/').replace('//', '/')
    if rel_path.startswith('/'):
        rel_path = rel_path[1:]
    abs_path = (FS_ROOT / rel_path).resolve()
    return abs_path

def list_toml_files(folder_path):
    """
    Returns a list of .toml files (names only) in the given folder.
    """
    folder = safe_join_fs_root(folder_path)
    if not folder.exists() or not folder.is_dir():
        return []
    return [f.name for f in folder.iterdir() if f.is_file() and f.name.endswith('.toml')]

def read_toml_file(folder_path, filename):
    """
    Reads and returns the contents of a .toml file in the given folder.
    """
    if '/' in filename or '\\' in filename or '..' in filename or not filename.endswith('.toml'):
        raise ValueError('Invalid config filename')
    folder = safe_join_fs_root(folder_path)
    file_path = folder / filename
    if not file_path.exists() or not file_path.is_file():
        raise FileNotFoundError(filename)
    return file_path.read_text(encoding='utf-8')

def save_toml_file(folder_path, filename, text):
    """
    Writes the given text to a .toml file in the given folder.
    """
    if '/' in filename or '\\' in filename or '..' in filename or not filename.endswith('.toml'):
        raise ValueError('Invalid config filename')
    folder = safe_join_fs_root(folder_path)
    file_path = folder / filename
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w', encoding='utf-8', dir=file_path.parent,
            prefix=f'.{file_path.name}.', suffix='.tmp', delete=False,
        ) as handle:
            temporary_path = Path(handle.name)
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, file_path)
        normalize_path_permissions(file_path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            try:
                temporary_path.unlink()
            except OSError:
                pass
    return True

def fill_template_placeholders(toml_text, dataset_name):
    """
    Replace placeholders in TOML templates with config values and dataset name.
    """
    def normalize_template_path(value, trim_edges):
        text = str(value or "").strip().replace("\\", "/")
        text = re.sub(r"/{2,}", "/", text)
        if trim_edges:
            text = text.strip("/")
        else:
            if text not in ("", "/") and not re.match(r"^[A-Za-z]:/$", text):
                text = text.rstrip("/")
        return text

    training_root = normalize_template_path(config['filesystem']['root'], trim_edges=False)
    models_root = normalize_template_path(config['filesystem'].get('models', ''), trim_edges=False)
    dataset_rel = normalize_template_path(dataset_name, trim_edges=True)
    replacements = {
        '{TRAINING_ROOT}': training_root,
        '{MODELS_ROOT}': models_root,
        '{DATASET}': dataset_rel
    }
    for key, value in replacements.items():
        toml_text = toml_text.replace(key, value)
    return toml_text
