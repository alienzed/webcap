from io import BytesIO

import pytest

from tool.server import app as app_module


@pytest.fixture(autouse=True)
def isolate_storyboard_output_root(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module.app_config, "output_root", lambda: tmp_path / "output")


def test_director_activity_queue_handoff_drops_stale_model_telemetry(monkeypatch):
    monkeypatch.setattr(
        app_module,
        "storyboard_director_activity_status",
        lambda: {
            "active": False,
            "phase": "complete",
            "model": "previous-model",
            "modelSizeBytes": 123,
            "contextSize": 456,
            "remoteModelVramBytes": 789,
            "usage": {"prompt_tokens": 12},
            "runtimeMode": "remote",
            "runtimeProvider": "ollama",
        },
    )
    monkeypatch.setattr(
        app_module,
        "llm_snapshot",
        lambda include_terminal=False: {
            "activeJobId": "",
            "jobs": [{
                "jobId": "queued-1",
                "status": "queued",
                "modelId": "next-model",
                "operation": "develop_story",
                "createdAt": 10,
                "queuePosition": 1,
            }],
        },
    )

    payload = app_module.app.test_client().get("/fs/director/activity").get_json()

    assert payload["runtimeMode"] == "remote"
    assert payload["runtimeProvider"] == "ollama"
    assert payload["phase"] == "queued"
    assert payload["model"] == "next-model"
    assert "modelSizeBytes" not in payload
    assert "contextSize" not in payload
    assert "remoteModelVramBytes" not in payload
    assert "usage" not in payload


def test_storyboard_route_is_independent_of_current_set(tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", str(root))

    client = app_module.app.test_client()

    created = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {
            "title": "Storm Hotel",
            "concept": "Arrival in a storm.",
            "tags": ["storm", "hotel"],
            "pinned": True,
        },
    })
    assert created.status_code == 200
    story = created.get_json()["story"]
    assert story["title"] == "Storm Hotel"

    listed = client.get("/fs/storyboard")
    assert listed.status_code == 200
    assert listed.get_json()["stories"][0]["id"] == story["id"]

    loaded = client.get("/fs/storyboard", query_string={"story": story["id"]})
    assert loaded.status_code == 200
    assert loaded.get_json()["story"]["concept"] == "Arrival in a storm."

    scene_added = client.post("/fs/storyboard", json={
        "operation": "add_scene",
        "storyId": story["id"],
        "scene": {
            "title": "Arrival",
            "prompt": "A car arrives at night.",
            "durationSeconds": 8,
        },
    })
    assert scene_added.status_code == 200
    scene = scene_added.get_json()["scene"]

    uploaded = client.post("/fs/storyboard/take_upload", data={
        "storyId": story["id"],
        "sceneId": scene["id"],
        "file": (BytesIO(b"fake-image"), "take.png"),
    }, content_type="multipart/form-data")
    assert uploaded.status_code == 200
    take = uploaded.get_json()["take"]
    assert take["sourceFilename"] == "take.png"

    rated = client.post("/fs/storyboard", json={
        "operation": "rate_take",
        "storyId": story["id"],
        "sceneId": scene["id"],
        "takeId": take["id"],
        "rating": 5,
    })
    assert rated.status_code == 200
    assert rated.get_json()["take"]["rating"] == 5

    selected = client.post("/fs/storyboard", json={
        "operation": "select_take",
        "storyId": story["id"],
        "sceneId": scene["id"],
        "takeId": take["id"],
    })
    assert selected.status_code == 200
    assert selected.get_json()["story"]["scenes"][scene["id"]]["selectedTakeId"] == take["id"]

    take_removed = client.post("/fs/storyboard", json={
        "operation": "remove_take",
        "storyId": story["id"],
        "sceneId": scene["id"],
        "takeId": take["id"],
    })
    assert take_removed.status_code == 200
    assert take["id"] in take_removed.get_json()["story"]["scenes"][scene["id"]]["removedTakes"]

    take_restored = client.post("/fs/storyboard", json={
        "operation": "restore_take",
        "storyId": story["id"],
        "sceneId": scene["id"],
        "takeId": take["id"],
    })
    assert take_restored.status_code == 200

    second_added = client.post("/fs/storyboard", json={
        "operation": "add_scene",
        "storyId": story["id"],
        "scene": {"title": "Second"},
    })
    second = second_added.get_json()["scene"]
    reference = client.post("/fs/storyboard", json={
        "operation": "set_scene_reference_from_take",
        "storyId": story["id"],
        "sceneId": second["id"],
        "role": "first_frame",
        "sourceSceneId": scene["id"],
        "sourceTakeId": take["id"],
        "frame": "last",
    })
    assert reference.status_code == 200
    assert reference.get_json()["reference"]["role"] == "first_frame"
    assert reference.get_json()["reference"]["mediaPath"] == take["mediaPath"]

    blocked = client.post("/fs/storyboard", json={
        "operation": "delete_scene",
        "storyId": story["id"],
        "sceneId": scene["id"],
    })
    assert blocked.status_code == 400
    assert "used as another Scene reference" in blocked.get_json()["error"]

    cleared = client.post("/fs/storyboard", json={
        "operation": "clear_scene_reference",
        "storyId": story["id"],
        "sceneId": second["id"],
        "role": "first_frame",
    })
    assert cleared.status_code == 200

    removed = client.post("/fs/storyboard", json={
        "operation": "delete_scene",
        "storyId": story["id"],
        "sceneId": scene["id"],
    })
    assert removed.status_code == 200
    assert scene["id"] in removed.get_json()["story"]["removedScenes"]

    restored = client.post("/fs/storyboard", json={
        "operation": "restore_scene",
        "storyId": story["id"],
        "sceneId": scene["id"],
    })
    assert restored.status_code == 200
    assert scene["id"] in restored.get_json()["story"]["scenes"]

    story_path = root / "output" / "storyboards" / story["id"] / "story.json"
    assert story_path.is_file()


