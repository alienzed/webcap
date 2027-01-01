import json
import time
from pathlib import Path

import pytest

from tool.server import config as app_config
from tool.server import execution_queue
from tool.server import gpu_prep
from tool.server import llm_runner
from tool.server import storyboard_llm_runtime
from tool.server import storyboard_store


@pytest.fixture
def llm_root(tmp_path, monkeypatch):
    monkeypatch.setattr(app_config, "FS_ROOT", Path(tmp_path))
    monkeypatch.setattr(app_config, "output_root", lambda: Path(tmp_path) / "output")
    execution_queue._resource_owner = ""
    execution_queue.clear_transient_receipts()
    execution_queue.ephemeral_lane("llm").clear()
    llm_runner._startup_reconciled = True
    llm_runner._monitor_thread = None
    storyboard_llm_runtime.clear_stop_request()
    monkeypatch.setattr(llm_runner, "_ensure_monitor_started", lambda: None)
    monkeypatch.setattr(gpu_prep, "prepare_gpu_for", lambda _owner: True)
    return tmp_path


def test_local_gpu_work_runnable_uses_real_ephemeral_fifo_head(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda model_id: model_id == "local")
    remote = llm_runner.enqueue(
        "chat",
        "remote",
        {"operation": "freeform_chat", "prompt": "Remote.", "output": "text"},
    )
    local = llm_runner.enqueue(
        "storyboard",
        "local",
        {"operation": "write_prompt", "prompt": "Local.", "output": "text"},
    )

    assert llm_runner.local_gpu_work_runnable() is False

    execution_queue.ephemeral_lane("llm").reorder_job(local["jobId"], position=0)
    assert llm_runner.local_gpu_work_runnable() is True


def test_llm_preclaim_failure_releases_gpu_and_leaves_job_queued(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "clear_stop_request",
        lambda: (_ for _ in ()).throw(RuntimeError("stop reset failed")),
    )

    job = llm_runner.enqueue(
        "chat",
        "qwen",
        {"operation": "freeform_chat", "messages": [{"role": "user", "content": "hello"}]},
    )

    with pytest.raises(RuntimeError, match="stop reset failed"):
        llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "queued"
    assert execution_queue.resource_owner() == ""


def test_advance_queue_claims_only_the_fifo_head_it_evaluated(llm_root, monkeypatch):
    queue = execution_queue.ephemeral_lane("llm")
    first = llm_runner.enqueue(
        "chat",
        "remote",
        {"operation": "freeform_chat", "messages": [{"role": "user", "content": "one"}]},
    )
    second = llm_runner.enqueue(
        "chat",
        "local",
        {"operation": "freeform_chat", "messages": [{"role": "user", "content": "two"}]},
    )
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda model_id: model_id == "local")

    real_claim = llm_runner.execution_claim_next

    def claim_after_head_changes(lane_name, runnable_backlog_ids=None, expected_job_id=""):
        queue.reorder_job(second["jobId"], position=0)
        return real_claim(
            lane_name,
            runnable_backlog_ids=runnable_backlog_ids,
            expected_job_id=expected_job_id,
        )

    executed = []
    monkeypatch.setattr(llm_runner, "execution_claim_next", claim_after_head_changes)
    monkeypatch.setattr(llm_runner, "_execute_claimed", lambda job_id, gpu_reserved: executed.append((job_id, gpu_reserved)))

    assert llm_runner._advance_queue() is None
    assert executed == []
    snapshot = llm_runner.snapshot()
    assert snapshot["activeJobId"] == ""
    assert [job["jobId"] for job in snapshot["jobs"]] == [second["jobId"], first["jobId"]]


def test_llm_test_job_returns_structured_analysis_without_side_effects(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": '{"wildcard":"subject {standing|sitting}","stableTerms":["subject"],"variationGroups":[{"label":"pose","options":["standing","sitting"]}]}',
            "data": {
                "wildcard": "subject {standing|sitting}",
                "stableTerms": ["subject"],
                "variationGroups": [{"label": "pose", "options": ["standing", "sitting"]}],
            },
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "test",
        "qwen",
        {"operation": "analyze_caption_wildcard", "prompt": "Analyze.", "output": "json"},
        label="Test wildcard",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["analysis"]["wildcard"] == "subject {standing|sitting}"


def test_llm_test_client_rejects_unowned_operations(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": '{"wildcard":"subject {a|b}","stableTerms":[],"variationGroups":[]}',
            "data": {"wildcard": "subject {a|b}", "stableTerms": [], "variationGroups": []},
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "test",
        "qwen",
        {"operation": "write_prompt", "prompt": "Analyze.", "output": "json"},
        label="Test wildcard",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "failed"
    assert "Unsupported Test Generations LLM operation" in finished["error"]


def test_llm_snapshot_uses_ephemeral_queue_signature(llm_root):
    snapshot = llm_runner.snapshot(include_terminal=False)

    assert snapshot["jobs"] == []
    assert snapshot["queueDepth"] == 0


def test_llm_queue_payload_never_reaches_execution_state_file(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)

    job = llm_runner.enqueue(
        "chat",
        "qwen",
        {"operation": "freeform_chat", "messages": [{"role": "user", "content": "secret"}]},
        label="Director Chat",
    )

    state_path = app_config.execution_queue_state_path()
    assert not state_path.exists()
    assert llm_runner.job_status(job["jobId"])["status"] == "queued"



@pytest.mark.parametrize("operation", [
    "studio_brief_draft", "studio_project_draft", "studio_scene_draft", "studio_scene_sequence_draft",
    "studio_scene_field_draft", "studio_scene_batch_draft", "studio_scene_split_draft", "studio_playbook_draft",
    "studio_chat", "freeform_chat",
])
def test_studio_chat_response_schema_reaches_model_without_changing_freeform(llm_root, monkeypatch, operation):
    calls = []
    schema = {"type": "object", "properties": {"concept": {"type": "string"}}}
    contract = {"operation": operation, "messages": [{"role": "user", "content": "Draft."}]}
    if operation != "freeform_chat":
        contract["response_schema"] = schema

    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)

    def fake_chat(model_id, messages, **kwargs):
        calls.append(kwargs)
        return {"text": '{"concept":"A short film."}', "model": model_id}

    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat", fake_chat)
    job = llm_runner.enqueue("chat", "qwen", contract)
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["text"] == '{"concept":"A short film."}'
    assert len(calls) == 1
    if operation == "freeform_chat":
        assert "response_schema" not in calls[0]
    else:
        assert calls[0]["response_schema"] == schema
    if operation == "studio_chat":
        assert calls[0]["sampling_profile"] == "studio_chat"
        profile = storyboard_llm_runtime._sampling_profile(calls[0]["sampling_profile"])
        assert profile["temperature"] == 0.35
        assert profile["top_p"] == 0.9
    else:
        assert "sampling_profile" not in calls[0]


def test_llm_chat_job_runs_through_shared_lane_without_persisting_conversation(llm_root, monkeypatch):
    calls = []
    captured = {}
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        llm_runner,
        "_reserve_gpu",
        lambda: calls.append("reserve") or execution_queue.reserve_resource("llm"),
    )
    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: calls.append("release") or execution_queue.release_resource("llm"),
    )
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_freeform_chat",
        lambda model_id, messages, gpu_reserved=False: captured.update({
            "model": model_id,
            "messages": messages,
            "gpu_reserved": gpu_reserved,
        }) or {
            "text": "Hello there.",
            "model": model_id,
            "usage": {"total_tokens": 7},
            "timings": {"predicted_ms": 5},
        },
    )

    messages = [{"role": "user", "content": "Hello"}]
    job = llm_runner.enqueue(
        "chat",
        "qwen",
        {"operation": "freeform_chat", "messages": messages},
        label="Director Chat",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["client"] == "chat"
    assert finished["operation"] == "freeform_chat"
    assert finished["result"]["text"] == "Hello there."
    assert captured == {"model": "qwen", "messages": messages, "gpu_reserved": True}
    assert calls == ["reserve", "release"]
    assert execution_queue.resource_owner() == ""


def test_llm_generate_job_runs_through_shared_lane(llm_root, monkeypatch):
    calls = []
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        llm_runner,
        "_reserve_gpu",
        lambda: calls.append("reserve") or execution_queue.reserve_resource("llm"),
    )
    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: calls.append("release") or execution_queue.release_resource("llm"),
    )
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: {
            "text": "Expanded prompt",
            "model": model_id,
            "usage": {"total_tokens": 12},
            "timings": {"prompt_ms": 3},
            "gpu_reserved": gpu_reserved,
        },
    )

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
        label="Prompt Assistant",
    )

    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["result"] == "Expanded prompt"
    assert finished["result"]["model"] == "qwen"
    assert calls == ["reserve", "release"]
    assert execution_queue.resource_owner() == ""



def test_local_llm_failure_terminalizes_without_uncertainty_pause(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        llm_runner,
        "_execute_claimed",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("model exploded")),
    )

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
    )

    llm_runner._advance_queue()

    failed = llm_runner.job_status(job["jobId"])
    assert failed["status"] == "failed"
    assert "model exploded" in failed["error"]
    assert llm_runner.snapshot()["paused"] is False
    assert execution_queue.resource_owner() == ""


def test_local_llm_waits_without_claiming_when_shared_gpu_prep_is_busy(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    prep_results = iter([False, True])
    monkeypatch.setattr(gpu_prep, "prepare_gpu_for", lambda _owner: next(prep_results))
    calls = []
    monkeypatch.setattr(
        llm_runner,
        "_execute_claimed",
        lambda job_id, gpu_reserved=False: (
            calls.append((job_id, gpu_reserved)),
            llm_runner.execution_finish_job_transient(job_id, status="completed"),
        )[1],
    )

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Prompt.", "output": "text"},
    )

    assert llm_runner._advance_queue() is None
    assert llm_runner.job_status(job["jobId"])["status"] == "queued"
    assert execution_queue.resource_owner() == ""
    assert calls == []

    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert execution_queue.resource_owner() == ""
    assert calls == [(job["jobId"], True)]


