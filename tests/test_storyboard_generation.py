import pytest

from tool.server import execution_queue
from tool.server import inference_runner
from tool.server import storyboard_generation
from tool.server import storyboard_store


@pytest.fixture
def storyboard_fs(tmp_path, monkeypatch):
    monkeypatch.setattr(storyboard_store.app_config, "FS_ROOT", str(tmp_path))
    monkeypatch.setattr(storyboard_store.app_config, "output_root", lambda: tmp_path / "output")
    execution_queue._resource_owner = ""
    execution_queue.clear_transient_receipts()
    storyboard_generation._startup_reconciled = False
    inference_runner._startup_reconciled = True
    return tmp_path


def test_storyboard_terminal_generation_receipt_is_removed_when_consumed(storyboard_fs):
    storyboard_generation._startup_reconciled = True
    queued = execution_queue.enqueue(
        inference_runner.EXECUTION_LANE,
        {"request": {"modelId": "minimax_h3"}},
        metadata={
            "client": "storyboard",
            "storyId": "story-1",
            "sceneId": "scene-1",
            "label": "Scene 1",
            "modelId": "minimax_h3",
            "mediaKind": "video",
        },
    )
    execution_queue.claim_next(inference_runner.EXECUTION_LANE)
    execution_queue.finish_job_transient(queued["id"], status="completed", result={"takeId": "take-1"})

    delivered = storyboard_generation.generation_status(queued["id"], consume=True)

    assert delivered["status"] == "completed"
    assert delivered["takeId"] == "take-1"
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(queued["id"])



def test_scene_settings_preserve_manual_prompt_and_render_controls(storyboard_fs, monkeypatch):
    monkeypatch.setattr(storyboard_generation.secrets, "randbelow", lambda _limit: 4242)
    scene = {
        "prompt": "A quiet hallway.",
        "entryState": "The hall is empty.",
        "exitState": "A door at the far end opens.",
        "durationSeconds": 8,
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 0.4,
        "seedMode": "random",
    }

    settings = storyboard_generation._scene_settings(scene)

    assert settings["prompt"] == "A quiet hallway."
    assert settings["sourcePrompt"] == "A quiet hallway."
    assert settings["entryState"] == "The hall is empty."
    assert settings["exitState"] == "A door at the far end opens."
    assert settings["seed"] == 4242


def test_scene_settings_does_not_inject_legacy_shared_continuity(storyboard_fs, monkeypatch):
    monkeypatch.setattr(storyboard_generation.secrets, "randbelow", lambda _limit: 7)
    story = {
        "development": {
            "plan": {
                "sharedContext": {
                    "subjects": [{"id": "mara", "label": "Mara", "description": "Mara has a dark bob."}],
                    "wardrobes": [],
                    "locations": [],
                    "persistentFacts": [],
                }
            }
        },
        "generationDefaults": {"aspectRatio": "4:3 (Standard)", "megapixels": 0.2},
    }
    scene = {
        "prompt": "Director-authored prompt stays untouched.",
        "sharedContextRefs": ["mara"],
        "durationSeconds": 6,
        "seedMode": "random",
    }

    settings = storyboard_generation._scene_settings(scene, story)

    assert settings["prompt"] == "Director-authored prompt stays untouched."
    assert settings["sourcePrompt"] == "Director-authored prompt stays untouched."
    assert "Continuity anchors" not in settings["prompt"]


def test_storyboard_request_adds_only_reference_alignment_to_authored_prompt():
    settings = {
        "prompt": "Director-authored prompt.",
        "sourcePrompt": "Director-authored prompt.",
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 0.4,
        "duration": 10,
        "seed": 1,
        "loras": [],
        "entryState": "",
        "exitState": "",
        "seedMode": "fixed",
        "references": [{"role": "first_frame", "mediaPath": "references/start.png"}],
    }

    request = storyboard_generation._storyboard_request(settings)

    assert request["sourcePrompt"] == "Director-authored prompt."
    assert request["prompt"].endswith("\n\nDirector-authored prompt.")
    assert request["prompt"].startswith(
        "For the target video, at 0.00 seconds into the target video, "
    )