def test_storyboard_media_route_serves_from_configured_output_root(tmp_path, monkeypatch):
    output_root = tmp_path / "creative"
    story_dir = output_root / "storyboards" / "story-1"
    story_dir.mkdir(parents=True)
    media = story_dir / "takes" / "scene-1" / "take-1.mp4"
    media.parent.mkdir(parents=True)
    media.write_bytes(b"video")
    monkeypatch.setattr(app_module.app_config, "output_root", lambda: output_root)

    client = app_module.app.test_client()
    response = client.get("/fs/storyboard/media", query_string={
        "story": "story-1",
        "path": "takes/scene-1/take-1.mp4",
    })

    assert response.status_code == 200
    assert response.data == b"video"


def test_storyboard_route_rejects_unknown_operation(tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", str(root))
    client = app_module.app.test_client()

    response = client.post("/fs/storyboard", json={"operation": "nope"})

    assert response.status_code == 400
    assert response.get_json() == {"ok": False, "error": "Unknown Storyboard operation."}


def test_storyboard_scene_removal_is_blocked_while_take_generation_is_pending(monkeypatch):
    monkeypatch.setattr(app_module, "llm_storyboard_target_busy", lambda *_args, **_kwargs: False)
    monkeypatch.setattr(
        app_module,
        "storyboard_generation_queue",
        lambda story_id: {
            "jobs": [
                {
                    "jobId": "take-job",
                    "storyId": story_id,
                    "sceneId": "scene-1",
                    "status": "running",
                }
            ]
        },
    )
    touched = []
    monkeypatch.setattr(
        app_module,
        "storyboard_delete_scene",
        lambda story_id, scene_id: touched.append((story_id, scene_id)) or {"id": story_id},
    )

    response = app_module.app.test_client().post("/fs/storyboard", json={
        "operation": "delete_scene",
        "storyId": "story-1",
        "sceneId": "scene-1",
    })

    assert response.status_code == 400
    assert "pending Take generation" in response.get_json()["error"]
    assert touched == []


def test_storyboard_generation_route_starts_and_reads_job(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_start_generation", lambda story_id, scene_id: {
        "jobId": "job-1",
        "storyId": story_id,
        "sceneId": scene_id,
        "status": "running",
    })
    monkeypatch.setattr(app_module, "storyboard_generation_status", lambda job_id: {
        "jobId": job_id,
        "status": "completed",
        "takeId": "take-1",
    })
    client = app_module.app.test_client()

    started = client.post("/fs/storyboard/generation", json={
        "storyId": "story-1",
        "sceneId": "scene-1",
    })
    assert started.status_code == 200
    assert started.get_json()["job"]["status"] == "running"

    status = client.get("/fs/storyboard/generation", query_string={"job": "job-1"})
    assert status.status_code == 200
    assert status.get_json()["job"]["takeId"] == "take-1"