def test_local_llm_uses_shared_gpu_prep_before_execution(llm_root, monkeypatch):
    calls = []
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        gpu_prep,
        "prepare_gpu_for",
        lambda owner: calls.append(("prep", owner)) or True,
    )
    monkeypatch.setattr(
        llm_runner,
        "_execute_claimed",
        lambda job_id, gpu_reserved=False: (
            calls.append(("execute", gpu_reserved)),
            llm_runner.execution_finish_job_transient(job_id, status="completed"),
        ),
    )

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Prompt.", "output": "text"},
    )
    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert calls == [("prep", "llm"), ("execute", True)]


def test_local_llm_completion_releases_gpu_when_queue_is_empty(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: {
            "text": "Done",
            "model": model_id,
        },
    )

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
    )
    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert execution_queue.resource_owner() == ""
    assert llm_runner._monitor_has_work() is False


def test_llm_gpu_cleanup_does_not_depend_on_consumable_terminal_receipt(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: {
            "text": "Done",
            "model": model_id,
        },
    )
    real_finish = llm_runner.execution_finish_job_transient
    consumed = []

    def finish_and_consume(job_id, **kwargs):
        receipt = real_finish(job_id, **kwargs)
        consumed.append(
            llm_runner.execution_transient_receipt(receipt["id"], consume=True)
        )
        return receipt

    monkeypatch.setattr(llm_runner, "execution_finish_job_transient", finish_and_consume)

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
    )
    result = llm_runner._advance_queue()

    assert result["status"] == "completed"
    assert consumed[0]["id"] == job["jobId"]
    with pytest.raises(FileNotFoundError):
        llm_runner.execution_transient_receipt(job["jobId"])
    assert execution_queue.resource_owner() == ""
    assert llm_runner._monitor_has_work() is False


def test_local_llm_queue_reuses_gpu_ownership_until_queued_work_is_drained(llm_root, monkeypatch):
    calls = []
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        llm_runner,
        "_reserve_gpu",
        lambda: calls.append("reserve") or execution_queue.reserve_resource("llm"),
    )
    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: calls.append("release") or execution_queue.release_resource("llm"),
    )
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: {
            "text": "Done",
            "model": model_id,
        },
    )

    first = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "First.", "output": "text"},
    )
    second = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Second.", "output": "text"},
    )

    llm_runner._advance_queue()

    assert llm_runner.job_status(first["jobId"])["status"] == "completed"
    assert llm_runner.job_status(second["jobId"])["status"] == "queued"
    assert calls == ["reserve"]
    assert execution_queue.resource_owner() == "llm"

    llm_runner._advance_queue()

    assert llm_runner.job_status(second["jobId"])["status"] == "completed"
    assert calls == ["reserve", "release"]
    assert execution_queue.resource_owner() == ""


def test_enqueue_returns_completed_receipt_when_runtime_finishes_before_response(llm_root, monkeypatch):
    def finish_immediately():
        job = llm_runner.execution_claim_next(llm_runner.EXECUTION_LANE)
        llm_runner.execution_finish_job_transient(
            job["id"], status="completed", result={"result": "Fast useful answer"}
        )

    monkeypatch.setattr(llm_runner, "_ensure_monitor_started", finish_immediately)
    job = llm_runner.enqueue(
        "chat", "remote", {
            "operation": "freeform_chat", "messages": [{"role": "user", "content": "Hello"}]
        }
    )

    assert job["status"] == "completed"
    assert job["result"]["result"] == "Fast useful answer"
    assert job["request"]["messages"] == [{"role": "user", "content": "Hello"}]
    delivered = llm_runner.job_status(job["jobId"], consume=True)
    assert delivered["result"] == job["result"]
    with pytest.raises(FileNotFoundError):
        llm_runner.job_status(job["jobId"])


def test_llm_terminal_receipt_is_removed_when_consumed_but_recent_remains(llm_root):
    job = llm_runner.execution_enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"operation": "write_prompt"}, "clientContext": {}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    llm_runner.execution_claim_next(llm_runner.EXECUTION_LANE, expected_job_id=job["id"])
    llm_runner.execution_finish_job_transient(job["id"], status="completed", result={"result": "done"})

    delivered = llm_runner.job_status(job["id"], consume=True)

    assert delivered["status"] == "completed"
    assert delivered["result"]["result"] == "done"
    with pytest.raises(FileNotFoundError):
        llm_runner.job_status(job["id"])
    recent = llm_runner.recent_snapshot(limit=5)
    assert len(recent) == 1
    assert recent[0]["id"] == job["id"]
    assert recent[0]["status"] == "completed"


def test_llm_local_job_waits_while_shared_gpu_is_owned(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    execution_queue._resource_owner = "training"

    job = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
    )

    assert llm_runner._advance_queue() is None
    assert llm_runner.job_status(job["jobId"])["status"] == "queued"
    assert execution_queue.resource_owner() == "training"


def test_llm_wait_state_uses_queued_model_runtime(llm_root, monkeypatch):
    execution_queue._resource_owner = "training"
    seen = []
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "uses_local_gpu",
        lambda model_ref=None: seen.append(model_ref) or str(model_ref or "").startswith("local::"),
    )

    remote_state = llm_runner._queue_wait_state({
        "activeJobId": "",
        "paused": False,
        "jobs": [{"status": "queued", "modelId": "macbook::qwen3:8b"}],
    })
    assert remote_state["waitOwner"] == ""
    assert seen[-1] == "macbook::qwen3:8b"

    local_state = llm_runner._queue_wait_state({
        "activeJobId": "",
        "paused": False,
        "jobs": [{"status": "queued", "modelId": "local::qwen3:8b"}],
    })
    assert local_state["waitOwner"] == "training"
    assert seen[-1] == "local::qwen3:8b"


def test_llm_remote_job_does_not_claim_shared_gpu(llm_root, monkeypatch):
    monkeypatch.setattr(
        llm_runner,
        "_reserve_gpu",
        lambda: pytest.fail("Remote LLM work must not reserve the local GPU."),
    )
    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: pytest.fail("Remote LLM work must not release the local GPU."),
    )
    captured = {}
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: captured.update({
            "model": model_id,
            "gpu_reserved": gpu_reserved,
        }) or {"text": "Remote result", "model": model_id},
    )

    job = llm_runner.enqueue(
        "generate",
        "macbook::remote-model",
        {"operation": "refine_prompt", "prompt": "Refine.", "output": "text"},
    )
    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert captured == {"model": "macbook::remote-model", "gpu_reserved": False}


def test_remote_llm_job_releases_retained_local_gpu_hold_before_running(llm_root, monkeypatch):
    execution_queue._resource_owner = "llm"
    calls = []

    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: calls.append("release") or execution_queue.release_resource("llm"),
    )
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda model_id, contract, gpu_reserved=False: {
            "text": "Remote result",
            "model": model_id,
        },
    )

    job = llm_runner.enqueue(
        "generate",
        "macbook::qwen",
        {"operation": "write_prompt", "prompt": "Prompt.", "output": "text"},
    )
    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert calls == ["release"]
    assert execution_queue.resource_owner() == ""


def test_storyboard_llm_job_rejects_inconsistent_frozen_identity(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    job = execution_queue.enqueue(
        llm_runner.EXECUTION_LANE,
        {
            "contract": {"operation": "expand_concept", "prompt": "Expand.", "output": "text"},
            "clientContext": {
                "storyId": "story-b",
                "sceneId": "",
                "operation": "expand_concept",
            },
        },
        metadata={
            "client": "storyboard",
            "modelId": "qwen",
            "operation": "expand_concept",
            "storyId": "story-a",
            "sceneId": "",
        },
    )

    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["id"])
    assert finished["status"] == "failed"
    assert "Story identity is inconsistent" in finished["error"]


def test_storyboard_llm_applies_expansion_when_style_changes_during_inference(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Original concept.",
        "style": "Original style.",
    })
    from tool.server.storyboard_llm_contract import build_request

    contract = build_request(story, "", "expand_concept")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)

    def run_and_change_story(*_args, **_kwargs):
        storyboard_store.update_story(story["id"], {"style": "Changed while Director was running."})
        return {
            "text": "Expanded concept from completed Director result.",
            "model": "qwen",
            "usage": None,
            "timings": None,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", run_and_change_story)
    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        contract,
        context={
            "storyId": story["id"],
            "sceneId": "",
            "operation": "expand_concept",
            "sourceInstruction": "",
        },
    )

    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])
    assert finished["status"] == "completed"
    assert stored["concept"] == "Expanded concept from completed Director result."
    assert stored["style"] == "Changed while Director was running."