def test_scene_settings_inherit_story_generation_defaults(storyboard_fs, monkeypatch):
    monkeypatch.setattr(storyboard_generation.secrets, "randbelow", lambda _limit: 99)
    story = {
        "generationDefaults": {"aspectRatio": "21:9 (Ultrawide)", "megapixels": 0.45},
    }
    scene = {
        "prompt": "A wide establishing shot.",
        "durationSeconds": 7,
        "aspectRatio": None,
        "megapixels": None,
        "seedMode": "random",
    }

    settings = storyboard_generation._scene_settings(scene, story)

    assert settings["aspectRatio"] == "21:9 (Ultrawide)"
    assert settings["megapixels"] == 0.45
    assert settings["seed"] == 99

def test_scene_settings_reject_h3_duration_outside_supported_range(storyboard_fs):
    with pytest.raises(ValueError, match="between 4 and 15"):
        storyboard_generation._scene_settings({
            "prompt": "Prompt",
            "durationSeconds": 3,
            "aspectRatio": "4:3 (Standard)",
            "megapixels": 0.2,
            "seedMode": "random",
        })
    with pytest.raises(ValueError, match="between 4 and 15"):
        storyboard_generation._scene_settings({
            "prompt": "Prompt",
            "durationSeconds": 16,
            "aspectRatio": "4:3 (Standard)",
            "megapixels": 0.2,
            "seedMode": "random",
        })


def test_scene_settings_resolve_story_loras_before_queueing(storyboard_fs):
    story = storyboard_store.create_story({
        "title": "Story",
        "loras": [
            {"name": "characters/alice.safetensors", "strength": 0.8},
            {"name": "styles/film.safetensors", "strength": 0.5},
            {"name": "styles/noir.safetensors", "strength": 0.9, "enabled": False},
        ],
    })
    story, scene = storyboard_store.add_scene(story["id"], {
        "prompt": "Prompt",
        "storyLoraOverrides": [
            {"name": "characters/alice.safetensors", "strength": 0.7},
            {"name": "styles/film.safetensors", "enabled": False},
        ],
        "loras": [{"name": "clothing/dress.safetensors", "strength": 0.6}],
    })

    settings = storyboard_generation._scene_settings(scene, story)

    assert settings["loras"] == [
        {"name": "characters/alice.safetensors", "strength": 0.7},
        {"name": "clothing/dress.safetensors", "strength": 0.6},
    ]


def test_storyboard_request_leaves_wildcards_for_comfyui_workflow(storyboard_fs):
    settings = {
        "prompt": (
            "integrated_multimodal_description: [Shot 1] Continuity anchors — "
            "Wardrobe: She wears literal {red|blue} stitching. {walks|runs}.\n\n"
            "overall_soundscape: Room tone.\n\nnon_diegetic_music: N/A"
        ),
        "sourcePrompt": (
            "integrated_multimodal_description: [Shot 1] {walks|runs}.\n\n"
            "overall_soundscape: Room tone.\n\nnon_diegetic_music: N/A"
        ),
        "sharedContext": "Wardrobe: She wears literal {red|blue} stitching.",
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "duration": 6,
        "seed": 1,
        "seedMode": "fixed",
        "entryState": "",
        "exitState": "",
        "loras": [],
        "references": [],
    }

    request = storyboard_generation._storyboard_request(settings)

    assert "{walks|runs}" in request["prompt"]
    assert "{red|blue}" in request["prompt"]
    assert request["sourcePrompt"] == settings["sourcePrompt"]


def test_storyboard_request_preserves_full_reference_provenance(storyboard_fs):
    reference = {
        "role": "first_frame",
        "mediaPath": "references/first.png",
        "source": "take",
        "sourceTakeId": "take-previous",
        "frame": "last",
    }
    request = storyboard_generation._storyboard_request({
        "prompt": "Prompt",
        "sourcePrompt": "Prompt",
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "duration": 6,
        "seed": 1,
        "seedMode": "fixed",
        "entryState": "",
        "exitState": "",
        "loras": [],
        "references": [reference],
    })

    assert request["references"] == {"first_frame": "references/first.png"}
    assert request["referenceRecords"] == [reference]


def test_storyboard_request_rejects_unsupported_guide_frame(storyboard_fs):
    settings = {
        "prompt": "Prompt",
        "sourcePrompt": "Prompt",
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "duration": 6,
        "seed": 1,
        "seedMode": "fixed",
        "entryState": "",
        "exitState": "",
        "loras": [],
        "references": [{"role": "guide_frame", "mediaPath": "references/guide.png"}],
    }

    with pytest.raises(RuntimeError, match="Guide-frame references"):
        storyboard_generation._storyboard_request(settings)