def test_storyboard_assembly_route_exports_and_reads_current_export(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_export_selected_sequence", lambda story_id: {
        "storyId": story_id,
        "media": "selected-sequence.mp4",
        "mediaPath": "exports/selected-sequence.mp4",
        "itemCount": 1,
        "selection": [{"sceneId": "scene-1", "takeId": "take-1"}],
        "current": True,
    })
    monkeypatch.setattr(app_module, "storyboard_current_export", lambda story_id: {
        "storyId": story_id,
        "media": "selected-sequence.mp4",
        "mediaPath": "exports/selected-sequence.mp4",
        "itemCount": 1,
        "selection": [{"sceneId": "scene-1", "takeId": "take-1"}],
        "current": True,
    })
    client = app_module.app.test_client()

    exported = client.post("/fs/storyboard/assembly", json={"storyId": "story-1"})
    assert exported.status_code == 200
    assert exported.get_json()["export"]["media"] == "selected-sequence.mp4"

    current = client.get("/fs/storyboard/assembly", query_string={"story": "story-1"})
    assert current.status_code == 200
    assert current.get_json()["export"]["current"] is True


def test_storyboard_generation_capabilities_route(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_generation_capabilities", lambda: {
        "loras": ["characters/alice.safetensors"],
        "baseLoras": ["mh3/turbo.safetensors"],
    })
    client = app_module.app.test_client()

    response = client.get("/fs/storyboard/generation/capabilities")

    assert response.status_code == 200
    assert response.get_json()["loras"] == ["characters/alice.safetensors"]
    assert response.get_json()["baseLoras"] == ["mh3/turbo.safetensors"]


def test_storyboard_director_develop_request_queues_frozen_story_target(monkeypatch):
    story = {"id": "story-1", "concept": "A rise and fall story.", "sceneOrder": [], "scenes": {}}
    captured = {}

    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(
        app_module,
        "storyboard_build_llm_request",
        lambda loaded, scene_id, operation, instruction="": {
            "operation": operation,
            "output": "json",
            "prompt": "develop",
            "response_schema": {},
        },
    )
    monkeypatch.setattr(
        app_module,
        "enqueue_llm",
        lambda client, model, contract, context=None, label="": captured.update({
            "client": client,
            "model": model,
            "contract": contract,
            "context": context,
            "label": label,
        }) or {
            "jobId": "job-1",
            "client": client,
            "operation": contract["operation"],
            "modelId": model,
            "storyId": context["storyId"],
            "sceneId": context["sceneId"],
            "status": "queued",
            "queuePosition": 1,
        },
    )

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "develop_story",
        "model": "director.gguf",
    })

    assert response.status_code == 202
    assert response.get_json()["job"]["storyId"] == "story-1"
    assert captured["client"] == "storyboard"
    assert captured["context"] == {
        "storyId": "story-1",
        "sceneId": "",
        "operation": "develop_story",
        "replaceExisting": False,
    }


def test_storyboard_director_can_preview_exact_contract_without_queueing(monkeypatch):
    story = {
        "id": "story-1",
        "concept": "A quiet hotel.",
        "sceneOrder": ["scene-1"],
        "scenes": {
            "scene-1": {
                "id": "scene-1",
                "summary": "A woman enters the lobby.",
                "durationSeconds": 6,
                "references": [],
            }
        },
    }
    contract = {
        "operation": "write_prompt",
        "output": "json",
        "prompt": "[DIRECTOR CONTEXT]\nExact request.",
        "response_schema": {"type": "object"},
        "result_renderer": {"type": "h3_base", "mode": "T2VA", "duration": 6},
    }

    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(
        app_module,
        "storyboard_build_llm_request",
        lambda loaded, scene_id, operation, instruction="": contract,
    )
    monkeypatch.setattr(
        app_module,
        "enqueue_llm",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("preview must not queue")),
    )

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "sceneId": "scene-1",
        "operation": "write_prompt",
        "model": "director.gguf",
        "previewOnly": True,
    })

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["contract"] == contract
    assert payload["model"] == "director.gguf"