def test_storyboard_develop_applies_completed_result_when_style_changes(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Original concept.",
        "style": "Original style.",
        "targetSceneCount": 1,
    })
    story, original_scene = storyboard_store.add_scene(story["id"], {
        "title": "Original Scene",
        "summary": "Keep this if the Director result becomes stale.",
    })
    from tool.server.storyboard_llm_contract import build_request

    contract = build_request(story, "", "develop_story")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)

    def run_and_change_story(*_args, **_kwargs):
        storyboard_store.update_story(story["id"], {"style": "Changed while Director was running."})
        return {
            "text": '{"scenes":[{"title":"New Scene","summary":"New Scene summary","prompt":"Film the Scene.","suggestedDurationSeconds":10}]}',
            "data": {"sharedContext": [], "scenes": [{"title": "New Scene", "summary": "New Scene summary", "prompt": "Film the Scene.", "suggestedDurationSeconds": 10}]},
            "model": "qwen",
            "usage": None,
            "timings": None,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", run_and_change_story)
    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        contract,
        context={
            "storyId": story["id"],
            "sceneId": "",
            "operation": "develop_story",
            "replaceExisting": True,
            "sourceInstruction": "",
        },
    )

    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])
    assert finished["status"] == "completed"
    assert len(stored["sceneOrder"]) == 1
    assert stored["sceneOrder"][0] != original_scene["id"]
    assert stored["scenes"][stored["sceneOrder"][0]]["title"] == "New Scene"



def test_storyboard_scene_refine_applies_requested_duration_after_concurrent_edit(llm_root, monkeypatch):
    story = storyboard_store.create_story({"title": "Story", "style": "Grounded."})
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Scene",
        "summary": "A person crosses the room.",
        "prompt": "Original prompt.",
        "durationSeconds": 10,
    })
    from tool.server.storyboard_llm_contract import build_request

    contract = build_request(story, scene["id"], "refine_prompt", instruction="Make the movement slower.")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)

    def run_and_change_duration(*_args, **_kwargs):
        storyboard_store.update_scene(story["id"], scene["id"], {"durationSeconds": 14})
        return {
            "text": '{"changed":true,"prompt":"Refined prompt.","durationSeconds":12}',
            "data": {"changed": True, "prompt": "Refined prompt.", "durationSeconds": 12},
            "model": "qwen",
            "usage": None,
            "timings": None,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", run_and_change_duration)
    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        contract,
        context={
            "storyId": story["id"],
            "sceneId": scene["id"],
            "operation": "refine_prompt",
            "sourceInstruction": "Make the movement slower.",
        },
    )

    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored_scene = storyboard_store.load_story(story["id"])["scenes"][scene["id"]]
    assert finished["status"] == "completed"
    assert stored_scene["durationSeconds"] == 12
    assert stored_scene["prompt"] == "Refined prompt."


def test_storyboard_scene_refine_no_change_does_not_mutate_scene(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "A person crosses a quiet room.",
        "style": "Grounded naturalism.",
    })
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Crossing",
        "summary": "A person crosses the room.",
        "entryState": "At the doorway.",
        "exitState": "At the window.",
        "prompt": "Original prompt stays exactly as written.",
        "durationSeconds": 10,
    })
    from tool.server.storyboard_llm_contract import build_request

    contract = build_request(
        story,
        scene["id"],
        "refine_prompt",
        instruction="Remove a barista if one appears in this Scene.",
    )
    before = storyboard_store.load_story(story["id"])["scenes"][scene["id"]]
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": '{"changed":false,"prompt":"Original prompt stays exactly as written."}',
            "data": {"changed": False, "prompt": "Original prompt stays exactly as written."},
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        contract,
        context={
            "storyId": story["id"],
            "sceneId": scene["id"],
            "operation": "refine_prompt",
            "sourceInstruction": "Remove a barista if one appears in this Scene.",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    after = storyboard_store.load_story(story["id"])["scenes"][scene["id"]]
    assert finished["status"] == "completed"
    assert after == before

def test_storyboard_llm_job_applies_expanded_concept_before_completion(llm_root, monkeypatch):
    story = storyboard_store.create_story({"title": "Story", "concept": "Short concept."})
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": "Expanded concept.",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "expand_concept", "prompt": "Expand.", "output": "text"},
        context={
            "storyId": story["id"],
            "operation": "expand_concept",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["storyId"] == story["id"]
    assert finished["result"]["result"] == "Expanded concept."
    assert storyboard_store.load_story(story["id"])["concept"] == "Expanded concept."


def test_storyboard_define_invariants_appends_only_missing_character_and_location_items(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Elena grieves and later bonds with a dog.",
        "invariants": [
            {"kind": "character", "title": "Elena", "text": "Manual Elena definition stays authoritative."},
        ],
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": '{"invariants":[]}',
            "data": {
                "invariants": [
                    {"kind": "character", "title": "Elena", "text": "Duplicate model definition."},
                    {"kind": "location", "title": "Cemetery", "text": "Old hillside cemetery with weathered stone markers."},
                    {"kind": "world", "title": "Mood", "text": "This unsupported generated item is ignored."},
                    {"kind": "character", "title": "", "text": "Missing subject is ignored."},
                ]
            },
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "define_invariants", "prompt": "Define.", "output": "json"},
        context={
            "storyId": story["id"],
            "operation": "define_invariants",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["addedCount"] == 1
    stored = storyboard_store.load_story(story["id"])
    assert stored["invariants"] == [
        {"kind": "character", "title": "Elena", "text": "Manual Elena definition stays authoritative."},
        {"kind": "location", "title": "Cemetery", "text": "Old hillside cemetery with weathered stone markers."},
    ]



def test_storyboard_scene_prompt_job_writes_only_its_target_on_backend(llm_root, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, first = storyboard_store.add_scene(story["id"], {
        "title": "First",
        "prompt": "Old first prompt.",
    })
    story, second = storyboard_store.add_scene(story["id"], {
        "title": "Second",
        "prompt": "Second prompt stays untouched.",
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": '{"prompt":"New first prompt."}',
            "data": {"prompt": "New first prompt."},
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "write_prompt", "prompt": "Write.", "output": "json"},
        context={
            "storyId": story["id"],
            "sceneId": first["id"],
            "operation": "write_prompt",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])
    assert finished["status"] == "completed"
    assert stored["scenes"][first["id"]]["prompt"] == "New first prompt."
    assert stored["scenes"][first["id"]]["previousPrompt"] == "Old first prompt."
    assert stored["scenes"][second["id"]]["prompt"] == "Second prompt stays untouched."

def test_storyboard_director_work_is_not_refused_at_enqueue(llm_root):
    story_a = storyboard_store.create_story({"title": "A"})
    story_a, scene_a1 = storyboard_store.add_scene(story_a["id"], {"prompt": "A1"})
    story_a, scene_a2 = storyboard_store.add_scene(story_a["id"], {"prompt": "A2"})
    story_b = storyboard_store.create_story({"title": "B", "concept": "B"})

    first = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "write_prompt", "prompt": "Write.", "output": "text"},
        context={"storyId": story_a["id"], "sceneId": scene_a1["id"], "operation": "write_prompt"},
    )
    second = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "write_prompt", "prompt": "Write.", "output": "text"},
        context={"storyId": story_a["id"], "sceneId": scene_a2["id"], "operation": "write_prompt"},
    )
    refine_same_scene = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "refine_prompt", "prompt": "Refine.", "output": "text"},
        context={"storyId": story_a["id"], "sceneId": scene_a1["id"], "operation": "refine_prompt"},
    )
    develop_same_story = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "develop_story", "prompt": "Develop.", "output": "json"},
        context={"storyId": story_a["id"], "operation": "develop_story"},
    )
    other_story = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "expand_concept", "prompt": "Expand.", "output": "text"},
        context={"storyId": story_b["id"], "operation": "expand_concept"},
    )

    assert first["status"] == "queued"
    assert second["status"] == "queued"
    assert refine_same_scene["status"] == "queued"
    assert develop_same_story["status"] == "queued"
    assert other_story["status"] == "queued"
    assert llm_runner.storyboard_target_busy(story_a["id"], "scene-prompt", scene_a1["id"]) is True
    assert llm_runner.storyboard_target_busy(story_a["id"], "concept") is False