def test_generation_capabilities_reuse_shared_h3_model(monkeypatch):
    class FakeModel:
        def load_template(self):
            return {"template": True}

        def available_lora_names(self, _available_names):
            return ["characters/alice.safetensors", "mh3/turbo.safetensors"]

        def resolve_assets(self, template, _available_names, _resolve_name):
            assert template == {"template": True}
            return {"resolved": True}

        def base_loras(self, _resolved):
            return ["mh3/turbo.safetensors"]

    monkeypatch.setattr(storyboard_generation, "get_inference_model", lambda _model_id: FakeModel())
    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "system_stats",
        lambda: (_ for _ in ()).throw(AssertionError("LoRA capability discovery must not depend on a generic health probe.")),
    )

    payload = storyboard_generation.generation_capabilities()

    assert payload == {
        "available": True,
        "error": "",
        "loras": ["characters/alice.safetensors"],
        "baseLoras": ["mh3/turbo.safetensors"],
        "modes": storyboard_generation.mode_options("minimax_h3"),
    }


def test_storyboard_generation_queues_frozen_request_on_global_lane(storyboard_fs):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Second",
        "prompt": "Second prompt.",
        "durationSeconds": 7,
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 0.3,
        "seedMode": "fixed",
        "seed": 22,
    })

    queued = storyboard_generation.start_generation(story["id"], scene["id"])

    assert queued["status"] == "queued"
    assert queued["queuePosition"] == 1
    stored = execution_queue.get_job(queued["jobId"], include_payload=True)
    assert stored["lane"] == inference_runner.EXECUTION_LANE
    assert stored["metadata"]["client"] == "storyboard"
    assert stored["payload"]["request"]["prompt"] == "Second prompt."
    assert stored["payload"]["request"]["settings"]["duration"] == 7.0
    assert stored["payload"]["request"]["settings"]["seed"] == 22

    storyboard_store.update_scene(story["id"], scene["id"], {"prompt": "Edited later."})
    stored_after_edit = execution_queue.get_job(queued["jobId"], include_payload=True)
    assert stored_after_edit["payload"]["request"]["prompt"] == "Second prompt."


def test_storyboard_generation_uses_global_inference_queue_positions(storyboard_fs):
    generate = execution_queue.enqueue(
        inference_runner.EXECUTION_LANE,
        {"request": {"modelId": "krea2_raw"}},
        metadata={
            "client": "generate",
            "label": "Generate",
            "modelId": "krea2_raw",
            "mediaKind": "image",
        },
    )
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "First",
        "prompt": "First prompt.",
        "durationSeconds": 6,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "seedMode": "fixed",
        "seed": 1,
    })

    take = storyboard_generation.start_generation(story["id"], scene["id"])

    assert execution_queue.get_job(generate["id"])["queuePosition"] == 1
    assert take["queuePosition"] == 2
    projected = storyboard_generation.generation_queue(story["id"])
    assert [job["jobId"] for job in projected["jobs"]] == [take["jobId"]]
    assert projected["jobs"][0]["queuePosition"] == 2


def test_storyboard_generation_allows_multiple_take_jobs_for_same_scene(storyboard_fs, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "First",
        "prompt": "First prompt.",
        "durationSeconds": 6,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "seedMode": "random",
    })

    seeds = iter([101, 202, 303])
    monkeypatch.setattr(storyboard_generation.secrets, "randbelow", lambda _limit: next(seeds))

    jobs = [
        storyboard_generation.start_generation(story["id"], scene["id"])
        for _ in range(3)
    ]

    assert [job["queuePosition"] for job in jobs] == [1, 2, 3]
    payloads = [
        execution_queue.get_job(job["jobId"], include_payload=True)["payload"]["request"]
        for job in jobs
    ]
    assert len({payload["settings"]["seed"] for payload in payloads}) == 3