def test_storyboard_director_develop_fails_while_story_take_generation_is_pending(monkeypatch):
    story = {
        "id": "story-1",
        "concept": "Existing story.",
        "sceneOrder": ["scene-1"],
        "scenes": {"scene-1": {"id": "scene-1"}},
    }
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(
        app_module,
        "storyboard_generation_queue",
        lambda story_id: {"jobs": [{"jobId": "take-job"}]},
    )

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "develop_story",
        "model": "director.gguf",
        "replaceExisting": True,
    })

    assert response.status_code == 400
    assert "pending Take generation" in response.get_json()["error"]


def test_storyboard_generation_fails_loudly_while_develop_scenes_is_pending(monkeypatch):
    monkeypatch.setattr(
        app_module,
        "llm_storyboard_target_busy",
        lambda story_id, kind, scene_id="": kind == "scenes",
    )

    response = app_module.app.test_client().post("/fs/storyboard/generation", json={
        "storyId": "story-1",
        "sceneId": "scene-1",
    })

    assert response.status_code == 400
    assert "Story Scenes have pending Director work" in response.get_json()["error"]


def test_storyboard_take_metadata_is_not_blocked_by_pending_scene_plan(monkeypatch):
    monkeypatch.setattr(
        app_module,
        "llm_storyboard_target_busy",
        lambda story_id, kind, scene_id="": kind == "scenes",
    )
    monkeypatch.setattr(
        app_module,
        "storyboard_label_take",
        lambda story_id, scene_id, take_id, label: (
            {"id": story_id},
            {"id": take_id, "label": label},
        ),
    )

    response = app_module.app.test_client().post("/fs/storyboard", json={
        "operation": "label_take",
        "storyId": "story-1",
        "sceneId": "scene-1",
        "takeId": "take-1",
        "label": "Keeper",
    })

    assert response.status_code == 200
    assert response.get_json()["take"]["label"] == "Keeper"


def test_storyboard_director_requires_confirmation_before_replacing_existing_scenes(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: {
        "id": story_id,
        "concept": "Existing story.",
        "sceneOrder": ["scene-1"],
        "scenes": {"scene-1": {"id": "scene-1"}},
    })
    client = app_module.app.test_client()

    response = client.post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "develop_story",
        "model": "director.gguf",
    })

    assert response.status_code == 400
    assert "Confirm replacement" in response.get_json()["error"]


def test_storyboard_route_restores_persisted_previous_prompt(tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", str(root))
    client = app_module.app.test_client()

    story = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {"title": "Story"},
    }).get_json()["story"]
    scene = client.post("/fs/storyboard", json={
        "operation": "add_scene",
        "storyId": story["id"],
        "scene": {
            "prompt": "Director prompt.",
            "previousPrompt": "Original prompt.",
        },
    }).get_json()["scene"]

    restored = client.post("/fs/storyboard", json={
        "operation": "restore_previous_prompt",
        "storyId": story["id"],
        "sceneId": scene["id"],
    })

    assert restored.status_code == 200
    restored_scene = restored.get_json()["scene"]
    assert restored_scene["prompt"] == "Original prompt."
    assert restored_scene["previousPrompt"] == "Director prompt."


def test_storyboard_route_fails_loudly_when_manual_prompt_write_hits_pending_director(monkeypatch):
    monkeypatch.setattr(app_module, "llm_storyboard_target_busy", lambda story_id, kind, scene_id="": kind == "scene-prompt")
    client = app_module.app.test_client()

    response = client.post("/fs/storyboard", json={
        "operation": "update_scene",
        "storyId": "story-1",
        "sceneId": "scene-1",
        "scene": {"prompt": "Manual overwrite."},
    })

    assert response.status_code == 400
    assert "Scene prompt has pending Director work" in response.get_json()["error"]