def test_storyboard_insert_scene_applies_one_director_scene_at_anchor(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "A set of related visual variations.",
    })
    story, first = storyboard_store.add_scene(story["id"], {
        "title": "First",
        "summary": "First variation.",
        "prompt": "First prompt.",
    })
    story, second = storyboard_store.add_scene(story["id"], {
        "title": "Second",
        "summary": "Second variation.",
        "prompt": "Second prompt.",
    })

    from tool.server.storyboard_llm_contract import build_request
    contract = build_request(story, first["id"], "insert_scene")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "scene": {
                    "title": "Inserted",
                    "summary": "Distinct middle variation.",
                    "prompt": "Three brisk visual beats form a distinct middle variation.",
                    "suggestedDurationSeconds": 10,
                }
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        contract,
        context={
            "storyId": story["id"],
            "sceneId": first["id"],
            "operation": "insert_scene",
            "sourceInstruction": "",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    saved = storyboard_store.load_story(story["id"])
    assert finished["status"] == "completed"
    assert len(saved["sceneOrder"]) == 3
    inserted_id = saved["sceneOrder"][1]
    assert saved["sceneOrder"] == [first["id"], inserted_id, second["id"]]
    assert saved["scenes"][inserted_id]["title"] == "Inserted"
    assert saved["scenes"][inserted_id]["prompt"] == "Three brisk visual beats form a distinct middle variation."


def test_storyboard_ingest_failure_is_distinguished_from_model_failure(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "A woman crosses a lobby.",
        "targetSceneCount": 1,
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "scenes": [{
                    "title": "Lobby",
                    "summary": "She crosses the lobby.",
                    "prompt": "She crosses the lobby in several quick cuts.",
                    "suggestedDurationSeconds": 20,
                }],
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "develop_story", "prompt": "Develop.", "output": "json"},
        context={"storyId": story["id"], "operation": "develop_story"},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "failed"
    assert finished["error"].startswith("WebCap ingest failed after a successful model response:")
    assert "duration must be between 6 and 15 seconds" in finished["error"]
    assert finished["result"]["rawText"] == "{}"
    assert finished["result"]["structureWarning"] == "Model output was retained but could not be applied."



def test_storyboard_develop_accepts_minimal_scene_without_continuity_metadata(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Elena enters a lobby.",
        "targetSceneCount": 1,
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "scenes": [{
                    "title": "Lobby",
                    "summary": "Elena crosses the lobby.",
                    "prompt": "Elena crosses the lobby in a dense three-shot sequence.",
                    "suggestedDurationSeconds": 10,
                }],
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "develop_story", "prompt": "Develop.", "output": "json"},
        context={"storyId": story["id"], "operation": "develop_story"},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    saved = storyboard_store.load_story(story["id"])
    scene = saved["scenes"][saved["sceneOrder"][0]]
    assert finished["status"] == "completed"
    assert scene["prompt"] == "Elena crosses the lobby in a dense three-shot sequence."
    assert scene["entryState"] == ""
    assert scene["exitState"] == ""

def test_storyboard_develop_result_refuses_to_replace_scene_with_active_take(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "A woman crosses a lobby.",
        "targetSceneCount": 1,
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "sharedContext": {
                    "subjects": [],
                    "wardrobes": [],
                    "locations": [],
                    "persistentFacts": [],
                },
                "scenes": [{
                    "title": "Lobby",
                    "summary": "She crosses the lobby.",
                    "entryState": "At the door.",
                    "exitState": "At the desk.",
                    "prompt": {
                        "integrated_multimodal_description": "She crosses the lobby.",
                        "overall_soundscape": "Footsteps.",
                        "non_diegetic_music": "N/A",
                    },
                    "sharedContextRefs": [],
                    "suggestedDurationSeconds": 6,
                    "continuity": {"continuesPreviousScene": False, "carryForward": []},
                }],
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )
    from tool.server import storyboard_generation
    monkeypatch.setattr(
        storyboard_generation,
        "generation_queue",
        lambda story_id="": {"jobs": [{"jobId": "take-job"}]},
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "develop_story", "prompt": "Develop.", "output": "json"},
        context={"storyId": story["id"], "operation": "develop_story"},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "failed"
    assert "pending Take generation" in finished["error"]
    assert storyboard_store.load_story(story["id"])["sceneOrder"] == []



def test_storyboard_develop_stores_director_prompt_without_rendering(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Elena crosses a silent lobby.",
        "targetSceneCount": 1,
        "invariants": [
            {"kind": "character", "title": "Elena", "text": "Stable Elena description."},
        ],
    })
    authored = "Wide entrance, hard cut to profile tracking, then a low angle as Elena reaches the desk."
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "scenes": [{
                    "title": "Lobby",
                    "summary": "She crosses the lobby.",
                    "prompt": authored,
                    "suggestedDurationSeconds": 10,
                }]
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "develop_story", "prompt": "Develop.", "output": "json"},
        context={"storyId": story["id"], "operation": "develop_story"},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])
    scene = stored["scenes"][stored["sceneOrder"][0]]

    assert finished["status"] == "completed"
    assert scene["prompt"] == authored
    assert scene["invariantRefs"] == []

def test_llm_restart_discards_all_outstanding_execution_state(llm_root):
    active = execution_queue.enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"prompt": "Active"}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    queued = execution_queue.enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"prompt": "Queued"}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    execution_queue.claim_next(llm_runner.EXECUTION_LANE)
    execution_queue.mark_running(active["id"])

    llm_runner._startup_reconciled = False
    llm_runner.reconcile_startup()

    assert execution_queue.lane_snapshot(llm_runner.EXECUTION_LANE)["jobs"] == []
    assert execution_queue.recent_snapshot(llm_runner.EXECUTION_LANE) == []
    with pytest.raises(FileNotFoundError):
        llm_runner.job_status(active["id"])
    with pytest.raises(FileNotFoundError):
        llm_runner.job_status(queued["id"])



def test_storyboard_scene_repair_stores_returned_prompt_without_rendering(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "Elena attends a funeral.",
        "invariants": [{"kind": "character", "title": "Elena", "text": "Stable Elena description."}],
    })
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Funeral",
        "summary": "Elena stands by the grave.",
        "prompt": "OLD PROMPT",
        "durationSeconds": 10,
    })
    base = {
        "storyContext": {
            "title": story["title"],
            "concept": story["concept"],
            "style": story["style"],
            "invariants": story["invariants"],
        },
        "sceneOrder": [scene["id"]],
        "scenes": {
            scene["id"]: {
                "title": scene["title"],
                "summary": scene["summary"],
                "entryState": scene["entryState"],
                "exitState": scene["exitState"],
                "prompt": scene["prompt"],
                "durationSeconds": scene["durationSeconds"],
                "referenceRoles": [],
                "invariantRefs": [],
            }
        },
    }
    authored = "Wide observational shot, cut to hands at the flowers, then pull back as mourners leave."
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {"changes": [{"sceneNumber": 1, "fields": {"prompt": authored}}]},
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "repair_scenes", "prompt": "Heal.", "output": "json"},
        context={"storyId": story["id"], "operation": "repair_scenes", "repairBase": base},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    repaired = storyboard_store.load_story(story["id"])["scenes"][scene["id"]]

    assert finished["status"] == "completed"
    assert repaired["prompt"] == authored
    assert repaired["previousPrompt"] == "OLD PROMPT"

def test_storyboard_scene_repair_does_not_refuse_other_director_enqueue(llm_root):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {"prompt": "Prompt."})

    repair = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "repair_scenes", "prompt": "Heal.", "output": "json"},
        context={
            "storyId": story["id"],
            "operation": "repair_scenes",
            "repairBase": {
                "storyContext": {"concept": "", "style": "", "invariants": []},
                "sceneOrder": [scene["id"]],
                "scenes": {scene["id"]: {
                    "title": scene["title"],
                    "summary": "",
                    "entryState": "",
                    "exitState": "",
                    "prompt": "Prompt.",
                    "durationSeconds": scene["durationSeconds"],
                    "referenceRoles": [],
                    "invariantRefs": [],
                }},
            },
        },
    )
    write_prompt = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "write_prompt", "prompt": "Write.", "output": "text"},
        context={"storyId": story["id"], "sceneId": scene["id"], "operation": "write_prompt"},
    )

    assert repair["status"] == "queued"
    assert write_prompt["status"] == "queued"
    assert llm_runner.storyboard_target_busy(story["id"], "repair") is True



def test_storyboard_scene_repair_fails_loudly_on_malformed_prompt_patch(llm_root, monkeypatch):
    story = storyboard_store.create_story({"title": "Story"})
    story, scene = storyboard_store.add_scene(story["id"], {"summary": "Original.", "prompt": "Original prompt."})
    base = {
        "storyContext": {
            "title": story["title"],
            "concept": story["concept"],
            "style": story["style"],
            "invariants": story["invariants"],
        },
        "sceneOrder": [scene["id"]],
        "scenes": {
            scene["id"]: {
                "title": scene["title"],
                "summary": scene["summary"],
                "entryState": scene["entryState"],
                "exitState": scene["exitState"],
                "prompt": scene["prompt"],
                "durationSeconds": scene["durationSeconds"],
                "referenceRoles": [],
                "invariantRefs": [],
            }
        },
    }
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {"changes": [{"sceneNumber": 1, "fields": {"prompt": {"bad": True}}}]},
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "repair_scenes", "prompt": "Heal.", "output": "json"},
        context={"storyId": story["id"], "operation": "repair_scenes", "repairBase": base},
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])
    assert finished["status"] == "failed"
    assert "must be text" in finished["error"]
    assert stored["scenes"][scene["id"]]["prompt"] == "Original prompt."

def test_llm_snapshot_explains_inference_gpu_blocker(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    execution_queue.reserve_resource("inference")
    try:
        job = llm_runner.enqueue(
            "generate",
            "qwen",
            {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
            label="Prompt Assistant",
        )
        snapshot = llm_runner.snapshot()
    finally:
        execution_queue.release_resource("inference")

    assert job["status"] == "queued"
    assert snapshot["queueDepth"] == 1
    assert snapshot["waitOwner"] == "inference"
    assert snapshot["waitReason"] == "Inference currently holds the shared GPU."


def test_llm_snapshot_explains_training_queue_priority(llm_root, monkeypatch):
    from tool.server import training_runner

    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        training_runner,
        "gpu_reservation_block_reason",
        lambda _owner: "2 Training job(s) are queued and the Training queue is not paused.",
    )
    llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
        label="Prompt Assistant",
    )

    snapshot = llm_runner.snapshot()

    assert snapshot["queueDepth"] == 1
    assert snapshot["waitOwner"] == "training"
    assert snapshot["waitReason"].startswith("2 Training job(s) are queued")


def test_llm_snapshot_surfaces_gpu_blocker_inspection_failure(llm_root, monkeypatch):
    from tool.server import training_runner

    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: True)
    monkeypatch.setattr(
        training_runner,
        "gpu_reservation_block_reason",
        lambda _owner: (_ for _ in ()).throw(RuntimeError("training blocker inspection failed")),
    )
    llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Expand.", "output": "text"},
        label="Prompt Assistant",
    )

    with pytest.raises(RuntimeError, match="training blocker inspection failed"):
        llm_runner.snapshot()


def test_llm_queue_rejects_pause_resume_and_reorder_actions(llm_root):
    for operation in ("pause_queue", "resume_queue", "reorder"):
        with pytest.raises(ValueError, match="Unsupported LLM queue action"):
            llm_runner.action(operation)


