import json
from pathlib import Path

from PIL import Image
import pytest

import tool.server.app as app_module
import tool.server.config as config_module
import tool.server.file_ops as file_ops_module
import tool.server.media as media_module
import tool.server.run_ops as run_ops_module
import tool.server.smart_set as smart_set_module
import tool.server.training_bundle as training_bundle_module
import tool.server.training_setup as training_setup_module


def write_text(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def write_image(path: Path, size=(128, 128)):
    path.parent.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", size, color=(30, 180, 90))
    image.save(path)


def test_rename_media_key_in_folder_state_moves_scoped_annotation_maps():
    state = {
        "caption_group_tags_by_media": {
            "old.png": {"Hair": ["brown"], "Background": ["blue"]},
            "other.png": {"Hair": ["black"]},
        },
        "caption_group_term_descriptors_by_media": {
            "old.png": {"Hair": {"brown": {"prefix": "", "suffix": "hair"}}},
        },
        "caption_tags_by_media": {"old.png": ["outdoors"]},
        "ratings_by_media": {"old.png": 4},
    }

    renamed = file_ops_module._rename_media_key_in_folder_state(state, "old.png", "new.png")

    assert renamed["caption_group_tags_by_media"] == {
        "new.png": {"Hair": ["brown"], "Background": ["blue"]},
        "other.png": {"Hair": ["black"]},
    }
    assert renamed["caption_group_term_descriptors_by_media"] == {
        "new.png": {"Hair": {"brown": {"prefix": "", "suffix": "hair"}}},
    }
    assert renamed["caption_tags_by_media"] == {"new.png": ["outdoors"]}
    assert renamed["ratings_by_media"] == {"new.png": 4}


def test_duplicate_folder_route(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    src = fs_root / "set_a"
    src.mkdir(parents=True)
    write_text(src / "note.txt", "hello")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()
    response = client.post("/fs/duplicate_folder", json={"src": "set_a"})

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["success"] is True
    copy_dir = fs_root / "set_a copy"
    assert copy_dir.exists() and copy_dir.is_dir()
    assert (copy_dir / "note.txt").read_text(encoding="utf-8") == "hello"


def test_fs_path_exists_reports_directory_and_file(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    folder = fs_root / "sets" / "a"
    folder.mkdir(parents=True)
    write_text(folder / "note.txt", "hello")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()

    folder_resp = client.get("/fs/path_exists?path=sets/a")
    assert folder_resp.status_code == 200
    folder_payload = folder_resp.get_json()
    assert folder_payload["ok"] is True
    assert folder_payload["exists"] is True
    assert folder_payload["is_dir"] is True
    assert folder_payload["is_file"] is False

    file_resp = client.get("/fs/path_exists?path=sets/a/note.txt")
    assert file_resp.status_code == 200
    file_payload = file_resp.get_json()
    assert file_payload["ok"] is True
    assert file_payload["exists"] is True
    assert file_payload["is_dir"] is False
    assert file_payload["is_file"] is True


def test_optional_analysis_initialization_failure_does_not_break_metadata(tmp_path, monkeypatch):
    folder = tmp_path / "set"
    folder.mkdir()
    write_image(folder / "one.png")
    monkeypatch.setattr(
        media_module,
        "get_selection_pose_analyzers",
        lambda: (_ for _ in ()).throw(RuntimeError("MediaPipe missing")),
    )

    summary = {}
    metadata = media_module.update_media_metadata(
        folder,
        include_selection_pose=True,
        summary=summary,
    )

    assert "one.png" in metadata
    assert metadata["one.png"]["resolution"] == "128x128"
    assert summary["optionalAnalysisWarnings"]
    assert "MediaPipe missing" in summary["optionalAnalysisWarnings"][0]


def test_unavailable_optional_analyzer_does_not_rewrite_unchanged_metadata(tmp_path, monkeypatch):
    folder = tmp_path / "set"
    folder.mkdir()
    image_path = folder / "one.png"
    write_image(image_path)

    first_summary = {}
    media_module.update_media_metadata(folder, summary=first_summary)
    metadata_path = folder / "media_metadata.json"
    before = metadata_path.read_text(encoding="utf-8")

    monkeypatch.setattr(
        media_module,
        "get_selection_pose_analyzers",
        lambda: (_ for _ in ()).throw(RuntimeError("MediaPipe missing")),
    )
    second_summary = {}
    media_module.update_media_metadata(
        folder,
        include_selection_pose=True,
        summary=second_summary,
    )

    assert second_summary["generated"] == 0
    assert second_summary["optionalAnalysisWarnings"]
    assert metadata_path.read_text(encoding="utf-8") == before


def test_requirements_repair_route_uses_current_python_and_repo_requirements(tmp_path, monkeypatch):
    requirements = tmp_path / "requirements.txt"
    write_text(requirements, "Flask\n")
    captured = {}

    def fake_run(command, **kwargs):
        captured["command"] = command
        captured["kwargs"] = kwargs
        return app_module.subprocess.CompletedProcess(command, 0, stdout="installed\n", stderr="")

    monkeypatch.setattr(app_module, "ROOT", tmp_path)
    monkeypatch.setattr(app_module.subprocess, "run", fake_run)

    response = app_module.app.test_client().post("/app/environment/install-requirements")

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert captured["command"][0] == app_module.sys.executable
    assert captured["command"][1:6] == ["-m", "pip", "install", "--disable-pip-version-check", "--no-input"]
    assert captured["command"][-2:] == ["-r", str(requirements)]
    assert captured["kwargs"]["cwd"] == tmp_path
    assert payload["stdout"] == "installed\n"


def test_app_config_get_prefers_disk_config(monkeypatch):
    disk_cfg = {
        "filesystem": {"root": "C:/disk-root", "models": "/mnt/w/models"},
        "debug": False,
        "training": {},
    }
    runtime_cfg = {
        "filesystem": {"root": "C:/runtime-root", "models": ""},
        "debug": True,
        "training": {},
    }
    monkeypatch.setattr(app_module.app_config, "load_config_from_disk", lambda: disk_cfg)
    monkeypatch.setattr(app_module.app_config, "get_config_snapshot", lambda: runtime_cfg)

    client = app_module.app.test_client()
    response = client.get("/app/config")

    assert response.status_code == 200
    assert response.get_json()["filesystem"]["root"] == "C:/disk-root"


def test_app_config_save_persists_enabled_training_profiles(tmp_path, monkeypatch):
    config_path = tmp_path / "config.json"
    monkeypatch.setattr(app_module.app_config, "CONFIG_PATH", config_path)

    client = app_module.app.test_client()
    response = client.post(
        "/app/config",
        json={
            "filesystem": {"root": "C:/train-root", "models": "C:/models"},
            "debug": False,
            "training": {
                "diffusion_pipe_wsl": "/home/user/diffusion-pipe",
                "wsl_distribution": "Ubuntu_W",
                "conda_executable": "/home/user/miniconda3/bin/conda",
                "conda_environment": "dp-clean",
                "activate_script": "dp-clean/bin/activate",
                "h3_split_cache_phase": True,
                "enabled_profiles": ["wan22_t2v", "minimax_h3"],
            },
            "primer": {
                "template": "{subject}\n{view}\n{lighting}"
            },
        },
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["config"]["training"]["enabled_profiles"] == ["wan22_t2v", "minimax_h3"]
    assert payload["config"]["training"]["wsl_distribution"] == "Ubuntu_W"
    assert payload["config"]["training"]["conda_environment"] == "dp-clean"
    assert payload["config"]["training"]["h3_split_cache_phase"] is True
    assert payload["config"]["training"]["test_copy_roots"] == {"h3": "", "krea2": "", "wan21": "", "hi": "", "lo": ""}
    assert payload["config"]["training"]["test_copy_subfolder"] == ""
    assert payload["config"]["primer"]["template"] == "{subject}\n{view}\n{lighting}"
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["training"]["enabled_profiles"] == ["wan22_t2v", "minimax_h3"]
    assert saved["training"]["conda_executable"] == "/home/user/miniconda3/bin/conda"
    assert saved["training"]["h3_split_cache_phase"] is True
    assert saved["primer"]["template"] == "{subject}\n{view}\n{lighting}"


def test_validate_config_payload_strips_legacy_chmod_training_root_on_load():
    normalized = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {},
    })
    assert "chmod_training_root_on_load" not in normalized["training"]

    disabled = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {"chmod_training_root_on_load": False},
    })
    assert "chmod_training_root_on_load" not in disabled["training"]