def test_storyboard_route_can_permanently_delete_take(tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", str(root))
    client = app_module.app.test_client()

    created = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {"title": "Delete Take"},
    })
    story = created.get_json()["story"]
    scene = client.post("/fs/storyboard", json={
        "operation": "add_scene",
        "storyId": story["id"],
        "scene": {"title": "Scene"},
    }).get_json()["scene"]
    take = client.post("/fs/storyboard/take_upload", data={
        "storyId": story["id"],
        "sceneId": scene["id"],
        "file": (BytesIO(b"image"), "take.png"),
    }, content_type="multipart/form-data").get_json()["take"]
    media_path = root / "output" / "storyboards" / story["id"] / take["mediaPath"]
    assert media_path.is_file()

    deleted = client.post("/fs/storyboard", json={
        "operation": "delete_take",
        "storyId": story["id"],
        "sceneId": scene["id"],
        "takeId": take["id"],
    })

    assert deleted.status_code == 200
    current = deleted.get_json()["story"]["scenes"][scene["id"]]
    assert take["id"] not in current["takes"]
    assert not media_path.exists()

def test_storyboard_route_can_upload_scene_reference(tmp_path, monkeypatch):
    root = tmp_path / "root"
    root.mkdir()
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", str(root))
    client = app_module.app.test_client()

    story = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {"title": "Reference Upload"},
    }).get_json()["story"]
    scene = client.post("/fs/storyboard", json={
        "operation": "add_scene",
        "storyId": story["id"],
        "scene": {"title": "Scene"},
    }).get_json()["scene"]

    response = client.post("/fs/storyboard/reference_upload", data={
        "storyId": story["id"],
        "sceneId": scene["id"],
        "role": "last_frame",
        "file": (BytesIO(b"image"), "ending.png"),
    }, content_type="multipart/form-data")

    assert response.status_code == 200
    payload = response.get_json()
    reference = payload["reference"]
    assert reference["role"] == "last_frame"
    assert reference["source"] == "upload"
    media = root / "output" / "storyboards" / story["id"] / reference["mediaPath"]
    assert media.read_bytes() == b"image"




def test_storyboard_generation_route_cancels_only_queued_for_requested_story(monkeypatch):
    cancelled = []
    monkeypatch.setattr(
        app_module,
        "cancel_storyboard_pending_jobs",
        lambda story_id: cancelled.append(story_id),
    )
    monkeypatch.setattr(
        app_module,
        "stop_storyboard_jobs",
        lambda _story_id: (_ for _ in ()).throw(AssertionError("Cancel Takes must not stop the active Take.")),
    )
    monkeypatch.setattr(
        app_module,
        "storyboard_generation_queue",
        lambda story_id: {
            "jobs": [
                {
                    "jobId": "remaining",
                    "storyId": story_id,
                    "sceneId": "scene-2",
                    "status": "running",
                }
            ]
        },
    )

    response = app_module.app.test_client().post("/fs/storyboard/generation", json={
        "operation": "cancel_story",
        "storyId": "story-1",
    })

    assert response.status_code == 200
    assert cancelled == ["story-1"]
    assert response.get_json()["queue"]["jobs"][0]["status"] == "running"



def test_individual_development_apply_rejects_stale_story_revision(monkeypatch):
    story = {
        "id": "story-1",
        "updatedAt": "newer-revision",
        "concept": "Story.",
        "sceneOrder": [],
        "scenes": {},
    }
    applied = []
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(
        app_module,
        "storyboard_apply_developed_plan",
        lambda *args, **kwargs: applied.append((args, kwargs)),
    )

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "apply_individual_development",
        "model": "director.gguf",
        "expectedUpdatedAt": "older-revision",
        "plan": {"scenes": []},
    })

    assert response.status_code == 400
    assert "inputs changed" in response.get_json()["error"]
    assert applied == []


def test_individual_development_apply_uses_existing_atomic_plan_path(monkeypatch):
    story = {
        "id": "story-1",
        "updatedAt": "same-revision",
        "concept": "Story.",
        "sceneOrder": [],
        "scenes": {},
    }
    plan = {
        "scenes": [{
            "title": "Scene One",
            "summary": "Opening.",
            "prompt": "Full H3 prompt.",
            "suggestedDurationSeconds": 10,
        }]
    }
    applied = {
        "id": "story-1",
        "updatedAt": "applied-revision",
        "sceneOrder": ["scene-new"],
        "scenes": {"scene-new": {"id": "scene-new"}},
    }
    calls = []
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(app_module, "storyboard_generation_queue", lambda story_id: {"jobs": []})

    def fake_apply(story_id, received_plan, model_id=""):
        calls.append((story_id, received_plan, model_id))
        return applied

    monkeypatch.setattr(app_module, "storyboard_apply_developed_plan", fake_apply)

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "apply_individual_development",
        "model": "director.gguf",
        "expectedUpdatedAt": "same-revision",
        "plan": plan,
    })

    assert response.status_code == 200
    assert response.get_json()["sceneCount"] == 1
    assert calls == [("story-1", plan, "director.gguf")]