def test_llm_reset_cancels_all_queued_jobs_without_touching_runtime(llm_root, monkeypatch):
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "stop_active_request",
        lambda _model="": pytest.fail("Idle queued LLM reset must not touch the runtime."),
    )
    first = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "One.", "output": "text"},
    )
    second = llm_runner.enqueue(
        "generate",
        "qwen",
        {"operation": "write_prompt", "prompt": "Two.", "output": "text"},
    )

    result = llm_runner.reset()

    assert result["jobs"] == []
    assert llm_runner.job_status(first["jobId"])["status"] == "cancelled"
    assert llm_runner.job_status(second["jobId"])["status"] == "cancelled"


def test_llm_reset_marks_active_stopping_and_clears_successors(llm_root, monkeypatch):
    active = llm_runner.execution_enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"operation": "write_prompt", "prompt": "Active."}, "clientContext": {}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    queued = llm_runner.execution_enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"operation": "write_prompt", "prompt": "Queued."}, "clientContext": {}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    llm_runner.execution_claim_next(llm_runner.EXECUTION_LANE)
    llm_runner.execution_mark_running(active["id"])
    calls = []
    monkeypatch.setattr(storyboard_llm_runtime, "stop_active_request", lambda model="": calls.append(model) or True)

    result = llm_runner.reset()

    assert result["activeJobId"] == active["id"]
    assert [job["jobId"] for job in result["jobs"]] == [active["id"]]
    assert result["jobs"][0]["status"] == "stopping"
    assert llm_runner.job_status(queued["id"])["status"] == "cancelled"
    assert calls == ["qwen"]


def test_llm_reset_idle_releases_owned_gpu(llm_root, monkeypatch):
    execution_queue._resource_owner = "llm"
    calls = []
    monkeypatch.setattr(
        llm_runner,
        "_release_gpu",
        lambda: calls.append("release") or execution_queue.release_resource("llm"),
    )

    result = llm_runner.reset()

    assert result["jobs"] == []
    assert calls == ["release"]
    assert execution_queue.resource_owner() == ""


def test_llm_stopping_after_model_return_skips_client_ingest(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    job = llm_runner.execution_enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"operation": "write_prompt", "prompt": "Expand."}, "clientContext": {}},
        metadata={"client": "generate", "modelId": "qwen"},
    )
    llm_runner.execution_claim_next(llm_runner.EXECUTION_LANE, expected_job_id=job["id"])

    def stopped_result(*_args, **_kwargs):
        llm_runner.execution_reset_unfinished()
        return {"text": "Do not ingest", "model": "qwen"}

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", stopped_result)
    monkeypatch.setattr(
        llm_runner,
        "_client_result",
        lambda *_args, **_kwargs: pytest.fail("Stopped LLM output must not be ingested."),
    )

    llm_runner._execute_claimed(job["id"], gpu_reserved=False)

    assert llm_runner.job_status(job["id"])["status"] == "stopped"


def test_llm_snapshot_retries_startup_reconciliation_when_needed(llm_root):
    execution_queue.enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"messages": []}},
        metadata={"client": "storyboard", "operation": "expand_concept"},
    )
    llm_runner._startup_reconciled = False

    snapshot = llm_runner.snapshot(include_terminal=False)

    assert llm_runner._startup_reconciled is True
    assert snapshot["jobs"] == []



@pytest.mark.parametrize("assessment_evidence", [False, True])
def test_chat_runtime_overrides_are_validated_and_forwarded(llm_root, monkeypatch, assessment_evidence):
    captured = {}
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_freeform_chat",
        lambda model_id, messages, gpu_reserved=False, max_tokens=None, context_size=None, assessment_evidence=False: captured.update({
            "model": model_id,
            "maxTokens": max_tokens,
            "contextSize": context_size,
            "assessmentEvidence": assessment_evidence,
        }) or {
            "text": "CONTEXT_OK",
            "requestSeconds": 2.5,
            "model": model_id,
            "finishReason": "stop",
            "contextSize": context_size,
        },
    )

    job = llm_runner.enqueue(
        "chat",
        "local::director.gguf",
        {"operation": "freeform_chat", "messages": [{"role": "user", "content": "probe"}]},
        context={"runtimeOverrides": {"maxTokens": 64, "contextSize": 16384}, "assessmentEvidence": assessment_evidence},
        label="Director Context Calibration",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert captured == {
        "model": "local::director.gguf",
        "maxTokens": 64,
        "contextSize": 16384,
        "assessmentEvidence": assessment_evidence,
    }
    assert finished["result"]["contextSize"] == 16384
    assert finished["result"]["requestSeconds"] == 2.5


def test_runtime_overrides_are_rejected_outside_chat(llm_root):
    with pytest.raises(ValueError, match="only for chat jobs"):
        llm_runner.enqueue(
            "storyboard",
            "qwen",
            {"operation": "write_prompt", "prompt": "Write."},
            context={"runtimeOverrides": {"maxTokens": 2048}},
        )


def test_runtime_override_rejects_unknown_fields(llm_root):
    with pytest.raises(ValueError, match="Unsupported LLM runtime override"):
        llm_runner.enqueue(
            "chat",
            "qwen",
            {"operation": "freeform_chat", "messages": [{"role": "user", "content": "probe"}]},
            context={"runtimeOverrides": {"magic": 123}},
        )



def test_individual_story_development_jobs_do_not_mutate_story_before_final_apply(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Story",
        "concept": "A woman crosses an empty station.",
        "targetSceneCount": 2,
    })
    original_updated_at = story["updatedAt"]
    from tool.server.storyboard_llm_contract import build_request

    outline_contract = build_request(story, "", "develop_story_outline")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "data": {
                "scenes": [
                    {
                        "title": "Arrival",
                        "summary": "She enters the station.",
                        "suggestedDurationSeconds": 10,
                    },
                    {
                        "title": "Platform",
                        "summary": "She reaches the platform.",
                        "suggestedDurationSeconds": 10,
                    },
                ]
            },
            "text": "{}",
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        outline_contract,
        context={
            "storyId": story["id"],
            "sceneId": "",
            "operation": "develop_story_outline",
            "deferredApply": True,
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    stored = storyboard_store.load_story(story["id"])

    assert finished["status"] == "completed"
    assert len(finished["result"]["outline"]["scenes"]) == 2
    assert stored["sceneOrder"] == []
    assert stored["updatedAt"] == original_updated_at




def test_vision_sight_ingest_keeps_successful_model_output_when_structure_is_bad():
    result = llm_runner._client_result(
        "caption",
        {},
        {
            "text": "not json at all",
            "model": "vl",
            "usage": None,
            "timings": None,
        },
        frozen_contract={"operation": "vision_schema_sight"},
    )

    assert result["text"] == "not json at all"
    assert result["sight"] is None
    assert "invalid Sight JSON" in result["structureWarning"]


def test_caption_client_runs_through_shared_llm_lane(llm_root, monkeypatch):
    captured = {}
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_freeform_chat",
        lambda model_id, messages, gpu_reserved=False, max_tokens=None, **_kwargs: captured.update({
            "model": model_id,
            "messages": messages,
            "gpu_reserved": gpu_reserved,
            "max_tokens": max_tokens,
        }) or {
            "text": "A subject stands facing the camera.",
            "model": model_id,
            "usage": None,
            "timings": None,
        },
    )

    messages = [
        {"role": "system", "content": "Write one concise caption."},
        {"role": "user", "content": "Position: standing; View: front"},
    ]
    job = llm_runner.enqueue(
        "caption",
        "qwen",
        {"operation": "caption_assist", "messages": messages},
        context={"runtimeOverrides": {"maxTokens": 256}},
        label="Caption Assist",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["result"]["text"] == "A subject stands facing the camera."
    assert captured["messages"] == messages
    assert captured["max_tokens"] == 256


def test_llm_targeted_cancel_does_not_reset_successors(llm_root, monkeypatch):
    from tool.server import storyboard_llm_runtime

    monkeypatch.setattr(
        storyboard_llm_runtime,
        "stop_active_request",
        lambda: pytest.fail("Queued targeted cancel must not touch the runtime."),
    )
    first = llm_runner.enqueue("caption", {"operation": "chat", "model": "remote", "messages": []})
    second = llm_runner.enqueue("caption", {"operation": "chat", "model": "remote", "messages": []})

    result = llm_runner.action("cancel_job", job_id=second["jobId"])

    assert result["job"]["status"] == "cancelled"
    assert llm_runner.job_status(first["jobId"])["status"] == "queued"


def test_llm_targeted_stop_interrupts_active_without_cancelling_successor(llm_root, monkeypatch):
    from tool.server import storyboard_llm_runtime

    calls = []
    active = llm_runner.enqueue("caption", {"operation": "chat", "model": "remote", "messages": []})
    queued = llm_runner.enqueue("caption", {"operation": "chat", "model": "remote", "messages": []})
    llm_runner.execution_claim_next("llm", expected_job_id=active["jobId"])
    llm_runner.execution_mark_running(active["jobId"])
    monkeypatch.setattr(storyboard_llm_runtime, "stop_active_request", lambda model="": calls.append(model) or True)

    result = llm_runner.action("cancel_job", job_id=active["jobId"])

    assert result["job"]["status"] == "stopping"
    assert llm_runner.job_status(queued["jobId"])["status"] == "queued"
    assert calls == ["qwen"]


def test_llm_targeted_stop_uses_active_jobs_exact_model_identity(llm_root, monkeypatch):
    calls = []
    active = llm_runner.execution_enqueue(
        llm_runner.EXECUTION_LANE,
        {"contract": {"operation": "freeform_chat", "messages": [{"role": "user", "content": "hello"}]}, "clientContext": {}},
        metadata={"client": "caption", "modelId": "remote-vl::vision-model"},
    )
    llm_runner.execution_claim_next(llm_runner.EXECUTION_LANE, expected_job_id=active["id"])
    llm_runner.execution_mark_running(active["id"])
    monkeypatch.setattr(storyboard_llm_runtime, "stop_active_request", lambda model="": calls.append(model) or True)

    result = llm_runner.action("cancel_job", job_id=active["id"])

    assert result["job"]["status"] == "stopping"
    assert calls == ["remote-vl::vision-model"]


def test_llm_targeted_cancel_accepts_already_finished_transient_receipt(llm_root):
    job = llm_runner.enqueue("caption", {"operation": "chat", "model": "remote", "messages": []})
    llm_runner.execution_claim_next("llm", expected_job_id=job["jobId"])
    llm_runner.execution_mark_running(job["jobId"])
    llm_runner.execution_finish_job_transient(job["jobId"], status="completed", result={"text": "done"})

    result = llm_runner.action("cancel_job", job_id=job["jobId"])

    assert result["job"]["status"] == "completed"



def test_llm_qa_job_returns_normalized_structured_findings(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": "{}",
            "data": {
                "summary": "One semantic issue.",
                "findings": [{
                    "category": "captioning",
                    "priority": "normal",
                    "confidence": "high",
                    "title": "Terminology drift",
                    "summary": "Two captions name the same concept differently.",
                    "why": "One concept may be fragmented across wording.",
                    "files": ["one.jpg", "two.jpg"],
                    "evidence": ["red / crimson"],
                }],
            },
            "model": "qwen",
            "usage": None,
            "timings": None,
        },
    )

    job = llm_runner.enqueue(
        "qa",
        "qwen",
        {
            "operation": "qa_deep_scan",
            "prompt": "Analyze.",
            "output": "json",
            "source_files": ["one.jpg", "two.jpg"],
        },
        label="QA Deep Scan",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "completed"
    assert finished["client"] == "qa"
    assert finished["result"]["analysis"]["findings"][0]["title"] == "Terminology drift"


def test_llm_qa_client_rejects_unowned_operations(llm_root, monkeypatch):
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime,
        "run_contract",
        lambda *_args, **_kwargs: {
            "text": "{}",
            "data": {"summary": "No issues.", "findings": []},
            "model": "qwen",
        },
    )

    job = llm_runner.enqueue(
        "qa",
        "qwen",
        {"operation": "write_prompt", "prompt": "No.", "output": "json"},
        label="QA Deep Scan",
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "failed"
    assert "Unsupported QA LLM operation" in finished["error"]


def test_llm_ingest_failure_does_not_log_private_content(llm_root, monkeypatch, caplog):
    secret = "PRIVATE_LLM_PROMPT_DO_NOT_LOG"
    response_secret = "PRIVATE_LLM_RESPONSE_DO_NOT_LOG"
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime, "run_contract",
        lambda *_args, **_kwargs: {
            "text": response_secret, "data": {}, "model": "qwen",
            "usage": None, "timings": None,
        },
    )
    job = llm_runner.enqueue(
        "storyboard", "qwen",
        {"operation": "develop_story_outline", "prompt": secret, "output": "json"},
        context={"storyId": "story-not-found", "operation": "develop_story_outline"},
    )
    with caplog.at_level("ERROR", logger="tool.server.llm_runner"):
        llm_runner._advance_queue()
    assert llm_runner.job_status(job["jobId"])["status"] == "failed"
    assert secret not in caplog.text
    assert response_secret not in caplog.text