def test_cancel_storyboard_pending_jobs_leaves_current_take_running(storyboard_fs):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "prompt": "Prompt.",
        "durationSeconds": 6,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "seedMode": "fixed",
        "seed": 1,
    })

    active = storyboard_generation.start_generation(story["id"], scene["id"])
    queued = storyboard_generation.start_generation(story["id"], scene["id"])
    execution_queue.claim_next(inference_runner.EXECUTION_LANE)
    execution_queue.mark_running(active["jobId"])

    cancelled = inference_runner.cancel_storyboard_pending_jobs(story["id"])

    assert [job["id"] for job in cancelled] == [queued["jobId"]]
    assert execution_queue.get_job(active["jobId"])["status"] == "running"
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(queued["jobId"])
    assert execution_queue.transient_receipt(queued["jobId"])["status"] == "cancelled"


def test_storyboard_generation_exposes_only_cancel_and_stop(storyboard_fs):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "prompt": "Prompt.",
        "durationSeconds": 6,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "seedMode": "fixed",
        "seed": 1,
    })

    active = storyboard_generation.start_generation(story["id"], scene["id"])
    queued = storyboard_generation.start_generation(story["id"], scene["id"])
    execution_queue.claim_next(inference_runner.EXECUTION_LANE)
    execution_queue.mark_running(active["jobId"])

    stopped = storyboard_generation.generation_action("stop", active["jobId"])
    assert stopped["job"]["status"] == "stopping"
    assert stopped["job"]["requestedAction"] == "stop"

    cancelled = storyboard_generation.generation_action("cancel", queued["jobId"])
    assert cancelled["job"]["status"] == "cancelled"

    with pytest.raises(ValueError, match="Unsupported Storyboard generation action"):
        storyboard_generation.generation_action("pause_queue")


def test_storyboard_cancel_response_does_not_depend_on_terminal_receipt_remaining(storyboard_fs, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "prompt": "Prompt.",
        "durationSeconds": 6,
        "aspectRatio": "4:3 (Standard)",
        "megapixels": 0.2,
        "seedMode": "fixed",
        "seed": 1,
    })
    queued = storyboard_generation.start_generation(story["id"], scene["id"])
    original_action = inference_runner.action

    def consume_after_action(operation, job_id="", direction="", position=None):
        payload = original_action(operation, job_id=job_id, direction=direction, position=position)
        execution_queue.transient_receipt(job_id, consume=True)
        return payload

    monkeypatch.setattr(inference_runner, "action", consume_after_action)

    cancelled = storyboard_generation.generation_action("cancel", queued["jobId"])

    assert cancelled["job"]["status"] == "cancelled"
    assert cancelled["job"]["jobId"] == queued["jobId"]
    assert cancelled["job"]["storyId"] == story["id"]
    assert cancelled["job"]["sceneId"] == scene["id"]
    with pytest.raises(FileNotFoundError):
        execution_queue.transient_receipt(queued["jobId"])


def test_completed_generation_becomes_story_take_with_frozen_provenance(storyboard_fs, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Scene",
        "prompt": "A woman enters an empty studio.",
        "entryState": "The studio is empty and dark.",
        "exitState": "She stands just inside the doorway.",
        "durationSeconds": 6,
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 0.3,
        "seedMode": "fixed",
        "seed": 77,
    })

    class FakeModel:
        def load_template(self):
            return {}

        def build_workflow(
            self,
            template,
            prompt,
            settings,
            loras,
            uploaded,
            prefix,
            available_names,
            resolve_name,
        ):
            assert prompt == "A woman enters an empty studio."
            assert settings["duration"] == 6.0
            assert prefix.startswith("webcap-storyboard/")
            return {"workflow": True}

        def effective_input(self, workflow):
            assert workflow == {"workflow": True}
            return {
                "prompt": "A woman enters an empty studio.",
                "promptMode": "fixed",
                "seed": 77,
                "aspectRatio": "16:9 (Widescreen)",
                "megapixels": 0.3,
                "durationSeconds": 6.0,
                "references": {},
                "loras": [],
            }

        def find_output_ref(self, outputs):
            return outputs

    monkeypatch.setattr(storyboard_generation, "get_inference_model", lambda _model_id: FakeModel())
    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "queue_managed_workflow",
        lambda _job_id, _workflow: "comfy-123",
    )
    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "wait_for_output",
        lambda _prompt_id, _job_id, _finder: {
            "filename": "render.mp4",
            "subfolder": "webcap-storyboard",
            "type": "output",
        },
    )
    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "download_output",
        lambda _ref: b"generated-video",
    )

    queued = storyboard_generation.start_generation(story["id"], scene["id"])
    execution_queue.claim_next(inference_runner.EXECUTION_LANE)
    inference_runner._execute_claimed(queued["jobId"])

    loaded = storyboard_store.load_story(story["id"])
    current = loaded["scenes"][scene["id"]]
    assert len(current["takeOrder"]) == 1
    take = current["takes"][current["takeOrder"][0]]
    assert take["generated"] is True
    assert take["prompt"] == "A woman enters an empty studio."
    assert take["entryState"] == "The studio is empty and dark."
    assert take["exitState"] == "She stands just inside the doorway."
    assert take["durationSeconds"] == 6.0
    assert take["seed"] == 77
    assert take["aspectRatio"] == "16:9 (Widescreen)"
    assert take["megapixels"] == 0.3
    assert take["references"] == []
    assert take["loras"] == []
    assert take["workflowProfile"] == "minimax_h3_storyboard_v1"
    assert take["providerJobId"] == "comfy-123"
    assert take["effectiveInput"]["prompt"] == "A woman enters an empty studio."
    assert take["effectiveInput"]["seed"] == 77
    media_path = storyboard_fs / "output" / "storyboards" / story["id"] / take["mediaPath"]
    assert media_path.read_bytes() == b"generated-video"
    assert storyboard_generation.generation_status(queued["jobId"])["status"] == "completed"