def test_individual_development_outline_freezes_source_revision(monkeypatch):
    story = {
        "id": "story-1",
        "updatedAt": "source-revision",
        "concept": "Story.",
        "sceneOrder": [],
        "scenes": {},
    }
    contract = {
        "operation": "develop_story_outline",
        "output": "json",
        "prompt": "outline",
        "response_schema": {"type": "object"},
    }
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: story)
    monkeypatch.setattr(app_module, "storyboard_generation_queue", lambda story_id: {"jobs": []})
    monkeypatch.setattr(
        app_module,
        "storyboard_build_llm_request",
        lambda loaded, scene_id, operation, instruction="", **kwargs: contract,
    )
    monkeypatch.setattr(
        app_module,
        "enqueue_llm",
        lambda *args, **kwargs: {"jobId": "outline-job"},
    )

    response = app_module.app.test_client().post("/fs/storyboard/director", json={
        "storyId": "story-1",
        "operation": "develop_story_outline",
        "model": "director.gguf",
    })

    assert response.status_code == 202
    assert response.get_json()["sourceUpdatedAt"] == "source-revision"


def test_storyboard_archive_route_blocks_pending_take_work(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: {"id": story_id})
    monkeypatch.setattr(app_module, "llm_storyboard_story_busy", lambda *_args: False)
    monkeypatch.setattr(app_module, "storyboard_generation_queue", lambda story_id: {
        "jobs": [{"status": "running", "storyId": story_id}]
    })
    response = app_module.app.test_client().post("/fs/storyboard", json={
        "operation": "archive_story", "storyId": "story-1"
    })
    assert response.status_code == 400
    assert "Take generation" in response.get_json()["error"]


def test_storyboard_archive_preview_route_is_nondestructive(monkeypatch):
    monkeypatch.setattr(app_module, "storyboard_load_story", lambda story_id: {"id": story_id})
    monkeypatch.setattr(app_module, "storyboard_archive_preview", lambda story_id: {
        "storyId": story_id, "reclaimableBytes": 100, "purgeTakeCount": 3,
    })
    response = app_module.app.test_client().post("/fs/storyboard", json={
        "operation": "archive_preview", "storyId": "story-1"
    })
    assert response.status_code == 200
    assert response.get_json()["preview"]["reclaimableBytes"] == 100