def test_llm_model_failure_does_not_log_private_prompt(llm_root, monkeypatch, caplog):
    secret = "PRIVATE_LLM_INPUT_DO_NOT_LOG"
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(
        storyboard_llm_runtime, "run_contract",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError("PRIVATE_MODEL_ERROR_DO_NOT_LOG")),
    )
    job = llm_runner.enqueue(
        "generate", "qwen",
        {"operation": "generate_test", "prompt": secret, "output": "text"},
    )
    with caplog.at_level("ERROR", logger="tool.server.llm_runner"):
        llm_runner._advance_queue()
    finished = llm_runner.job_status(job["jobId"])
    assert finished["status"] == "failed"
    assert "PRIVATE_MODEL_ERROR_DO_NOT_LOG" in finished["error"]
    assert secret not in caplog.text
    assert "PRIVATE_MODEL_ERROR_DO_NOT_LOG" not in caplog.text


def test_first_cut_keeps_one_llm_gpu_turn_across_all_director_steps(llm_root, monkeypatch):
    from tool.server import storyboard_first_cut as first_cut

    story = {"id": "story-1", "concept": "Initial", "sceneOrder": [], "scenes": {}}
    batch = {"id": "batch-1", "storyId": "story-1", "modelId": "local",
             "cancelled": False, "sceneCount": 0, "phase": "", "detail": ""}
    monkeypatch.setattr(first_cut, "_BATCHES", [batch])
    monkeypatch.setattr(first_cut, "load_story", lambda _story_id: story)
    monkeypatch.setattr(
        first_cut, "build_request",
        lambda source, scene_id, operation, instruction="": {
            "operation": operation, "sceneId": scene_id,
            "concept": source["concept"], "instruction": instruction,
        },
    )
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda _model: True)
    monkeypatch.setattr(llm_runner, "_reserve_gpu",
                        lambda: execution_queue.reserve_resource("llm"))
    monkeypatch.setattr(llm_runner, "_release_gpu",
                        lambda: execution_queue.release_resource("llm"))
    calls = []

    def fake_run(model, contract, gpu_reserved=False, thinking=False):
        assert model == "local"
        assert gpu_reserved is True
        assert execution_queue.resource_owner() == "llm"
        assert execution_queue.reserve_resource("training") is False
        calls.append((contract["operation"], contract["sceneId"], contract["concept"]))
        return {"model": model, "data": {}, "text": "done"}

    def fake_apply(client, context, response, job_id="", frozen_contract=None):
        assert execution_queue.resource_owner() == "llm"
        assert client == "storyboard"
        if context["operation"] == "expand_concept":
            story["concept"] = "Expanded"
        if context["operation"] == "develop_story":
            story["sceneOrder"] = ["scene-a", "scene-b"]
        return {"storyId": story["id"]}

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", fake_run)
    monkeypatch.setattr(llm_runner, "_client_result", fake_apply)
    job = llm_runner.enqueue(
        "storyboard", "local", {"operation": "first_cut_sequence"},
        context={"storyId": story["id"], "operation": "first_cut_sequence",
                 "firstCutBatchId": batch["id"]}, label="Story: First Cut",
    )

    llm_runner._advance_queue()

    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert execution_queue.resource_owner() == ""
    assert calls == [
        ("expand_concept", "", "Initial"),
        ("define_invariants", "", "Expanded"),
        ("develop_story", "", "Expanded"),
        ("refine_prompt", "scene-a", "Expanded"),
        ("refine_prompt", "scene-b", "Expanded"),
    ]
    assert batch["sceneCount"] == 2
    assert batch["phase"] == "Refining Scenes"