def test_legacy_storyboard_queue_migration_is_restart_idempotent(storyboard_fs):
    legacy = execution_queue.enqueue(
        storyboard_generation.LEGACY_EXECUTION_LANE,
        {
            "storyId": "story-1",
            "sceneId": "scene-1",
            "settings": {
                "prompt": "Prompt",
                "sourcePrompt": "Prompt",
                "entryState": "",
                "exitState": "",
                        "aspectRatio": "4:3 (Standard)",
                "megapixels": 0.2,
                "duration": 6,
                "seed": 1,
                "seedMode": "fixed",
                "references": [],
                "loras": [],
            },
        },
        metadata={"storyId": "story-1", "sceneId": "scene-1"},
        job_id="legacy-storyboard-job",
    )
    inference_runner.enqueue_storyboard(
        {
            "modelId": "minimax_h3",
            "mediaKind": "video",
            "prompt": "Prompt",
            "sourcePrompt": "Prompt",
            "settings": {
                "aspectRatio": "4:3 (Standard)",
                "megapixels": 0.2,
                "duration": 6,
                "seed": 1,
            },
            "loras": [],
            "references": {},
            "referenceRecords": [],
                "entryState": "",
            "exitState": "",
            "seedMode": "fixed",
        },
        "story-1",
        "scene-1",
        migrated_from_job_id=legacy["id"],
        deferred=True,
    )

    storyboard_generation.reconcile_startup()

    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(legacy["id"])
    assert execution_queue.recent_snapshot(storyboard_generation.LEGACY_EXECUTION_LANE) == []
    current = execution_queue.lane_snapshot(inference_runner.EXECUTION_LANE)
    migrated = [
        job for job in current["jobs"]
        if (job.get("metadata") or {}).get("migratedFromJobId") == legacy["id"]
    ]
    assert len(migrated) == 1
    assert migrated[0]["status"] == "backlog"
    assert inference_runner._monitor_has_work() is False