def test_validate_config_payload_ignores_retired_tensorboard_service_settings():
    normalized = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {
            "tensorboard_port": "retired-value",
            "tensorboard_bruteforce_control": "retired-value",
        },
    })

    assert "tensorboard_port" not in normalized["training"]
    assert "tensorboard_bruteforce_control" not in normalized["training"]


def test_retired_tensorboard_service_routes_are_absent():
    client = app_module.app.test_client()

    assert client.get("/fs/training_runner/tensorboard").status_code == 404
    assert client.post("/fs/training_runner/tensorboard/control", json={"action": "start"}).status_code == 404


def test_validate_config_payload_defaults_all_training_profiles_and_rejects_none():
    normalized = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {},
    })
    assert normalized["training"]["enabled_profiles"] == [
        "wan22_t2v",
        "krea2_raw",
        "wan21_t2v_14b",
        "minimax_h3",
    ]
    assert normalized["training"]["h3_split_cache_phase"] is False
    assert normalized["training"]["test_copy_roots"] == {"h3": "", "krea2": "", "wan21": "", "hi": "", "lo": ""}
    assert normalized["training"]["test_copy_subfolder"] == ""

    try:
        config_module.validate_config_payload({
            "filesystem": {"root": "C:/sets", "models": ""},
            "training": {"enabled_profiles": []},
        })
    except ValueError as exc:
        assert "At least one training profile" in str(exc)
    else:
        raise AssertionError("An empty enabled training profile list should fail loudly.")


def test_validate_config_payload_rejects_non_boolean_h3_split_cache_phase():
    try:
        config_module.validate_config_payload({
            "filesystem": {"root": "C:/sets", "models": ""},
            "training": {"h3_split_cache_phase": "true"},
        })
    except ValueError as exc:
        assert "h3_split_cache_phase must be true or false" in str(exc)
    else:
        raise AssertionError("A non-boolean H3 split cache setting should fail loudly.")


def test_validate_config_payload_round_trips_copy_to_test_settings_and_rejects_paths():
    normalized = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {
            "test_copy_roots": {"h3": "/mnt/w/models/lora", "krea2": "C:/models/krea", "wan21": "", "hi": "", "lo": ""},
            "test_copy_subfolder": "az",
        },
    })
    assert normalized["training"]["test_copy_roots"]["h3"] == "/mnt/w/models/lora"
    assert normalized["training"]["test_copy_subfolder"] == "az"
    for invalid in (".", "..", "az/test", "az\\test", "C:\\test"):
        with pytest.raises(ValueError, match="one directory name"):
            config_module.validate_config_payload({
                "filesystem": {"root": "C:/sets", "models": ""},
                "training": {"test_copy_subfolder": invalid},
            })


def test_validate_config_payload_preserves_h3_calibration_shapes():
    normalized = config_module.validate_config_payload({
        "filesystem": {"root": "C:/sets", "models": ""},
        "training": {
            "h3_calibration": {
                "hardware": {"total_ram_mib": 65536, "gpu_model": "Test GPU", "total_vram_mib": 32768},
                "results": {},
                "safe_shapes": {"34": {"169": [896, 512]}},
            },
        },
    })
    assert normalized["training"]["h3_calibration"]["safe_shapes"]["34"]["169"] == [896, 512]

    with pytest.raises(ValueError, match="divisible by 32"):
        config_module.validate_config_payload({
            "filesystem": {"root": "C:/sets", "models": ""},
            "training": {
                "h3_calibration": {
                    "hardware": {"total_ram_mib": 65536, "gpu_model": "Test GPU", "total_vram_mib": 32768},
                    "results": {},
                    "safe_shapes": {"34": {"169": [895, 512]}},
                },
            },
        })

    with pytest.raises(ValueError, match="model/probe envelope"):
        config_module.validate_config_payload({
            "filesystem": {"root": "C:/sets", "models": ""},
            "training": {
                "h3_calibration": {
                    "hardware": {"total_ram_mib": 65536, "gpu_model": "Test GPU", "total_vram_mib": 32768},
                    "results": {},
                    "safe_shapes": {"17": {"169": [1376, 768]}},
                },
            },
        })


def test_training_profiles_route_only_returns_enabled_models(monkeypatch):
    monkeypatch.setattr(
        app_module.app_config,
        "config",
        {"training": {"enabled_profiles": ["minimax_h3"]}},
    )

    response = app_module.app.test_client().get("/fs/training_profiles")

    assert response.status_code == 200
    assert [item["id"] for item in response.get_json()["profiles"]] == ["minimax_h3"]


def test_removed_prepare_and_legacy_reset_routes_are_not_available():
    client = app_module.app.test_client()

    assert client.post("/fs/prepare_dataset", json={}).status_code == 404
    assert client.post("/fs/training_config/reset", json={}).status_code == 404