def test_workshop_context_and_atomic_shot_apply_preserve_other_sections():
    client = app_module.app.test_client()
    created = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {"title": "Lunar Exercise", "concept": "A surreal workout.",
                  "guidelines": {"variation": "Different movement in each shot."}},
    })
    assert created.status_code == 200
    story_id = created.get_json()["story"]["id"]
    original = (
        "Subject:\nAn exerciser.\n\nScene Overview:\nSurreal workout.\n\n"
        "integrated_multimodal_description:\n\n[Shot 1] (0s–6s)\nJogging.\n\n"
        "[Shot 2] (6s–12s)\nJumping.\n\n"
        "overall_soundscape:\nWind.\n\nnon_diegetic_music:\nOrchestra.\n"
    )
    added = client.post("/fs/storyboard", json={
        "operation": "add_scene", "storyId": story_id,
        "scene": {"title": "Exercise", "summary": "A lunar workout", "prompt": original},
    })
    assert added.status_code == 200
    scene_id = added.get_json()["scene"]["id"]
    context = client.post("/fs/storyboard", json={
        "operation": "workshop_context", "storyId": story_id, "sceneId": scene_id,
    })
    assert context.status_code == 200
    snapshot = context.get_json()["workshop"]
    assert snapshot["expectedPrompt"] == original
    assert "Jogging." in snapshot["shots"]
    assert snapshot["guidelines"]["variation"] == "Different movement in each shot."
    assert snapshot["extraSections"] == {
        "Subject": "An exerciser.",
        "Scene Overview": "Surreal workout.",
        "Soundscape": "Wind.",
        "Music": "Orchestra.",
    }
    replacement = "[Shot 1] (0s–6s)\nSprinting.\n\n[Shot 2] (6s–12s)\nLeaping."
    applied = client.post("/fs/storyboard", json={
        "operation": "workshop_apply_shots", "storyId": story_id,
        "sceneId": scene_id, "expectedPrompt": original, "shots": replacement,
    })
    assert applied.status_code == 200
    new_scene = applied.get_json()["scene"]
    assert "Sprinting." in new_scene["prompt"]
    assert new_scene["prompt"].split("integrated_multimodal_description:\n", 1)[0] == original.split("integrated_multimodal_description:\n", 1)[0]
    assert new_scene["prompt"].split("overall_soundscape:", 1)[1] == original.split("overall_soundscape:", 1)[1]
    assert new_scene["previousPrompt"] == original
    stale = client.post("/fs/storyboard", json={
        "operation": "workshop_apply_shots", "storyId": story_id,
        "sceneId": scene_id, "expectedPrompt": original, "shots": replacement,
    })
    assert stale.status_code == 400
    assert "changed since Workshop" in stale.get_json()["error"]
    restored = client.post("/fs/storyboard", json={
        "operation": "restore_previous_prompt", "storyId": story_id, "sceneId": scene_id,
    })
    assert restored.status_code == 200
    assert restored.get_json()["scene"]["prompt"] == original


def test_workshop_proposal_uses_fixed_structured_chat_schema(monkeypatch):
    captured = {}
    def fake_enqueue(client, model, contract, context, label):
        captured.update({"client": client, "model": model, "contract": contract, "label": label})
        return {"jobId": "shot-proposal-job", "status": "queued"}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)
    response = app_module.app.test_client().post("/fs/director/chat", json={
        "model": "local::dummy.gguf",
        "operation": "storyboard_workshop_shots",
        "messages": [{"role": "user", "content": "Enhance Shot 2"}],
    })
    assert response.status_code == 202
    assert captured["client"] == "chat"
    assert captured["contract"]["operation"] == "storyboard_workshop_shots"
    assert captured["contract"]["response_schema"]["required"] == ["summary", "shots"]
    assert captured["label"] == "Storyboard Shot Proposal"


def test_storyboard_reviewed_guidelines_route_applies_only_approved_fields():
    client = app_module.app.test_client()
    story = client.post("/fs/storyboard", json={
        "operation": "create_story",
        "story": {"title": "Director workshop", "guidelines": {"visualFocus": "Old view", "pacing": "Gentle."}},
    }).get_json()["story"]
    result = client.post("/fs/storyboard", json={
        "operation": "apply_reviewed_guidelines", "storyId": story["id"],
        "expected": {"pacing": "Gentle."}, "changes": {"pacing": "Quick transitions."},
    })
    assert result.status_code == 200
    assert result.get_json()["story"]["guidelines"] == {
        "visualFocus": "Old view", "pacing": "Quick transitions.",
    }
    stale = client.post("/fs/storyboard", json={
        "operation": "apply_reviewed_guidelines", "storyId": story["id"],
        "expected": {"pacing": "Gentle."}, "changes": {"pacing": "Another direction."},
    })
    assert stale.status_code == 400
    assert "changed since review" in stale.get_json()["error"]


def test_director_chat_story_guideline_proposal_is_retired(monkeypatch):
    def enqueue(*args, **kwargs):
        raise AssertionError("Retired guideline proposal must not launch another model call")

    monkeypatch.setattr(app_module, "enqueue_llm", enqueue)
    response = app_module.app.test_client().post("/fs/director/chat", json={
        "model": "director", "operation": "storyboard_story_guidelines",
        "messages": [{"role": "user", "content": "We decided to change the pacing."}],
    })
    assert response.status_code == 400
    assert "Unsupported Director Chat operation" in response.get_json()["error"]