def test_storyboard_generation_cleans_owned_comfy_reference_inputs_after_capture(storyboard_fs, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Scene",
        "prompt": "A woman enters an empty studio.",
        "durationSeconds": 6,
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 0.3,
        "seedMode": "fixed",
        "seed": 77,
    })
    story, reference = storyboard_store.set_scene_reference_upload(
        story["id"], scene["id"], "first_frame", "first.png", __import__("io").BytesIO(b"image")
    )

    class FakeModel:
        def load_template(self):
            return {}

        def build_workflow(
            self,
            template,
            prompt,
            settings,
            loras,
            uploaded,
            prefix,
            available_names,
            resolve_name,
        ):
            assert uploaded["first_frame"].endswith(".png")
            return {"workflow": True}

        def effective_input(self, workflow):
            assert workflow == {"workflow": True}
            return {
                "prompt": "A woman enters an empty studio.",
                "promptMode": "fixed",
                "seed": 77,
                "aspectRatio": "16:9 (Widescreen)",
                "megapixels": 0.3,
                "durationSeconds": 6.0,
                "references": {"first_frame": "uploaded/first.png"},
                "loras": [],
            }

        def find_output_ref(self, outputs):
            return outputs

    monkeypatch.setattr(storyboard_generation, "get_inference_model", lambda _model_id: FakeModel())
    monkeypatch.setattr(storyboard_generation.inference_runtime, "upload_image", lambda _path, subfolder, filename=None: subfolder + "/" + str(filename))
    monkeypatch.setattr(storyboard_generation.inference_runtime, "available_names", lambda *_args: [])
    monkeypatch.setattr(storyboard_generation.inference_runtime, "resolve_name", lambda value, *_args: value)
    monkeypatch.setattr(storyboard_generation.inference_runtime, "queue_managed_workflow", lambda _job_id, _workflow: "comfy-123")
    output_ref = {"filename": "render.mp4", "subfolder": "webcap-storyboard", "type": "output"}
    monkeypatch.setattr(storyboard_generation.inference_runtime, "wait_for_output", lambda *_args: output_ref)
    monkeypatch.setattr(storyboard_generation.inference_runtime, "download_output", lambda _ref: b"video")
    cleaned = []
    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "cleanup_uploaded_inputs",
        lambda uploaded, output, owned_prefix="": cleaned.append((list(uploaded), output, owned_prefix)) or 1,
    )
    monkeypatch.setattr(storyboard_generation.inference_runtime, "cleanup_saved_output", lambda _ref: True)

    queued = storyboard_generation.start_generation(story["id"], scene["id"])
    execution_queue.claim_next(inference_runner.EXECUTION_LANE)
    inference_runner._execute_claimed(queued["jobId"])

    assert len(cleaned) == 1
    uploaded, captured_output, owned_prefix = cleaned[0]
    assert uploaded[0].endswith(".png")
    assert captured_output == output_ref
    assert owned_prefix == (
        "webcap-storyboard/" + story["id"] + "/" + scene["id"] + "/" +
        queued["jobId"] + "/references"
    )

def test_owned_comfy_reference_cleanup_is_scoped_to_job_prefix(tmp_path, monkeypatch):
    comfy = tmp_path / "ComfyUI"
    output = comfy / "output" / "webcap-storyboard" / "story" / "scene" / "job" / "render.mp4"
    owned = comfy / "input" / "webcap-storyboard" / "story" / "scene" / "job" / "references" / "first.png"
    other = comfy / "input" / "webcap-storyboard" / "story" / "scene" / "other" / "references" / "first.png"
    output.parent.mkdir(parents=True)
    owned.parent.mkdir(parents=True)
    other.parent.mkdir(parents=True)
    output.write_bytes(b"video")
    owned.write_bytes(b"owned")
    other.write_bytes(b"other")

    monkeypatch.setattr(
        storyboard_generation.inference_runtime,
        "local_saved_output_path",
        lambda _ref: output,
    )

    removed = storyboard_generation.inference_runtime.cleanup_uploaded_inputs(
        [
            "webcap-storyboard/story/scene/job/references/first.png",
            "webcap-storyboard/story/scene/other/references/first.png",
        ],
        {"filename": "render.mp4", "type": "output"},
        owned_prefix="webcap-storyboard/story/scene/job/references",
    )

    assert removed == 1
    assert not owned.exists()
    assert other.read_bytes() == b"other"



def test_storyboard_request_canonicalizes_legacy_alignment_prefix():
    legacy = (
        "How the reference pictures align with the target video — <Picture 1> (from [Shot N]) "
        "aligns with the 6.00-second mark of the target video.\n\n"
        "A woman crosses a lobby."
    )
    settings = {
        "sourcePrompt": legacy,
        "prompt": legacy,
        "aspectRatio": "16:9 (Widescreen)",
        "megapixels": 1.0,
        "duration": 8,
        "seed": 7,
        "seedMode": "fixed",
        "references": [{"role": "first_frame", "mediaPath": "refs/first.png"}],
        "loras": [],
    }

    request = storyboard_generation._storyboard_request(settings)

    assert request["prompt"] == (
        "For the target video, at 0.00 seconds into the target video, "
        "<Picture 1> (from [Shot 1]) is fully referenced.\n\n"
        "A woman crosses a lobby."
    )

    settings["references"] = []
    request = storyboard_generation._storyboard_request(settings)
    assert request["prompt"] == "A woman crosses a lobby."