def test_app_config_save_bootstraps_missing_requirements(tmp_path, monkeypatch):
    config_path = tmp_path / "config.json"
    example_path = tmp_path / "config.example.json"
    write_text(
        example_path,
        json.dumps(
            {
                "filesystem": {"root": "C:/base-root", "models": "C:/models"},
                "debug": False,
                "training": {},
                "requirements": {
                    "items": ["Caption", "Tags"],
                    "keywordsByItem": {"Caption": "caption", "Tags": "tag"},
                },
            }
        ),
    )
    monkeypatch.setattr(app_module.app_config, "CONFIG_PATH", config_path)
    monkeypatch.setattr(app_module.app_config, "CONFIG_EXAMPLE_PATH", example_path)

    client = app_module.app.test_client()
    response = client.post(
        "/app/config",
        json={
            "filesystem": {"root": "C:/train-root", "models": "C:/models"},
            "debug": False,
            "training": {},
        },
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["config"]["requirements"]["items"] == ["Caption", "Tags"]
    assert payload["config"]["requirements"]["keywordsByItem"]["Caption"] == "caption"
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["requirements"]["items"] == ["Caption", "Tags"]


def test_reset_app_restores_stock_requirements(tmp_path, monkeypatch):
    config_path = tmp_path / "config.json"
    example_path = tmp_path / "config.example.json"
    write_text(
        example_path,
        json.dumps(
            {
                "filesystem": {"root": "C:/base-root", "models": "C:/models"},
                "debug": False,
                "training": {},
                "requirements": {
                    "items": ["Caption", "Tags"],
                    "keywordsByItem": {"Caption": "caption", "Tags": "tag"},
                },
            }
        ),
    )
    write_text(
        config_path,
        json.dumps(
            {
                "filesystem": {"root": "C:/custom-root", "models": "C:/models"},
                "debug": False,
                "training": {},
                "requirements": {
                    "items": ["Caption"],
                    "keywordsByItem": {"Caption": ["custom caption"]},
                },
            }
        ),
    )
    monkeypatch.setattr(app_module.app_config, "CONFIG_PATH", config_path)
    monkeypatch.setattr(app_module.app_config, "CONFIG_EXAMPLE_PATH", example_path)

    client = app_module.app.test_client()
    response = client.post("/app/reset_app")

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert payload["config"]["requirements"]["items"] == ["Caption", "Tags"]
    assert payload["config"]["requirements"]["keywordsByItem"]["Tags"] == "tag"
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["requirements"]["items"] == ["Caption", "Tags"]
    assert saved["requirements"]["keywordsByItem"]["Caption"] == "caption"


def test_duplicate_media_route_copies_caption(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_b"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "photo.png")
    write_text(set_dir / "photo.txt", "caption text")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()
    response = client.post("/fs/duplicate_media", json={"src": "set_b/photo.png"})

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["success"] is True
    assert (set_dir / "photo copy.png").exists()
    assert (set_dir / "photo copy.txt").read_text(encoding="utf-8") == "caption text"


def test_duplicate_media_route_clones_per_item_state_and_cached_metadata(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_state"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "photo.png")
    write_text(set_dir / "photo.txt", "caption text")
    write_text(
        set_dir / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["photo.png"],
                "mutated_media_keys": ["photo.png"],
                "flags": {"photo.png": "keep"},
                "caption_requirements_checked": {"photo.png": {"Caption": True, "Tags": True}},
                "caption_term_descriptors_by_media": {"photo.png": {"dragon": {"suffix": "portrait"}}},
                "caption_group_tags_by_media": {"photo.png": {"Hair": ["brown"], "Background": ["blue"]}},
                "caption_group_term_descriptors_by_media": {
                    "photo.png": {"Hair": {"brown": {"suffix": "hair"}}}
                },
                "caption_tags_by_media": {"photo.png": ["outdoors", "portrait"]},
                "ratings_by_media": {"photo.png": 4},
            }
        ),
    )
    write_text(
        set_dir / "media_metadata.json",
        json.dumps(
            {
                "photo.png": {
                    "size": (set_dir / "photo.png").stat().st_size,
                    "mtime": int((set_dir / "photo.png").stat().st_mtime),
                    "resolution": "128x128",
                    "aspect_ratio": "1:1",
                    "scene_complexity": {"version": 1, "bucket": "simple"},
                }
            }
        ),
    )

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()
    response = client.post("/fs/duplicate_media", json={"src": "set_state/photo.png"})

    assert response.status_code == 200
    assert response.get_json()["success"] is True

    state = json.loads((set_dir / ".webcap_state.json").read_text(encoding="utf-8"))
    assert state["reviewedKeys"] == ["photo.png", "photo copy.png"]
    assert state["mutated_media_keys"] == ["photo.png"]
    assert state["flags"]["photo copy.png"] == "keep"
    assert state["caption_requirements_checked"]["photo copy.png"] == {"Caption": True, "Tags": True}
    assert state["caption_term_descriptors_by_media"]["photo copy.png"] == {"dragon": {"suffix": "portrait"}}
    assert state["caption_group_tags_by_media"]["photo copy.png"] == {"Hair": ["brown"], "Background": ["blue"]}
    assert state["caption_group_term_descriptors_by_media"]["photo copy.png"] == {
        "Hair": {"brown": {"suffix": "hair"}}
    }
    assert state["caption_tags_by_media"]["photo copy.png"] == ["outdoors", "portrait"]
    assert state["ratings_by_media"]["photo copy.png"] == 4

    metadata = json.loads((set_dir / "media_metadata.json").read_text(encoding="utf-8"))
    assert metadata["photo copy.png"] == metadata["photo.png"]


def test_duplicate_media_route_copies_video_caption(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_video"
    set_dir.mkdir(parents=True)
    (set_dir / "clip.mp4").write_bytes(b"video")
    write_text(set_dir / "clip.txt", "video caption")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()
    response = client.post("/fs/duplicate_media", json={"src": "set_video/clip.mp4"})

    assert response.status_code == 200
    assert response.get_json()["success"] is True
    assert (set_dir / "clip copy.mp4").read_bytes() == b"video"
    assert (set_dir / "clip copy.txt").read_text(encoding="utf-8") == "video caption"


def test_duplicate_media_route_blocks_originals(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    originals_dir = fs_root / "set_c" / "originals"
    originals_dir.mkdir(parents=True)
    write_image(originals_dir / "img.png")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)

    client = app_module.app.test_client()
    response = client.post("/fs/duplicate_media", json={"src": "set_c/originals/img.png"})

    assert response.status_code == 400
    payload = response.get_json()
    assert "not allowed in originals folder" in payload["error"]


def test_open_in_explorer_selects_windows_file_with_spaces(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    media_path = fs_root / "set d" / "photo one.png"
    write_image(media_path)
    popen_calls = []

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    def fake_popen(args):
        popen_calls.append(args)

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module.app_config, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module, "_is_wsl_runtime", lambda: False)
    monkeypatch.setattr(file_ops_module.sys, "platform", "win32")
    monkeypatch.setattr(file_ops_module.subprocess, "Popen", fake_popen)
    monkeypatch.setenv("WINDIR", str(tmp_path / "missing_windows"))

    client = app_module.app.test_client()
    response = client.post("/fs/open_in_explorer", json={"path": "set d/photo one.png"})

    assert response.status_code == 200
    assert response.get_json()["ok"] is True
    assert popen_calls == [["explorer.exe", "/select,", str(media_path.resolve())]]


def test_open_in_explorer_wsl_uses_windows_interop_for_select(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    media_path = fs_root / "set" / "photo.png"
    write_image(media_path)
    popen_calls = []

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    def fake_popen(args):
        popen_calls.append(args)

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module.app_config, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module, "_is_wsl_runtime", lambda: True)
    monkeypatch.setattr(file_ops_module.sys, "platform", "linux")
    monkeypatch.setattr(file_ops_module, "_to_windows_path", lambda path: "C:\\set\\photo.png")
    monkeypatch.setattr(file_ops_module.subprocess, "Popen", fake_popen)

    client = app_module.app.test_client()
    response = client.post("/fs/open_in_explorer", json={"path": "set/photo.png"})

    assert response.status_code == 200
    assert popen_calls == [["cmd.exe", "/c", "start", "", "explorer.exe", "/select,C:\\set\\photo.png"]]


def test_open_in_explorer_error_names_the_requested_windows_path(tmp_path, monkeypatch):
    target = tmp_path / "set" / "action"
    target.mkdir(parents=True)
    monkeypatch.setattr(file_ops_module, "_is_wsl_runtime", lambda: True)
    monkeypatch.setattr(file_ops_module, "_to_windows_path", lambda path: "C:\\set\\action")
    monkeypatch.setattr(file_ops_module.subprocess, "Popen", lambda args: (_ for _ in ()).throw(OSError("launch failed")))

    with app_module.app.app_context():
        response, status = file_ops_module.open_path_in_explorer_response(target)

    assert status == 500
    assert "C:\\set\\action" in response.get_json()["error"]


def test_open_in_vscode_opens_current_folder(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set g"
    set_dir.mkdir(parents=True)
    calls = []

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    def fake_popen(args):
        calls.append(args)

    monkeypatch.setattr(file_ops_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module.app_config, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(file_ops_module.shutil, "which", lambda name: "C:/bin/code.cmd" if name == "code" else None)
    monkeypatch.setattr(file_ops_module.subprocess, "Popen", fake_popen)

    client = app_module.app.test_client()
    response = client.post("/fs/open_in_vscode", json={"path": "set g"})

    assert response.status_code == 200
    assert response.get_json()["ok"] is True
    assert calls == [["C:/bin/code.cmd", str(set_dir.resolve())]]


def test_fs_describe_does_not_auto_create_config_files(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_e"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "clip.png")

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.get("/fs/describe?path=set_e")

    assert response.status_code == 200
    assert not (set_dir / "config.hi.toml").exists()
    assert not (set_dir / "config.lo.toml").exists()
    assert not (set_dir / "dataset.hi.toml").exists()
    assert not (set_dir / "dataset.lo.toml").exists()


def test_fs_describe_fails_loudly_for_unreadable_folder_state(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_bad_state"
    set_dir.mkdir(parents=True)
    state_path = set_dir / ".webcap_state.json"
    state_path.write_text('{"ratings_by_media": ', encoding="utf-8")
    original_bytes = state_path.read_bytes()

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    response = app_module.app.test_client().get("/fs/describe?path=set_bad_state")

    assert response.status_code == 500
    assert response.get_json()["folderStateReadFailed"] is True
    assert "Could not read folder state" in response.get_json()["error"]
    assert state_path.read_bytes() == original_bytes


def test_folder_state_save_refuses_to_replace_unreadable_existing_state(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_bad_state"
    set_dir.mkdir(parents=True)
    state_path = set_dir / ".webcap_state.json"
    state_path.write_text('{"ratings_by_media": ', encoding="utf-8")
    original_bytes = state_path.read_bytes()

    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    response = app_module.app.test_client().post(
        "/fs/folder_state/save",
        json={"folder": "set_bad_state", "state": {"reviewedKeys": [], "ratings_by_media": {}}},
    )

    assert response.status_code == 400
    assert "Could not read folder state" in response.get_json()["error"]
    assert state_path.read_bytes() == original_bytes


@pytest.mark.parametrize("field", ["ratings_by_media", "caption_tags_by_media", "flags"])
def test_folder_state_save_refuses_wholesale_protected_map_clear(tmp_path, monkeypatch, field):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_state_guard"
    set_dir.mkdir(parents=True)
    state_path = set_dir / ".webcap_state.json"
    state = {
        "ratings_by_media": {"one.png": 5, "two.png": 3},
        "caption_tags_by_media": {"one.png": ["one"], "two.png": ["two"]},
        "flags": {"one.png": "green", "two.png": "red"},
    }
    state_path.write_text(json.dumps(state), encoding="utf-8")
    original_bytes = state_path.read_bytes()
    next_state = json.loads(json.dumps(state))
    next_state[field] = {}

    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    response = app_module.app.test_client().post(
        "/fs/folder_state/save",
        json={"folder": "set_state_guard", "state": next_state},
    )

    assert response.status_code == 409
    assert "Refusing to clear all" in response.get_json()["error"]
    assert state_path.read_bytes() == original_bytes


def test_folder_state_save_allows_an_explicit_last_rating_clear(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_last_rating"
    set_dir.mkdir(parents=True)
    state_path = set_dir / ".webcap_state.json"
    state_path.write_text(json.dumps({"ratings_by_media": {"one.png": 5}}), encoding="utf-8")

    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    response = app_module.app.test_client().post(
        "/fs/folder_state/save",
        json={"folder": "set_last_rating", "state": {"ratings_by_media": {}}},
    )

    assert response.status_code == 200
    assert json.loads(state_path.read_text(encoding="utf-8"))["ratings_by_media"] == {}


def test_fs_describe_surfaces_caption_read_errors(tmp_path, monkeypatch, caplog):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_bad_caption"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "clip.png")
    (set_dir / "clip.txt").write_bytes(b"\xff\xfe")

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    with caplog.at_level("ERROR"):
        response = app_module.app.test_client().get("/fs/describe?path=set_bad_caption")

    assert response.status_code == 200
    payload = response.get_json()
    assert len(payload["caption_errors"]) == 1
    assert payload["caption_errors"][0]["media"] == "clip.png"
    assert "Could not read caption" in payload["caption_errors"][0]["error"]
    assert payload["captions"]["clip.png"]["exists"] is True
    assert payload["captions"]["clip.png"]["text"] is None
    assert "Could not read caption" in payload["captions"]["clip.png"]["error"]
    assert "CAPTION READ FAILED" in caplog.text
    assert "Traceback" in caplog.text


def test_fs_describe_distinguishes_missing_and_empty_captions(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_captions"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "missing.png")
    write_image(set_dir / "empty.png")
    write_text(set_dir / "empty.txt", "")

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    payload = app_module.app.test_client().get("/fs/describe?path=set_captions").get_json()

    assert payload["captions"]["missing.png"] == {"exists": False, "text": None}
    assert payload["captions"]["empty.png"] == {"exists": True, "text": ""}


def test_fs_describe_creates_baseline_before_returning_success(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_originals"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "clip.png")

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)
    client = app_module.app.test_client()

    response = client.get("/fs/describe?path=set_originals")

    assert response.status_code == 200
    assert (set_dir / "originals" / "clip.png").read_bytes() == (set_dir / "clip.png").read_bytes()


def test_fs_describe_fails_loudly_when_originals_backup_fails(tmp_path, monkeypatch, caplog):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_originals_error"
    set_dir.mkdir(parents=True)
    write_image(set_dir / "clip.png")

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module, "copy_media_to_originals", lambda _folder: (_ for _ in ()).throw(OSError("No space left on device")))

    with caplog.at_level("ERROR"):
        response = app_module.app.test_client().get("/fs/describe?path=set_originals_error")

    assert response.status_code == 500
    assert response.get_json()["error"] == (
        "Could not back up media to originals. WebCap refused to load this folder because working in it would be unsafe. "
        "No space left on device"
    )
    assert "ORIGINALS BACKUP FAILED while loading folder" in caplog.text
    assert "Traceback" in caplog.text


def test_originals_sync_failure_is_server_error_and_logs_traceback(tmp_path, monkeypatch, caplog):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_originals_error"
    set_dir.mkdir(parents=True)
    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module, "copy_media_to_originals", lambda _folder: (_ for _ in ()).throw(RuntimeError("backup failed")))

    with caplog.at_level("ERROR"):
        response = app_module.app.test_client().post("/fs/originals/sync", json={"folder": "set_originals_error"})

    assert response.status_code == 500
    assert response.get_json()["error"] == "backup failed"
    assert "ORIGINALS SYNC FAILED" in caplog.text
    assert "Traceback" in caplog.text


def test_fs_describe_hides_internal_and_originals_directories(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_training"
    set_dir.mkdir(parents=True)
    (set_dir / ".webcap_training").mkdir()
    (set_dir / "originals").mkdir()
    (set_dir / "auto_dataset").mkdir()
    (set_dir / "visible_folder").mkdir()

    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: (fs_root / str(rel_path or "")).resolve())
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    response = app_module.app.test_client().get("/fs/describe?path=set_training")

    assert response.status_code == 200
    names = [entry["name"] for entry in response.get_json()["folders"]]
    assert ".webcap_training" not in names
    assert "originals" not in names
    assert "auto_dataset" not in names
    assert "visible_folder" in names


def test_training_history_opens_a_discovered_same_model_run(tmp_path, monkeypatch):
    set_dir = tmp_path / "set_training"
    run_dir = tmp_path / "output" / "20260718_14-20-10"
    set_dir.mkdir()
    run_dir.mkdir(parents=True)
    monkeypatch.setattr(app_module, "safe_join_fs_root", lambda rel_path: set_dir)
    monkeypatch.setattr(app_module, "discovered_run_output_path", lambda folder, model_id, path: run_dir)
    opened = []
    monkeypatch.setattr(app_module, "open_path_in_explorer_response", lambda path: opened.append(path) or app_module.jsonify({"ok": True}))

    response = app_module.app.test_client().post("/fs/training_history/open_run", json={
        "folder": "set_training", "modelId": "krea2", "path": "/mnt/w/output/20260718_14-20-10",
    })

    assert response.status_code == 200
    assert opened == [run_dir]


def test_training_runner_open_log_reveals_the_known_job_log(monkeypatch):
    log_path = Path("C:/training/output/runs/001-set/.webcap/jobs/job/run.log")
    opened = []
    monkeypatch.setattr(app_module, "training_runner_log_path_for_job", lambda job_id, folder="": log_path)
    monkeypatch.setattr(app_module, "open_path_in_explorer_response", lambda path: opened.append(path) or app_module.jsonify({"ok": True}))

    response = app_module.app.test_client().post("/fs/training_runner/open_log", json={"jobId": "job"})

    assert response.status_code == 200
    assert opened == [log_path]


def test_fs_describe_repairs_current_directory_on_permission_error(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_e"
    set_dir.mkdir(parents=True)
    repairs = []
    attempts = {"count": 0}

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(
        app_module,
        "_build_fs_describe_payload",
        lambda path: _raise_once_then_payload(attempts, path),
    )
    monkeypatch.setattr(
        app_module,
        "run_with_directory_repair",
        lambda path, callback: _run_with_repair_probe(path, callback, repairs),
    )

    client = app_module.app.test_client()
    response = client.get("/fs/describe?path=set_e")

    assert response.status_code == 200
    assert attempts["count"] == 2
    assert repairs == [set_dir.resolve()]


def _raise_once_then_payload(attempts, path):
    attempts["count"] += 1
    if attempts["count"] == 1:
        raise PermissionError("denied")
    return {"folders": [], "files": [], "captions": {}, "folder_state": {}}


def _run_with_repair_probe(path, callback, repairs):
    try:
        return callback()
    except PermissionError:
        repairs.append(Path(path).resolve())
        return callback()


def test_removed_generate_dataset_config_route_does_not_create_templates(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_f"
    auto_dataset = set_dir / "auto_dataset"
    set_dir.mkdir(parents=True)
    auto_dataset.mkdir(parents=True)
    write_image(set_dir / "clip.png")
    prepared_img_dir = auto_dataset / "square_img"
    prepared_img_dir.mkdir(parents=True)
    write_image(prepared_img_dir / "clip.png")
    write_text(prepared_img_dir / "clip.txt", "prepared caption")
    (auto_dataset / "prep_manifest.json").write_text(
        json.dumps(
            {
                "version": 1,
                "target_fps": 16,
                "videos": [],
                "images": [
                    {
                        "file": "clip.png",
                        "ar": "square",
                        "width": 512,
                        "height": 512,
                        "prepared_path": "square_img/clip.png",
                        "caption": True,
                    }
                ],
                "skipped": [],
                "selection": {
                    "mode": "all",
                    "selected_files": ["clip.png"],
                    "selected_count": 1,
                    "total_count": 1,
                    "criteria": {},
                },
            }
        ),
        encoding="utf-8",
    )

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post("/fs/generate_dataset_config", json={"folder": "set_f"})

    assert response.status_code == 404
    assert not (set_dir / "config.hi.toml").exists()


def test_removed_generate_dataset_config_route_leaves_existing_files_untouched(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_g"
    auto_dataset = set_dir / "auto_dataset"
    set_dir.mkdir(parents=True)
    auto_dataset.mkdir(parents=True)
    write_image(set_dir / "clip.png")
    prepared_img_dir = auto_dataset / "square_img"
    prepared_img_dir.mkdir(parents=True)
    write_image(prepared_img_dir / "clip.png")
    write_text(prepared_img_dir / "clip.txt", "prepared caption")
    write_text(set_dir / "config.lo.toml", "corrupted config")
    write_text(set_dir / "config.hi.toml", "corrupted config")
    (auto_dataset / "prep_manifest.json").write_text(
        json.dumps(
            {
                "version": 1,
                "target_fps": 16,
                "videos": [],
                "images": [
                    {
                        "file": "clip.png",
                        "ar": "square",
                        "width": 512,
                        "height": 512,
                        "prepared_path": "square_img/clip.png",
                        "caption": True,
                    }
                ],
                "skipped": [],
                "selection": {
                    "mode": "all",
                    "selected_files": ["clip.png"],
                    "selected_count": 1,
                    "total_count": 1,
                    "criteria": {},
                },
            }
        ),
        encoding="utf-8",
    )

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post("/fs/generate_dataset_config", json={"folder": "set_g"})

    assert response.status_code == 404
    hi_text = (set_dir / "config.hi.toml").read_text(encoding="utf-8")
    lo_text = (set_dir / "config.lo.toml").read_text(encoding="utf-8")
    assert hi_text == "corrupted config"
    assert lo_text == "corrupted config"


def test_removed_generate_dataset_config_route_does_not_write_dataset_files(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_dir = fs_root / "set_h"
    auto_dataset = set_dir / "auto_dataset"
    set_dir.mkdir(parents=True)
    auto_dataset.mkdir(parents=True)
    write_image(set_dir / "clip.png")
    prepared_img_dir = auto_dataset / "square_img"
    prepared_img_dir.mkdir(parents=True)
    write_image(prepared_img_dir / "clip.png")
    write_text(prepared_img_dir / "clip.txt", "prepared caption")
    (auto_dataset / "prep_manifest.json").write_text(
        json.dumps(
            {
                "version": 1,
                "target_fps": 16,
                "videos": [],
                "images": [
                    {
                        "file": "clip.png",
                        "ar": "square",
                        "width": 512,
                        "height": 512,
                        "prepared_path": "square_img/clip.png",
                        "caption": True,
                    }
                ],
                "skipped": [],
                "selection": {
                    "mode": "all",
                    "selected_files": ["clip.png"],
                    "selected_count": 1,
                    "total_count": 1,
                    "criteria": {},
                },
            }
        ),
        encoding="utf-8",
    )

    def safe_join(rel_path):
        rel = str(rel_path or "").strip().replace("..", "").replace("\\", "/").replace("//", "/")
        if rel.startswith("/"):
            rel = rel[1:]
        return (fs_root / rel).resolve()

    monkeypatch.setattr(app_module, "safe_join_fs_root", safe_join)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(
        app_module.app_config,
        "config",
        {
            "training": {"enabled_profiles": ["wan22_t2v"]}
        },
    )

    client = app_module.app.test_client()
    response = client.post("/fs/generate_dataset_config", json={"folder": "set_h"})

    assert response.status_code == 404
    assert not (set_dir / "dataset.lo.toml").exists()


def test_smart_set_materialize_copies_media_originals_and_item_metadata(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_a = fs_root / "set_a"
    set_b = fs_root / "set_b"
    set_a.mkdir(parents=True)
    set_b.mkdir(parents=True)

    write_image(set_a / "shared.png")
    write_text(set_a / "shared.txt", "a calm dragon pose")
    (set_a / "originals").mkdir(parents=True)
    write_image(set_a / "originals" / "shared.png")
    write_text(
        set_a / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["shared.png"],
                "flags": {"shared.png": "green"},
                "caption_tags_by_media": {"shared.png": ["dragon", "profile"]},
                "caption_group_tags_by_media": {"shared.png": {"Pose": ["profile"]}},
                "caption_group_term_wrappers": {"Pose": {"profile": {"prefix": "", "suffix": "view"}}},
                "caption_group_term_descriptor_defaults": {"Pose": {"profile": {"prefix": "clear", "suffix": ""}}},
                "caption_group_term_descriptors_by_media": {
                    "shared.png": {"Pose": {"profile": {"prefix": "", "suffix": "pose"}}}
                },
                "ratings_by_media": {"shared.png": 4},
                "caption_term_affixes": {"floor": {"prefix": "on the", "suffix": ""}},
                "caption_phrases": ["legacy phrase"],
                "caption_requirements": ["legacy requirement"],
            }
        ),
    )

    write_image(set_b / "shared.png")
    write_text(set_b / "shared.txt", "dragon from another set")
    (set_b / "originals").mkdir(parents=True)
    write_image(set_b / "originals" / "shared.png")
    write_text(
        set_b / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["shared.png"],
                "flags": {"shared.png": "red"},
                "caption_tags_by_media": {"shared.png": ["dragon", "alt"]},
                "caption_group_tags_by_media": {"shared.png": {"Pose": ["alt"]}},
                "caption_group_term_descriptors_by_media": {
                    "shared.png": {"Pose": {"alt": {"prefix": "", "suffix": "pose"}}}
                },
                "ratings_by_media": {"shared.png": 5},
            }
        ),
    )

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    dry_run = client.post("/fs/smart_set_materialize", json={"term": "dragon", "dry_run": True})
    assert dry_run.status_code == 200
    dry_payload = dry_run.get_json()
    assert dry_payload["match_count"] == 2
    assert dry_payload["suggested_set_name"].startswith("smart-dragon")

    response = client.post(
        "/fs/smart_set_materialize",
        json={"term": "dragon", "set_name": "dragon-mix", "dry_run": False},
    )
    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert payload["copied_count"] == 2
    assert payload["originals_copied_count"] == 2

    out_dir = fs_root / payload["folder"]
    assert out_dir.exists() and out_dir.is_dir()
    assert len(payload["created_items"]) == 2
    dest_names = [item["dest_media_name"] for item in payload["created_items"]]
    assert len(dest_names) == len(set(dest_names))

    for dest_name in dest_names:
        assert (out_dir / dest_name).exists()
        assert (out_dir / f"{Path(dest_name).stem}.txt").exists()
        assert (out_dir / "originals" / dest_name).exists()

    out_state = json.loads((out_dir / ".webcap_state.json").read_text(encoding="utf-8"))
    assert sorted(out_state["reviewedKeys"]) == sorted(dest_names)
    assert sorted(out_state["flags"].keys()) == sorted(dest_names)
    assert sorted(out_state["caption_tags_by_media"].keys()) == sorted(dest_names)
    assert sorted(out_state["caption_group_tags_by_media"].keys()) == sorted(dest_names)
    assert sorted(out_state["caption_group_term_descriptors_by_media"].keys()) == sorted(dest_names)
    assert out_state["caption_group_term_wrappers"] == {"Pose": {"profile": {"prefix": "", "suffix": "view"}}}
    assert out_state["caption_group_term_descriptor_defaults"] == {"Pose": {"profile": {"prefix": "clear", "suffix": ""}}}
    assert sorted(out_state["ratings_by_media"].keys()) == sorted(dest_names)
    assert out_state["version"] == 2
    assert out_state["caption_term_affixes"] == {"floor": {"prefix": "on the", "suffix": ""}}
    assert out_state["stats"]["phrases"] == ""
    assert "caption_phrases" not in out_state


def test_superset_search_matches_current_folder_and_subfolders_with_filters(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "a"
    child_dir = source_dir / "child"
    sibling_dir = fs_root / "sets" / "b"
    child_dir.mkdir(parents=True)
    sibling_dir.mkdir(parents=True)

    write_image(source_dir / "one.png")
    write_text(source_dir / "one.txt", "front dragon")
    write_image(source_dir / "mismatch.png")
    write_text(source_dir / "mismatch.txt", "front dragon")
    write_image(child_dir / "two.png")
    write_text(child_dir / "two.txt", "side dragon")
    write_image(sibling_dir / "three.png")
    write_text(sibling_dir / "three.txt", "front dragon")
    write_image(source_dir / "skip.jpg")
    write_text(source_dir / "skip.txt", "front dragon")

    write_text(
        source_dir / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["one.png"],
                "caption_tags_by_media": {
                    "one.png": ["dragon", "front"],
                    "mismatch.png": ["dragon", "wings"],
                    "skip.jpg": [],
                },
                "ratings_by_media": {"one.png": 4},
                "flags": {"one.png": "green"},
            }
        ),
    )
    write_text(
        child_dir / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": [],
                "caption_tags_by_media": {"two.png": ["dragon", "side"]},
                "ratings_by_media": {"two.png": 5},
                "flags": {"two.png": "red"},
            }
        ),
    )
    write_text(
        source_dir / "media_metadata.json",
        json.dumps({"one.png": {"aspect": "1:1"}, "skip.jpg": {"aspect": "2.39"}}),
    )
    write_text(child_dir / "media_metadata.json", json.dumps({"two.png": {"aspect": "16:9"}}))

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post(
        "/fs/superset_search",
        json={
            "criteria": {
                "source_folder": "sets/a",
                "filter_text": "dragon,-side",
                "reviewed_only": True,
                "star_filter": "4",
                "flag_filter": "green",
                "text_match_mode": "all",
            }
        },
    )
    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert payload["match_count"] == 1
    assert payload["results"][0]["source_media_rel"] == "sets/a/one.png"
    assert payload["results"][0]["caption"] == "front dragon"
    assert payload["results"][0]["tags"] == ["dragon", "front"]
    assert payload["results"][0]["reviewed"] is True
    assert payload["results"][0]["rating"] == 4
    assert payload["results"][0]["flag"] == "green"

    invalid_response = client.post(
        "/fs/superset_search",
        json={
            "criteria": {
                "source_folder": "sets/a",
                "invalid_ar_only": True,
            }
        },
    )
    assert invalid_response.status_code == 200
    invalid_payload = invalid_response.get_json()
    assert [row["source_media_rel"] for row in invalid_payload["results"]] == ["sets/a/skip.jpg"]

    tag_mismatch_response = client.post(
        "/fs/superset_search",
        json={
            "criteria": {
                "source_folder": "sets/a",
                "tag_mismatch_only": True,
            }
        },
    )
    assert tag_mismatch_response.status_code == 200
    tag_mismatch_payload = tag_mismatch_response.get_json()
    assert [row["source_media_rel"] for row in tag_mismatch_payload["results"]] == [
        "sets/a/mismatch.png",
        "sets/a/skip.jpg",
    ]


def test_superset_captioned_filter_matches_only_nonblank_captions(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "captions"
    child_dir = source_dir / "child"
    child_dir.mkdir(parents=True)
    write_image(source_dir / "captioned.png")
    write_text(source_dir / "captioned.txt", "front dragon")
    write_image(child_dir / "captioned.png")
    write_text(child_dir / "captioned.txt", "side dragon")
    write_image(source_dir / "blank.png")
    write_text(source_dir / "blank.txt", "   ")
    write_image(child_dir / "missing.png")
    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    for filters, expected in (
        ({"captioned_only": True}, {"sets/captions/captioned.png", "sets/captions/child/captioned.png"}),
        ({"missing_captions_only": True}, {"sets/captions/blank.png", "sets/captions/child/missing.png"}),
        ({"captioned_only": True, "missing_captions_only": True}, set()),
    ):
        response = client.post(
            "/fs/superset_search",
            json={"criteria": {"source_folder": "sets/captions", **filters}},
        )
        assert response.status_code == 200
        assert {row["source_media_rel"] for row in response.get_json()["results"]} == expected


def test_superset_search_uses_scoped_tags_for_search_and_mismatch(tmp_path, monkeypatch):
    monkeypatch.setattr(smart_set_module.app_config, "get_config_snapshot", lambda: {"requirements": {}})
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "scoped"
    source_dir.mkdir(parents=True)

    write_image(source_dir / "good.png")
    write_text(source_dir / "good.txt", "brown hair against a blue wall")
    write_image(source_dir / "mismatch.png")
    write_text(source_dir / "mismatch.txt", "brown hair")
    write_image(source_dir / "incomplete.png")
    write_text(source_dir / "incomplete.txt", "black hair")

    write_text(
        source_dir / ".webcap_state.json",
        json.dumps(
            {
                "version": 2,
                "caption_requirements": ["Hair", "Background"],
                "caption_requirement_keywords": {
                    "Hair": "brown, black",
                    "Background": "brown, blue",
                },
                "caption_group_tags_by_media": {
                    "good.png": {"Hair": ["brown"], "Background": ["blue"]},
                    "mismatch.png": {"Hair": ["brown"], "Background": ["brown"]},
                    "incomplete.png": {"Hair": ["black"]},
                },
                "caption_group_term_wrappers": {
                    "Hair": {
                        "brown": {"prefix": "", "suffix": "hair"},
                        "black": {"prefix": "", "suffix": "hair"},
                    },
                    "Background": {
                        "brown": {"prefix": "", "suffix": "wall"},
                        "blue": {"prefix": "", "suffix": "wall"},
                    },
                },
            }
        ),
    )

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()

    search_response = client.post(
        "/fs/superset_search",
        json={"criteria": {"source_folder": "sets/scoped", "filter_text": "blue"}},
    )
    assert search_response.status_code == 200
    assert [row["media_name"] for row in search_response.get_json()["results"]] == ["good.png"]

    mismatch_response = client.post(
        "/fs/superset_search",
        json={"criteria": {"source_folder": "sets/scoped", "tag_mismatch_only": True}},
    )
    assert mismatch_response.status_code == 200
    assert [row["media_name"] for row in mismatch_response.get_json()["results"]] == ["mismatch.png"]

    # Existing saved/legacy criteria must not silently retain a retired filter.
    legacy_response = client.post(
        "/fs/superset_search",
        json={"criteria": {"source_folder": "sets/scoped", "incomplete_only": True}},
    )
    assert legacy_response.status_code == 200
    assert [row["media_name"] for row in legacy_response.get_json()["results"]] == [
        "good.png", "incomplete.png", "mismatch.png"
    ]




def test_smart_set_does_not_infer_group_scope_for_legacy_flat_tags(monkeypatch):
    monkeypatch.setattr(smart_set_module.app_config, "get_config_snapshot", lambda: {"requirements": {}})
    state = {
        "caption_requirements": ["Hair", "Background"],
        "caption_requirement_keywords": {
            "Hair": "black, brown",
            "Background": "brown, blue",
        },
        "caption_tags_by_media": {
            "one.png": ["black", "brown", "outdoors"],
        },
    }

    assert smart_set_module._normalize_group_tags_for_media(state, "one.png") == {}
    assert smart_set_module._combined_tags_for_media(state, "one.png") == ["black", "brown", "outdoors"]


def test_superset_search_preserves_alias_for_source_resolved_outside_root(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    external_set = tmp_path / "external" / "hair-set"
    child_dir = external_set / "child"
    fs_root.mkdir()
    child_dir.mkdir(parents=True)
    write_image(external_set / "one.png")
    write_text(external_set / "one.txt", "long hair")
    write_image(child_dir / "two.png")
    write_text(child_dir / "two.txt", "short hair")

    def resolve_alias(rel_path):
        logical = str(rel_path or "").replace("\\", "/").strip("/")
        alias = "aliases/hair"
        if logical == alias or logical.startswith(alias + "/"):
            suffix = logical[len(alias):].strip("/")
            return (external_set / suffix).resolve()
        return (fs_root / logical).resolve()

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(smart_set_module.app_config, "safe_join_fs_root", resolve_alias)

    response = app_module.app.test_client().post(
        "/fs/superset_search",
        json={"criteria": {"source_folder": "aliases/hair", "filter_text": "hair"}},
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert [row["source_media_rel"] for row in payload["results"]] == [
        "aliases/hair/one.png",
        "aliases/hair/child/two.png",
    ]

    create_response = app_module.app.test_client().post(
        "/fs/create_set_from_results",
        json={
            "destination_parent": "aliases/hair",
            "set_name": "result",
            "items": [
                {"source_media_rel": row["source_media_rel"]}
                for row in payload["results"]
            ],
        },
    )

    assert create_response.status_code == 200
    create_payload = create_response.get_json()
    assert create_payload["folder"] == "aliases/hair/result"
    assert sorted(path.name for path in (external_set / "result").glob("*.png")) == ["one.png", "two.png"]


def test_create_set_from_results_copies_media_captions_and_originals(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "a"
    source_dir.mkdir(parents=True)
    write_image(source_dir / "one.png")
    write_text(source_dir / "one.txt", "caption one")
    (source_dir / "originals").mkdir(parents=True)
    write_image(source_dir / "originals" / "one.png")
    write_text(
        source_dir / ".webcap_state.json",
        json.dumps(
            {
                "primer": {
                    "template": "{subject}\n{view}\n{lighting}",
                    "mappings": [{"scope": "tag", "token": "front", "key": "view", "value": "front view", "enabled": True}],
                },
                "reviewedKeys": ["one.png"],
                "flags": {"one.png": "blue"},
                "caption_tags_by_media": {"one.png": ["tag-a"]},
                "caption_group_tags_by_media": {"one.png": {"Pose": ["tag-b"]}},
                "caption_group_term_wrappers": {"Pose": {"tag-b": {"prefix": "", "suffix": "pose"}}},
                "caption_group_term_descriptor_defaults": {"Pose": {"tag-b": {"prefix": "clear", "suffix": ""}}},
                "caption_group_term_descriptors_by_media": {
                    "one.png": {"Pose": {"tag-b": {"prefix": "saved", "suffix": ""}}}
                },
                "caption_requirements": ["Pose"],
                "caption_requirement_keywords": {"Pose": "tag-b, tag-a"},
                "ratings_by_media": {"one.png": 5},
            }
        ),
    )
    write_text(
        source_dir / "media_metadata.json",
        json.dumps(
            {
                "one.png": {
                    "size": 123,
                    "mtime": 456,
                    "resolution": "128x128",
                    "aspect_ratio": "1:1",
                }
            }
        ),
    )

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post(
        "/fs/create_set_from_results",
        json={
            "destination_parent": "sets",
            "set_name": "result_set",
            "items": [{"source_media_rel": "sets/a/one.png"}],
        },
    )
    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert payload["copied_count"] == 1
    assert payload["originals_copied_count"] == 1
    assert payload["folder"] == "sets/result_set"

    out_dir = fs_root / "sets" / "result_set"
    assert (out_dir / "one.png").exists()
    assert (out_dir / "one.txt").exists()
    assert (out_dir / "originals" / "one.png").exists()
    out_state = json.loads((out_dir / ".webcap_state.json").read_text(encoding="utf-8"))
    assert out_state["primer"]["template"] == "{subject}\n{view}\n{lighting}"
    assert out_state["primer"]["mappings"][0]["key"] == "view"
    assert out_state["reviewedKeys"] == ["one.png"]
    assert out_state["flags"] == {"one.png": "blue"}
    assert out_state["caption_tags_by_media"] == {"one.png": ["tag-a"]}
    assert out_state["caption_group_tags_by_media"] == {"one.png": {"Pose": ["tag-b"]}}
    assert out_state["caption_group_term_wrappers"] == {"Pose": {"tag-b": {"prefix": "", "suffix": "pose"}}}
    assert out_state["caption_group_term_descriptor_defaults"] == {"Pose": {"tag-b": {"prefix": "clear", "suffix": ""}}}
    assert out_state["caption_group_term_descriptors_by_media"] == {
        "one.png": {"Pose": {"tag-b": {"prefix": "saved", "suffix": ""}}}
    }
    assert out_state["caption_requirements"] == ["Pose"]
    assert out_state["caption_requirement_keywords"] == {"Pose": "tag-a, tag-b"}
    assert out_state["ratings_by_media"] == {"one.png": 5}
    out_metadata = json.loads((out_dir / "media_metadata.json").read_text(encoding="utf-8"))
    assert out_metadata["one.png"]["resolution"] == "128x128"


def test_create_set_from_results_seeds_original_from_working_media_when_source_original_is_missing(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "a"
    source_dir.mkdir(parents=True)
    write_image(source_dir / "one.png")

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post(
        "/fs/create_set_from_results",
        json={
            "destination_parent": "sets",
            "set_name": "result_set",
            "items": [{"source_media_rel": "sets/a/one.png"}],
        },
    )

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["originals_copied_count"] == 1
    out_dir = fs_root / "sets" / "result_set"
    assert (out_dir / "originals" / "one.png").read_bytes() == (out_dir / "one.png").read_bytes()


def test_create_set_from_results_renames_on_filename_collision(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    set_a = fs_root / "set_a"
    set_b = fs_root / "set_b"
    set_a.mkdir(parents=True)
    set_b.mkdir(parents=True)
    write_image(set_a / "shared.png")
    write_text(set_a / "shared.txt", "from a")
    write_image(set_b / "shared.png")
    write_text(set_b / "shared.txt", "from b")
    write_text(
        set_a / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["shared.png"],
                "flags": {"shared.png": "green"},
                "caption_tags_by_media": {"shared.png": ["from-a"]},
                "caption_group_tags_by_media": {"shared.png": {"Pose": ["standing"]}},
                "caption_group_term_descriptors_by_media": {
                    "shared.png": {"Pose": {"standing": {"prefix": "", "suffix": "pose"}}}
                },
                "caption_requirements_checked": {"shared.png": {"Pose": True}},
                "caption_requirements": ["Source", "Pose"],
                "caption_requirement_keywords": {"Source": "from-a, Shared", "Pose": "standing"},
                "ratings_by_media": {"shared.png": 3},
            }
        ),
    )
    write_text(
        set_b / ".webcap_state.json",
        json.dumps(
            {
                "reviewedKeys": ["shared.png"],
                "flags": {"shared.png": "red"},
                "caption_tags_by_media": {"shared.png": ["from-b"]},
                "caption_group_tags_by_media": {
                    "shared.png": {"source": ["from-b"], "Lighting": ["rim light"]}
                },
                "caption_group_term_descriptors_by_media": {
                    "shared.png": {
                        "source": {"from-b": {"prefix": "", "suffix": "source"}},
                        "Lighting": {"rim light": {"prefix": "", "suffix": "lighting"}}
                    }
                },
                "caption_requirements_checked": {"shared.png": {"source": True, "Lighting": True}},
                "caption_requirements": ["source", "Lighting"],
                "caption_requirement_keywords": {"source": "FROM-A, from-b", "Lighting": "rim light"},
                "ratings_by_media": {"shared.png": 4},
            }
        ),
    )
    write_text(
        set_a / "media_metadata.json",
        json.dumps({"shared.png": {"resolution": "128x128", "codec": "a"}}),
    )
    write_text(
        set_b / "media_metadata.json",
        json.dumps({"shared.png": {"resolution": "128x128", "codec": "b"}}),
    )

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post(
        "/fs/create_set_from_results",
        json={
            "destination_parent": "/",
            "set_name": "result_set",
            "items": [
                {"source_media_rel": "set_a/shared.png"},
                {"source_media_rel": "set_b/shared.png"},
            ],
        },
    )
    assert response.status_code == 200
    payload = response.get_json()
    assert payload["ok"] is True
    assert payload["copied_count"] == 2
    out_dir = fs_root / "result_set"
    assert (out_dir / "shared.png").exists()
    assert (out_dir / "shared_2.png").exists()
    assert (out_dir / "shared.txt").exists()
    assert (out_dir / "shared_2.txt").exists()
    out_state = json.loads((out_dir / ".webcap_state.json").read_text(encoding="utf-8"))
    assert sorted(out_state["reviewedKeys"]) == ["shared.png", "shared_2.png"]
    assert out_state["flags"] == {"shared.png": "green", "shared_2.png": "red"}
    assert out_state["caption_tags_by_media"] == {"shared.png": ["from-a"], "shared_2.png": ["from-b"]}
    assert out_state["caption_group_tags_by_media"] == {
        "shared.png": {"Pose": ["standing"]},
        "shared_2.png": {"Source": ["from-b"], "Lighting": ["rim light"]},
    }
    assert out_state["caption_group_term_descriptors_by_media"] == {
        "shared.png": {"Pose": {"standing": {"prefix": "", "suffix": "pose"}}},
        "shared_2.png": {
            "Source": {"from-b": {"prefix": "", "suffix": "source"}},
            "Lighting": {"rim light": {"prefix": "", "suffix": "lighting"}},
        },
    }
    assert out_state["caption_requirements_checked"] == {
        "shared.png": {"Pose": True},
        "shared_2.png": {"Source": True, "Lighting": True},
    }
    assert out_state["caption_requirements"] == ["Source", "Pose", "Lighting"]
    assert out_state["caption_requirement_keywords"] == {
        "Source": "from-a, from-b, Shared",
        "Pose": "standing",
        "Lighting": "rim light",
    }
    assert out_state["ratings_by_media"] == {"shared.png": 3, "shared_2.png": 4}
    out_metadata = json.loads((out_dir / "media_metadata.json").read_text(encoding="utf-8"))
    assert out_metadata["shared.png"]["codec"] == "a"
    assert out_metadata["shared_2.png"]["codec"] == "b"


def test_create_set_from_results_blocks_existing_destination(tmp_path, monkeypatch):
    fs_root = tmp_path / "fs_root"
    source_dir = fs_root / "sets" / "a"
    source_dir.mkdir(parents=True)
    write_image(source_dir / "one.png")
    (fs_root / "sets" / "result_set").mkdir(parents=True)

    monkeypatch.setattr(smart_set_module.app_config, "FS_ROOT", fs_root)
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", fs_root)

    client = app_module.app.test_client()
    response = client.post(
        "/fs/create_set_from_results",
        json={
            "destination_parent": "sets",
            "set_name": "result_set",
            "items": [{"source_media_rel": "sets/a/one.png"}],
        },
    )
    assert response.status_code == 409


def test_manual_training_path_conversion_preserves_existing_wsl_path():
    assert run_ops_module._to_wsl_path("/mnt/w/training/output/runs/035-wan/minimax-h3", "Ubuntu_W") == "/mnt/w/training/output/runs/035-wan/minimax-h3"