def test_storyboard_chat_preserves_inline_story_reference_in_director_request(monkeypatch):
    captured = {}

    def capture(client, model, contract, context=None, label=""):
        captured.update({"client": client, "contract": contract})
        return {"jobId": "story-reference-1"}

    monkeypatch.setattr(app_module, "enqueue_llm", capture)
    story_text = '[ATTACHED STORYBOARD REFERENCE - supplied inline in this request]\\nStory: Escape: {"concept":"Lost rover"}'
    messages = [
        {"role": "system", "content": "Storyboard creative workshop."},
        {"role": "user", "content": story_text + "\\n[AUTHOR MESSAGE]\\nWhat is the premise?"},
    ]
    response = app_module.app.test_client().post("/fs/director/chat", json={
        "model": "director", "messages": messages,
    })
    assert response.status_code == 202
    assert captured["client"] == "chat"
    assert captured["contract"]["messages"] == messages
    assert story_text in captured["contract"]["messages"][-1]["content"]


def test_scene_summary_route_queues_missing_and_returns_current_without_model(monkeypatch):
    from tool.server import storyboard_store as store

    story = store.create_story({"title": "Project"})
    story, scene = store.add_scene(story["id"], {"prompt": "Mara enters."})
    client = app_module.app.test_client()
    calls = []

    def enqueue(client_name, model, contract, context, label):
        calls.append((client_name, model, contract, context))
        return {"jobId": "summary-job"}

    monkeypatch.setattr(app_module, "enqueue_llm", enqueue)
    request = {"storyId": story["id"], "sceneId": scene["id"],
               "operation": "summarize_scene", "model": "director"}

    def submit():
        return client.post("/fs/storyboard/director", json=request)

    response = submit()
    assert response.status_code == 202 and response.get_json()["job"]["jobId"] == "summary-job"
    assert calls[0][2]["prompt"] == scene["prompt"]
    store.save_scene_summary(story["id"], scene["id"], calls[0][2]["sourceSignature"], "Mara arrives.")
    cached = submit()
    assert cached.status_code == 200 and cached.get_json()["summary"] == "Mara arrives."
    assert len(calls) == 1
    store.update_scene(story["id"], scene["id"], {"prompt": "Mara leaves."})
    assert submit().status_code == 202 and len(calls) == 2
    store.update_scene(story["id"], scene["id"], {"prompt": ""})
    empty = submit()
    assert empty.status_code == 200 and empty.get_json()["summary"] is None
    assert len(calls) == 2


def test_discuss_project_route_resumes_by_id_and_returns_current_summaries(tmp_path, monkeypatch):
    from tool.server import storyboard_store as store
    monkeypatch.setattr(app_module.app_config, "app_state_root", lambda: tmp_path / "state")
    first = store.create_story({"title": "Shared title"})
    project = store.create_story({"title": "Shared title", "concept": "The actual project"})
    story, scene = store.add_scene(project["id"], {"title": "Arrival", "prompt": "Full arrival prompt"})
    store.save_scene_summary(story["id"], scene["id"], store.scene_summary_signature(scene["prompt"]), "A brief arrival.")
    client = app_module.app.test_client()
    first_chat = client.post("/fs/director/chats", json={"mode": "storyboard", "projectId": first["id"]})
    created = client.post("/fs/director/chats", json={"mode": "storyboard", "projectId": project["id"]})
    assert first_chat.status_code == created.status_code == 201
    chat = created.get_json()["chat"]
    assert chat["id"] != first_chat.get_json()["chat"]["id"]
    resumed = client.post("/fs/director/chats", json={"mode": "storyboard", "projectId": project["id"]})
    assert resumed.status_code == 200
    assert resumed.get_json()["chat"]["id"] == chat["id"]
    snapshot = client.get("/fs/storyboard/discussion", query_string={"storyId": project["id"]})
    assert snapshot.status_code == 200
    context = snapshot.get_json()
    assert context["project"]["concept"] == "The actual project"
    assert context["scenes"][0]["summary"] == "A brief arrival."
    assert "prompt" not in context["scenes"][0]
    store.update_scene(project["id"], scene["id"], {"prompt": "Changed prompt"})
    context = client.get("/fs/storyboard/discussion", query_string={"storyId": project["id"]}).get_json()
    assert context["scenes"][0]["hasPrompt"] and context["scenes"][0]["summary"] is None