@pytest.mark.parametrize("operation,context,expected_uncapped", [
    ("vision_question", {"vlUserQuestion": True}, True),
    ("vision_question", {}, False),  # Reference comparison uses the same operation.
    ("vision_question", {
        "testAutoVl": True, "testFolder": "set", "testSession": "session",
        "testMedia": "preview.png", "testQuestion": "Which option?", "testGroups": [],
    }, False),
    ("vision_image_caption", {}, True),
    ("vision_caption_extras", {"runtimeOverrides": {"maxTokens": 192}}, False),
    ("caption_assist", {}, False),
])
def test_only_ask_and_describe_vl_skip_configured_output_cap(llm_root, monkeypatch, operation, context, expected_uncapped):
    captured = {}
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    monkeypatch.setattr(storyboard_llm_runtime, "prepare_caption_vision_messages", lambda _model, messages: messages)
    monkeypatch.setattr("tool.server.epoch_test_bench.resolve_result_media",
                        lambda *_args: Path(llm_root) / "preview.png")
    monkeypatch.setattr("tool.server.epoch_test_bench.complete_test_auto_vl",
                        lambda *_args: None)
    monkeypatch.setattr("tool.server.caption_vision.vision_media_data_url",
                        lambda *_args: "data:image/png;base64,YQ==")

    def fake_run(model_id, messages, **kwargs):
        captured.update(kwargs)
        return {
            "text": '{"extras":[]}' if operation == "vision_caption_extras" else "An image description.",
            "model": model_id,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat", fake_run)
    job = llm_runner.enqueue(
        "caption",
        "remote::vision",
        {"operation": operation, "messages": [{"role": "user", "content": "Describe this image."}]},
        context=context,
    )
    llm_runner._advance_queue()
    assert llm_runner.job_status(job["jobId"])["status"] == "completed"
    assert (captured.get("use_configured_max_tokens") is False) is expected_uncapped
    assert captured.get("max_tokens") == (192 if operation == "vision_caption_extras" else None)


def test_visual_direction_revision_uses_system_prompt_and_preserves_prompt_history(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Fashion Film",
        "concept": "A model presents distinct complete fashion looks.",
        "style": "Contemporary fashion editorial.",
        "invariants": [{"kind": "character", "title": "Model", "text": "The same adult model appears throughout."}],
    })
    story, scene = storyboard_store.add_scene(story["id"], {
        "title": "Denim look",
        "summary": "The model presents a complete relaxed denim outfit.",
        "prompt": "The model walks toward camera in blue jeans.",
        "durationSeconds": 10,
    })
    story, untouched_scene = storyboard_store.add_scene(story["id"], {
        "title": "Next look",
        "summary": "A separate outfit appears in the next Scene.",
        "prompt": "The model wears a silver evening dress.",
        "durationSeconds": 10,
    })
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    captured = {}

    def fake_run(model_id, contract, gpu_reserved=False, thinking=False):
        captured["contract"] = contract
        return {
            "text": '{"changed":true,"prompt":"The model walks toward camera in a complete relaxed denim look, wearing a fitted cream knit top, blue jeans and white leather sneakers."}',
            "data": {
                "changed": True,
                "prompt": "The model walks toward camera in a complete relaxed denim look, wearing a fitted cream knit top, blue jeans and white leather sneakers.",
            },
            "model": model_id,
            "usage": None,
            "timings": None,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", fake_run)
    job = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "revise_scenes_sequence"},
        context={
            "storyId": story["id"],
            "operation": "revise_scenes_sequence",
            "sceneIds": [scene["id"]],
            "sourceInstruction": "",
            "passType": "visual_direction",
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    revised = storyboard_store.load_story(story["id"])["scenes"][scene["id"]]
    assert finished["status"] == "completed"
    assert captured["contract"]["operation"] == "visual_direction"
    assert captured["contract"]["system_prompt"].startswith("You are refining prompts for a text-to-video model.")
    assert revised["prompt"].startswith("The model walks toward camera in a complete relaxed denim look")
    assert revised["previousPrompt"] == "The model walks toward camera in blue jeans."
    assert revised["previousRevision"]["prompt"] == "The model walks toward camera in blue jeans."
    assert revised["refineComplete"] is True
    untouched = storyboard_store.load_story(story["id"])["scenes"][untouched_scene["id"]]
    assert untouched["prompt"] == "The model wears a silver evening dress."


def test_visual_direction_continues_after_scene_failure_and_reports_exact_outcomes(llm_root, monkeypatch):
    story = storyboard_store.create_story({
        "title": "Three Looks",
        "concept": "A model presents three distinct fashion looks.",
        "style": "Contemporary fashion editorial.",
    })
    scene_ids = []
    for title in ("First look", "Second look", "Third look"):
        story, scene = storyboard_store.add_scene(story["id"], {
            "title": title,
            "prompt": "The model presents " + title.lower() + ".",
            "durationSeconds": 8,
        })
        scene_ids.append(scene["id"])

    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    calls = []
    take_requests = []

    def fake_run(model_id, contract, gpu_reserved=False, thinking=False):
        prompt = contract["prompt"]
        calls.append(prompt)
        if len(calls) == 2:
            raise RuntimeError("Simulated model timeout")
        if len(calls) == 3:
            return {
                "text": '{"changed":false,"prompt":"The model presents third look."}',
                "data": {"changed": False, "prompt": "The model presents third look."},
                "model": model_id,
                "usage": None,
                "timings": None,
            }
        return {
            "text": '{"changed":true,"prompt":"Revised " + str(len(calls)) + " complete visual prompt."}',
            "data": {"changed": True, "prompt": "Revised " + str(len(calls)) + " complete visual prompt."},
            "model": model_id,
            "usage": None,
            "timings": None,
        }

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", fake_run)
    monkeypatch.setattr(
        "tool.server.storyboard_generation.start_generation",
        lambda story_id, scene_id: take_requests.append((story_id, scene_id)),
    )
    job = llm_runner.enqueue(
        "storyboard",
        "gemma",
        {"operation": "revise_scenes_sequence"},
        context={
            "storyId": story["id"],
            "operation": "revise_scenes_sequence",
            "sceneIds": scene_ids,
            "sourceInstruction": "",
            "passType": "visual_direction",
            "generateFreshTakes": True,
        },
    )
    llm_runner._advance_queue()

    finished = llm_runner.job_status(job["jobId"])
    result = finished["result"]
    saved = storyboard_store.load_story(story["id"])["scenes"]

    assert finished["status"] == "completed"
    assert result["requestedSceneCount"] == 3
    assert result["completedSceneCount"] == 2
    assert result["revisedSceneCount"] == 1
    assert result["succeededSceneIds"] == [scene_ids[0], scene_ids[2]]
    assert result["succeededScenes"] == [
        {"sceneId": scene_ids[0], "title": "First look", "changed": True},
        {"sceneId": scene_ids[2], "title": "Third look", "changed": False},
    ]
    assert result["changedSceneIds"] == [scene_ids[0]]
    assert result["failedScenes"] == [{
        "sceneId": scene_ids[1],
        "title": "Second look",
        "error": "Simulated model timeout",
    }]
    assert saved[scene_ids[0]]["prompt"] == "Revised 1 complete visual prompt."
    assert saved[scene_ids[1]]["prompt"] == "The model presents second look."
    assert saved[scene_ids[2]]["prompt"] == "The model presents third look."
    assert take_requests == [(story["id"], scene_ids[0])]


def test_storyboard_project_deep_qa_result_persists_with_frozen_source_signature(llm_root, monkeypatch):
    story = storyboard_store.create_story({"title": "QA"})
    _, scene = storyboard_store.add_scene(story["id"], {
        "title": "Arrival", "prompt": "A woman enters the room."
    })
    saved = {}

    def save(story_id, findings, model_id="", job_id="", expected_signature=""):
        saved.update({
            "storyId": story_id,
            "findings": findings,
            "model": model_id,
            "jobId": job_id,
            "signature": expected_signature,
        })
        return {"findings": findings, "sourceSignature": expected_signature, "createdAt": "now"}

    monkeypatch.setattr(storyboard_store, "save_project_deep_qa", save)
    result = llm_runner._client_result(
        "storyboard",
        {"storyId": story["id"], "operation": "project_deep_qa", "sourceSignature": "frozen"},
        {
            "data": {"findings": [{
                "sceneId": scene["id"], "location": "Cut 1",
                "problem": "The action is unclear.", "suggestedFix": "Specify the movement.",
            }]},
            "model": "test-model", "finishReason": "stop",
        },
        job_id="qa-job",
        frozen_contract={"operation": "project_deep_qa"},
    )

    assert saved["storyId"] == story["id"]
    assert saved["signature"] == "frozen"
    assert saved["model"] == "test-model"
    assert result["findings"][0]["sceneId"] == scene["id"]


def test_storyboard_prompt_assist_returns_independent_text_patches_without_mutating_scene(llm_root):
    story = storyboard_store.create_story({"title": "Assist"})
    _, scene = storyboard_store.add_scene(story["id"], {
        "title": "Arrival",
        "prompt": "A woman enters. She wears a blue coat.",
    })
    result = llm_runner._client_result(
        "storyboard",
        {"storyId": story["id"], "sceneId": scene["id"], "operation": "prompt_assist",
         "sourcePrompt": "A woman enters. She wears a blue coat."},
        {
            "data": {"findings": [{
                "problem": "The coat change is not explicit.",
                "location": "Cut 2",
                "suggestedFix": "State the new coat color.",
                "targetText": "She wears a blue coat.",
                "replacementText": "She wears a red coat.",
            }, {
                "problem": "The coat change is not explicit.",
                "location": "Cut 2",
                "suggestedFix": "State the new coat color.",
                "targetText": "She wears a blue coat.",
                "replacementText": "She wears a green coat.",
            }]},
            "model": "test-model", "finishReason": "stop",
        },
        job_id="assist-job",
        frozen_contract={"operation": "prompt_assist"},
    )

    assert result["findings"][0]["targetText"] == "She wears a blue coat."
    assert result["findings"][0]["replacementText"] == "She wears a red coat."
    assert len(result["findings"]) == 1
    assert storyboard_store.load_story(story["id"])["scenes"][scene["id"]]["prompt"] == (
        "A woman enters. She wears a blue coat."
    )


def test_storyboard_prompt_assist_rejects_stale_scene_prompt(llm_root):
    story = storyboard_store.create_story({"title": "Assist"})
    _, scene = storyboard_store.add_scene(story["id"], {
        "title": "Arrival", "prompt": "The original prompt."
    })
    storyboard_store.update_scene(story["id"], scene["id"], {
        **scene, "prompt": "The updated prompt.",
    })

    with pytest.raises(RuntimeError, match="changed while Prompt Assist was running"):
        llm_runner._client_result(
            "storyboard",
            {"storyId": story["id"], "sceneId": scene["id"], "operation": "prompt_assist",
             "sourcePrompt": "The original prompt."},
            {"data": {"findings": []}, "model": "test-model"},
            job_id="assist-job",
            frozen_contract={"operation": "prompt_assist"},
        )


def test_prompt_assist_and_project_deep_qa_participate_in_backend_target_locking(llm_root):
    story = storyboard_store.create_story({"title": "QA target locks"})
    _, scene = storyboard_store.add_scene(story["id"], {
        "title": "One Scene", "prompt": "A person crosses the room."
    })

    assist = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "prompt_assist", "prompt": "Review one Scene.", "output": "json"},
        context={"storyId": story["id"], "sceneId": scene["id"], "operation": "prompt_assist"},
    )
    deep_qa = llm_runner.enqueue(
        "storyboard",
        "qwen",
        {"operation": "project_deep_qa", "prompt": "Review the Project.", "output": "json"},
        context={"storyId": story["id"], "sceneId": "", "operation": "project_deep_qa"},
    )

    assert assist["status"] == "queued"
    assert deep_qa["status"] == "queued"
    assert llm_runner.storyboard_target_busy(story["id"], "scene-prompt", scene["id"]) is True
    assert llm_runner.storyboard_target_busy(story["id"], "repair") is True


def _queued_sight_payload(description):
    return {
        "description": description,
        "inventory": {key: [] for key in (
            "viewpoint", "position", "things", "colors", "setting",
            "background", "lighting", "surface", "details",
        )},
    }


def test_set_sight_uses_shared_queue_and_persists_across_folders(llm_root, monkeypatch):
    from tool.server import caption_vision, vision_schema_assist as sight

    for folder in ("a", "b"):
        (llm_root / folder).mkdir()
        (llm_root / folder / "same.jpg").write_bytes(folder.encode())
    (llm_root / "a" / "cached.jpg").write_bytes(b"cached")
    sight.save_vision_sight("a", "cached.jpg", "vl", _queued_sight_payload("Existing evidence."))

    loaded = []
    def load_media(folder, media):
        loaded.append((folder, media))
        return "data:image/jpeg;base64,YQ=="

    monkeypatch.setattr(caption_vision, "resolve_caption_vision_media", load_media)
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda _: False)
    monkeypatch.setattr(storyboard_llm_runtime, "prepare_caption_vision_messages", lambda model, messages: messages)
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat",
                        lambda model, messages, **kwargs: {
                            "text": json.dumps(_queued_sight_payload("Sight for " + loaded[-1][0])),
                            "model": model,
                        })
    first = sight.queue_set_sight("a", "vl", ["same.jpg", "cached.jpg"], [])
    second = sight.queue_set_sight("b", "vl", ["same.jpg"], [])
    assert len(first) == len(second) == 1
    assert sight.queue_set_sight("a", "vl", ["same.jpg"], [], force=True) == []
    joined = sight.queue_set_sight("a", "vl", ["same.jpg"], [], force=True, join_existing=True)
    assert joined[0]["jobId"] == first[0]["jobId"]
    assert joined[0]["joined"] is True
    assert loaded == []
    assert [job["folder"] for job in llm_runner.snapshot()["jobs"]] == ["a", "b"]
    llm_runner._advance_queue()
    llm_runner._advance_queue()
    assert loaded == [("a", "same.jpg"), ("b", "same.jpg")]
    assert sight.vision_sight_status("a", "vl", include_sight=True)["structured"] == 2
    assert sight.vision_sight_records("b", "vl")[0]["description"] == "Sight for b"
    assert sight.queued_sight_jobs("a", "vl") == []
    assert llm_runner.job_status(first[0]["jobId"])["status"] == "completed"
    assert llm_runner.job_status(second[0]["jobId"])["status"] == "completed"


def test_set_sight_stop_is_scoped_and_failed_retry_keeps_saved_evidence(llm_root, monkeypatch):
    from tool.server import caption_vision, vision_schema_assist as sight

    for folder in ("a", "b"):
        (llm_root / folder).mkdir()
        (llm_root / folder / "same.jpg").write_bytes(b"image")
    sight.save_vision_sight("b", "same.jpg", "vl", _queued_sight_payload("Keep me."))
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda _: False)
    monkeypatch.setattr(caption_vision, "resolve_caption_vision_media", lambda *args: "data:image/jpeg;base64,YQ==")
    monkeypatch.setattr(storyboard_llm_runtime, "prepare_caption_vision_messages", lambda model, messages: messages)
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat",
                        lambda model, messages, **kwargs: {"text": "not JSON", "model": model})
    a = sight.queue_set_sight("a", "vl", ["same.jpg"], [])[0]
    b = sight.queue_set_sight("b", "vl", ["same.jpg"], [], force=True)[0]
    assert sight.stop_queued_sight("a", "vl", ["same.jpg"]) == 1
    assert llm_runner.job_status(a["jobId"])["status"] == "cancelled"
    assert llm_runner.job_status(b["jobId"])["status"] == "queued"
    llm_runner._advance_queue()
    row = sight.vision_sight_status("b", "vl", include_sight=True)["items"][0]
    assert row["sight"]["description"] == "Keep me."
    assert row["attempt"]["text"] == "not JSON"
    assert row["issue"]


def test_set_sight_changed_media_cannot_receive_stale_result(llm_root, monkeypatch):
    from tool.server import caption_vision, vision_schema_assist as sight

    folder = llm_root / "set"
    folder.mkdir()
    media = folder / "a.jpg"
    media.write_bytes(b"old")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda _: False)
    monkeypatch.setattr(caption_vision, "resolve_caption_vision_media", lambda *args: "data:image/jpeg;base64,YQ==")
    monkeypatch.setattr(storyboard_llm_runtime, "prepare_caption_vision_messages", lambda model, messages: messages)
    def infer(model, messages, **kwargs):
        media.write_bytes(b"new bytes")
        return {"text": json.dumps(_queued_sight_payload("Old observation.")), "model": model}
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat", infer)
    job = sight.queue_set_sight("set", "vl", ["a.jpg"], [])[0]
    llm_runner._advance_queue()
    receipt = llm_runner.job_status(job["jobId"])
    assert receipt["status"] == "failed"
    assert "Media changed" in receipt["error"]
    assert sight.vision_sight_status("set", "vl")["structured"] == 0


def test_sight_waiting_for_metadata_lock_does_not_block_cancellation(llm_root, monkeypatch):
    import threading
    from tool.server import caption_vision, media, vision_schema_assist as sight

    folder = llm_root / "set"
    folder.mkdir()
    (folder / "a.jpg").write_bytes(b"image")
    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda _: False)
    monkeypatch.setattr(storyboard_llm_runtime, "stop_active_request", lambda *_: None)
    monkeypatch.setattr(caption_vision, "resolve_caption_vision_media", lambda *args: "data:image/jpeg;base64,YQ==")
    monkeypatch.setattr(storyboard_llm_runtime, "prepare_caption_vision_messages", lambda model, messages: messages)
    waiting = threading.Event()
    cancelled = threading.Event()
    errors = []
    original_lock = media._media_metadata_lock

    class ObservedLock:
        def __enter__(self):
            waiting.set()
            original_lock.acquire()
            return self

        def __exit__(self, *args):
            original_lock.release()

    monkeypatch.setattr(media, "_media_metadata_lock", ObservedLock())
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat",
                        lambda model, messages, **kwargs: {
                            "text": json.dumps(_queued_sight_payload("Fresh Sight.")), "model": model,
                        })
    job = sight.queue_set_sight("set", "vl", ["a.jpg"], [])[0]

    def cancel():
        try:
            llm_runner.cancel_job(job["jobId"])
        except Exception as exc:
            errors.append(exc)
        finally:
            cancelled.set()

    worker = threading.Thread(target=llm_runner._advance_queue)
    stopper = threading.Thread(target=cancel)
    with original_lock:
        worker.start()
        reached_commit = waiting.wait(5)
        if reached_commit:
            stopper.start()
            cancelled_while_locked = cancelled.wait(5)
        else:
            cancelled_while_locked = False
    worker.join(5)
    if stopper.ident is not None:
        stopper.join(5)
    assert reached_commit, "Sight never reached the metadata commit boundary"
    assert cancelled_while_locked, "Sight held the LLM admission lock while waiting for metadata"
    assert not errors
    assert not worker.is_alive()
    assert llm_runner.job_status(job["jobId"])["status"] == "stopped"
    assert sight.vision_sight_status("set", "vl")["structured"] == 0


def test_scene_summary_queue_refreshes_only_changed_prompts(llm_root, monkeypatch):
    from tool.server.storyboard_llm_contract import build_request

    monkeypatch.setattr(storyboard_llm_runtime, "uses_local_gpu", lambda *_args: False)
    requests = []

    def summarize(model_id, contract, **kwargs):
        requests.append(contract["prompt"])
        return {"text": "Summary of " + contract["prompt"], "model": model_id}

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", summarize)
    story = storyboard_store.create_story({"title": "Project"})
    story, scene = storyboard_store.add_scene(story["id"], {"prompt": "First prompt"})
    context = {"storyId": story["id"], "sceneId": scene["id"], "operation": "summarize_scene"}

    def submit():
        current = storyboard_store.load_story(story["id"])
        contract = build_request(current, scene["id"], "summarize_scene")
        return llm_runner.enqueue("storyboard", "director", contract, context=context)["jobId"]

    first, duplicate = submit(), submit()
    for job_id in (first, duplicate):
        llm_runner._advance_queue()
        status = llm_runner.job_status(job_id)
        assert status["status"] == "completed"
        assert status["result"]["summary"] == "Summary of First prompt"
    assert requests == ["First prompt"]

    storyboard_store.update_scene(story["id"], scene["id"], {"prompt": "Second prompt"})
    refresh = submit()
    llm_runner._advance_queue()
    assert llm_runner.job_status(refresh)["result"]["summary"] == "Summary of Second prompt"
    assert requests == ["First prompt", "Second prompt"]

    storyboard_store.update_scene(story["id"], scene["id"], {"prompt": "Queued source"})
    stale = submit()
    storyboard_store.update_scene(story["id"], scene["id"], {"prompt": "Changed source"})
    llm_runner._advance_queue()
    stale_status = llm_runner.job_status(stale)
    assert stale_status["status"] == "failed"
    assert "prompt changed" in stale_status["error"]
    assert requests == ["First prompt", "Second prompt"]

    def edit_during_request(model_id, contract, **kwargs):
        storyboard_store.update_scene(story["id"], scene["id"], {"prompt": "Edited in flight"})
        return {"text": "Stale summary", "model": model_id}

    monkeypatch.setattr(storyboard_llm_runtime, "run_contract", edit_during_request)
    in_flight = submit()
    llm_runner._advance_queue()
    status = llm_runner.job_status(in_flight)
    assert status["status"] == "failed"
    assert "prompt changed" in status["error"]
    assert storyboard_store.current_scene_summary(
        storyboard_store.load_story(story["id"])["scenes"][scene["id"]]
    ) is None
