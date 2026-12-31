import json
from pathlib import Path

import pytest

from tool.server import config as app_config
from tool.server import execution_queue


@pytest.fixture
def queue_root(tmp_path, monkeypatch):
    monkeypatch.setattr(app_config, "FS_ROOT", Path(tmp_path))
    monkeypatch.setattr(app_config, "app_state_root", lambda: Path(tmp_path) / ".test-webcap-app-data" / "state")
    execution_queue._resource_owner = ""
    execution_queue.clear_transient_receipts()
    execution_queue.ephemeral_lane("llm").clear()
    return tmp_path


def test_ephemeral_llm_queue_does_not_write_execution_state(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    job = queue.enqueue({"prompt": "secret"}, metadata={"client": "chat"})

    state_path = app_config.execution_queue_state_path()
    assert not state_path.exists()
    assert queue.get_job(job["id"], include_payload=True)["payload"]["prompt"] == "secret"
    assert queue.lane_snapshot()["jobs"][0]["id"] == job["id"]


def test_ephemeral_llm_reset_stops_active_and_cancels_all_queued(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    active = queue.enqueue({"prompt": "active"}, metadata={"client": "chat"})
    queued_one = queue.enqueue({"prompt": "queued-1"}, metadata={"client": "chat"})
    queued_two = queue.enqueue({"prompt": "queued-2"}, metadata={"client": "chat"})
    queue.claim_next(expected_job_id=active["id"])
    queue.mark_running(active["id"])

    snapshot = queue.reset_unfinished()

    assert snapshot["activeJobId"] == active["id"]
    assert [job["id"] for job in snapshot["jobs"]] == [active["id"]]
    assert snapshot["jobs"][0]["status"] == "stopping"
    assert execution_queue.transient_receipt(queued_one["id"])["status"] == "cancelled"
    assert execution_queue.transient_receipt(queued_two["id"])["status"] == "cancelled"


def test_ephemeral_llm_reset_cancels_idle_queue_and_leaves_lane_empty(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    first = queue.enqueue({"prompt": "one"}, metadata={"client": "chat"})
    second = queue.enqueue({"prompt": "two"}, metadata={"client": "chat"})

    snapshot = queue.reset_unfinished()

    assert snapshot["activeJobId"] == ""
    assert snapshot["jobs"] == []
    assert execution_queue.transient_receipt(first["id"])["status"] == "cancelled"
    assert execution_queue.transient_receipt(second["id"])["status"] == "cancelled"


def test_ephemeral_llm_queue_discards_old_persisted_lane(queue_root):
    state_path = app_config.execution_queue_state_path()
    state_path.parent.mkdir(parents=True, exist_ok=True)
    state_path.write_text(
        json.dumps({
            "version": execution_queue.STATE_VERSION,
            "lanes": {
                "llm": {
                    "paused": False,
                    "pauseReason": "",
                    "activeJobId": "",
                    "jobs": [{
                        "id": "old-llm-job",
                        "lane": "llm",
                        "status": "queued",
                        "queuePosition": 1,
                        "createdAt": 1,
                        "updatedAt": 1,
                        "startedAt": None,
                        "finishedAt": None,
                        "error": "",
                        "metadata": {"client": "chat"},
                        "details": {},
                        "result": {},
                        "requestedAction": "",
                        "payload": {"prompt": "old"},
                    }],
                    "recent": [],
                    "guards": {},
                }
            },
        }),
        encoding="utf-8",
    )

    assert execution_queue.discard_persisted_lane("llm") is True
    state = json.loads(state_path.read_text(encoding="utf-8"))
    assert "llm" not in state["lanes"]


def test_execution_queue_preserves_fifo_and_snapshots_payload(queue_root):
    payload = {"prompt": "one", "nested": {"value": 1}}
    first = execution_queue.enqueue("takes", payload, metadata={"sceneId": "scene-1"})
    payload["prompt"] = "changed"
    payload["nested"]["value"] = 9
    second = execution_queue.enqueue("takes", {"prompt": "two"}, metadata={"sceneId": "scene-1"})

    queued = execution_queue.lane_snapshot("takes", include_terminal=False)
    assert [job["id"] for job in queued["jobs"]] == [first["id"], second["id"]]
    assert [job["queuePosition"] for job in queued["jobs"]] == [1, 2]

    stored = execution_queue.get_job(first["id"], include_payload=True)
    assert stored["payload"] == {"prompt": "one", "nested": {"value": 1}}


def test_fresh_inference_enqueue_preserves_idle_paused_lane(queue_root):
    execution_queue.pause_lane("inference", reason="Paused after an execution error.")
    job = execution_queue.enqueue("inference", {"request": {"prompt": "run later"}})

    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert snapshot["paused"] is True
    assert snapshot["pauseReason"] == "Paused after an execution error."
    assert execution_queue.claim_next("inference") is None
    assert execution_queue.get_job(job["id"])["status"] == "queued"


def test_inference_backlog_enqueue_does_not_resume_idle_paused_lane(queue_root):
    execution_queue.pause_lane("inference")
    job = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "later"}},
        initial_status="backlog",
    )

    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert snapshot["paused"] is True
    assert snapshot["pauseReason"] == "Queue paused by the user."
    assert execution_queue.claim_next("inference", runnable_backlog_ids={job["id"]}) is None


def test_execution_queue_pause_resume_claim_and_reorder(queue_root):
    first = execution_queue.enqueue("takes", {"n": 1})
    second = execution_queue.enqueue("takes", {"n": 2})
    third = execution_queue.enqueue("takes", {"n": 3})

    execution_queue.reorder_job(third["id"], direction="up")
    snapshot = execution_queue.lane_snapshot("takes", include_terminal=False)
    assert [job["id"] for job in snapshot["jobs"]] == [first["id"], third["id"], second["id"]]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3]

    execution_queue.pause_lane("takes")
    assert execution_queue.claim_next("takes") is None

    execution_queue.resume_lane("takes")
    claimed = execution_queue.claim_next("takes")
    assert claimed["id"] == first["id"]
    assert claimed["status"] == "starting"

    execution_queue.mark_running(first["id"])
    execution_queue.finish_job(first["id"], result={"takeId": "take-1"})
    next_job = execution_queue.claim_next("takes")
    assert next_job["id"] == third["id"]


def test_execution_queue_cancel_and_stop_transitions(queue_root):
    first = execution_queue.enqueue("takes", {"n": 1})
    second = execution_queue.enqueue("takes", {"n": 2})

    cancelled = execution_queue.cancel_queued(second["id"])
    assert cancelled["status"] == "cancelled"

    claimed = execution_queue.claim_next("takes")
    execution_queue.mark_running(claimed["id"])
    stopping = execution_queue.request_stop(first["id"])
    assert stopping["status"] == "stopping"
    assert stopping["requestedAction"] == "stop"

    stopped = execution_queue.finish_job(first["id"], status="stopped")
    assert stopped["status"] == "stopped"


def test_execution_queue_stop_request_survives_late_running_transition(queue_root):
    job = execution_queue.enqueue("takes", {"n": 1})
    execution_queue.claim_next("takes")
    execution_queue.request_stop(job["id"])

    running = execution_queue.mark_running(job["id"], details={"phase": "late-start"})

    assert running["status"] == "stopping"
    assert running["requestedAction"] == "stop"
    stopped = execution_queue.finish_job(job["id"], status="stopped")
    assert stopped["status"] == "stopped"


def test_execution_queue_terminal_receipt_is_removed_when_consumed(queue_root):
    job = execution_queue.enqueue("inference", {"n": 1})
    execution_queue.claim_next("inference")
    execution_queue.finish_job(job["id"], status="completed", result={"ok": True})

    consumed = execution_queue.consume_terminal_job(job["id"])

    assert consumed["status"] == "completed"
    assert consumed["result"] == {"ok": True}
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(job["id"])


def test_execution_queue_keeps_bounded_recent_receipt_for_non_inference_lane(queue_root):
    job = execution_queue.enqueue("takes", {"n": 1}, metadata={"client": "generate"})
    execution_queue.claim_next("takes")
    execution_queue.finish_job(job["id"], status="completed", result={"ok": True})
    execution_queue.consume_terminal_job(job["id"])

    recent = execution_queue.recent_snapshot("takes", limit=5)

    assert len(recent) == 1
    assert recent[0]["id"] == job["id"]
    assert recent[0]["status"] == "completed"
    assert recent[0]["metadata"]["client"] == "generate"


def test_execution_queue_transient_finish_removes_all_durable_terminal_history(queue_root):
    job = execution_queue.enqueue("inference", {"n": 1}, metadata={"client": "generate"})
    execution_queue.claim_next("inference")

    finished = execution_queue.finish_job_transient(
        job["id"],
        status="completed",
        result={"mediaPath": "output/clip.mp4"},
    )

    assert finished["status"] == "completed"
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(job["id"])
    recent = execution_queue.recent_snapshot("inference")
    assert len(recent) == 1
    assert recent[0]["id"] == job["id"]
    assert recent[0]["status"] == "completed"
    assert recent[0]["metadata"]["client"] == "generate"
    assert recent[0]["startedAt"] is not None
    assert recent[0]["finishedAt"] >= recent[0]["startedAt"]
    assert recent[0]["details"] == {}
    # Queue history stays transient; nothing is persisted to recent[].
    state = json.loads(app_config.execution_queue_state_path().read_text(encoding="utf-8"))
    assert state["lanes"]["inference"]["recent"] == []
    receipt = execution_queue.transient_receipt(job["id"], consume=True)
    assert receipt["result"] == {"mediaPath": "output/clip.mp4"}
    with pytest.raises(FileNotFoundError):
        execution_queue.transient_receipt(job["id"])
    assert len(execution_queue.recent_snapshot("inference")) == 1
    execution_queue.clear_transient_receipts("inference")
    assert execution_queue.recent_snapshot("inference") == []


def test_transient_cancel_does_not_persist_recent_history(queue_root):
    job = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "cancel me"}},
        metadata={"client": "generate"},
    )

    cancelled = execution_queue.cancel_pending_transient(job["id"])

    assert cancelled["status"] == "cancelled"
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(job["id"])
    assert execution_queue.recent_snapshot("inference") == []


def test_execution_queue_can_resolve_committed_backlog_without_durable_history(queue_root):
    job = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "already done"}},
        metadata={"client": "generate"},
        initial_status="backlog",
    )

    resolved = execution_queue.resolve_job_transient(
        job["id"],
        status="completed",
        result={"mediaPath": "output/result.png"},
    )

    assert resolved["status"] == "completed"
    with pytest.raises(FileNotFoundError):
        execution_queue.get_job(job["id"])
    assert execution_queue.recent_snapshot("inference") == []
    assert execution_queue.transient_receipt(job["id"])["result"]["mediaPath"] == "output/result.png"


def test_execution_queue_shelves_active_work_back_to_clean_backlog(queue_root):
    active = execution_queue.enqueue("inference", {"request": {"prompt": "again"}})
    queued = execution_queue.enqueue("inference", {"request": {"prompt": "later"}})
    execution_queue.claim_next("inference")
    execution_queue.mark_running(
        active["id"],
        details={"providerJobId": "old-provider", "providerStatus": "in_progress"},
    )

    changed = execution_queue.shelve_unfinished("inference")

    assert {job["id"] for job in changed} == {active["id"], queued["id"]}
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)
    assert snapshot["activeJobId"] == ""
    assert [job["status"] for job in snapshot["jobs"]] == ["backlog", "backlog"]
    restored = execution_queue.get_job(active["id"], include_payload=True)
    assert restored["payload"]["request"]["prompt"] == "again"
    assert restored["details"] == {}
    assert restored["startedAt"] is None



def test_queue_bookkeeping_does_not_release_shared_gpu_owner(queue_root):
    execution_queue.reserve_resource("training")

    execution_queue.shelve_unfinished("inference")
    execution_queue.ephemeral_lane("llm").clear()
    execution_queue.clear_lane("inference")
    execution_queue.recover_lane("inference")

    assert execution_queue.resource_owner() == "training"
    execution_queue.release_resource("training")

def test_execution_queue_requeues_active_job_and_pauses_lane(queue_root):
    first = execution_queue.enqueue("inference", {"request": {"prompt": "first"}})
    second = execution_queue.enqueue("inference", {"request": {"prompt": "second"}})
    execution_queue.claim_next("inference")
    execution_queue.mark_running(
        first["id"],
        details={"providerJobId": "provider-1", "providerStatus": "in_progress"},
    )

    restored = execution_queue.requeue_active_and_pause(
        first["id"],
        "Inference paused after an execution error: boom",
    )

    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)
    assert restored["status"] == "queued"
    assert snapshot["paused"] is True
    assert snapshot["pauseReason"] == "Inference paused after an execution error: boom"
    assert snapshot["activeJobId"] == ""
    assert [job["id"] for job in snapshot["jobs"]] == [first["id"], second["id"]]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2]
    stored = execution_queue.get_job(first["id"], include_payload=True)
    assert stored["payload"]["request"]["prompt"] == "first"
    assert stored["startedAt"] is None
    assert stored["details"] == {}
    assert execution_queue.recent_snapshot("inference") == []
    assert execution_queue.claim_next("inference") is None


def test_execution_queue_terminal_jobs_reject_runtime_updates(queue_root):
    job = execution_queue.enqueue("takes", {"n": 1})
    execution_queue.claim_next("takes")
    execution_queue.finish_job(job["id"], status="completed")

    with pytest.raises(ValueError, match="already finished"):
        execution_queue.update_job(job["id"], {"phase": "too-late"})


def test_server_startup_shelves_inference_without_starting_it():
    app_source = (Path(__file__).parents[1] / "tool" / "server" / "app.py").read_text(encoding="utf-8")
    startup = app_source.split('if __name__ == "__main__":', 1)[1]

    assert "prepare_inference_startup_backlog()" in startup
    assert "start_training_runner_observer()" in startup
    assert "start_inference_observer()" not in startup
    assert "reconcile_llm_startup()" in startup
    assert "reconcile_training_startup()" in startup
    assert startup.index("reconcile_training_startup()") < startup.index("start_training_runner_observer()")
    assert "INFERENCE STARTUP RECONCILIATION FAILED" in startup
    assert "DIRECTOR STARTUP RECONCILIATION FAILED" in startup
    assert "TRAINING OBSERVER STARTUP FAILED" not in startup
    assert startup.count("except ExecutionQueueStateError:") == 2


def test_execution_queue_resource_claim_is_exclusive(queue_root):
    assert execution_queue.reserve_resource("training") is True
    assert execution_queue.reserve_resource("llm") is False
    assert execution_queue.reserve_resource("training") is False
    execution_queue.release_resource("training")
    assert execution_queue.reserve_resource("llm") is True


def test_execution_queue_resource_admission_check_runs_before_owner_grant(queue_root):
    seen = []

    def admission_check():
        seen.append(execution_queue.resource_owner())
        return False

    assert execution_queue.reserve_resource("inference", admission_check=admission_check) is False
    assert seen == [""]
    assert execution_queue.resource_owner() == ""


def test_execution_queue_resource_owner_is_closed_to_gpu_lanes(queue_root):
    with pytest.raises(ValueError, match="training, llm, or inference"):
        execution_queue.reserve_resource("takes")
    with pytest.raises(ValueError, match="training, llm, or inference"):
        execution_queue.release_resource("tests")


def test_execution_queue_orders_mixed_inference_client_metadata_in_one_lane(queue_root):
    first = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "portrait"}},
        metadata={"client": "generate", "label": "Portrait"},
    )
    second = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "scene"}},
        metadata={"client": "storyboard", "sceneId": "scene-2"},
    )
    third = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "test"}},
        metadata={"client": "test", "candidate": "epoch-44"},
    )

    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert [job["id"] for job in snapshot["jobs"]] == [first["id"], second["id"], third["id"]]
    assert [job["metadata"]["client"] for job in snapshot["jobs"]] == [
        "generate",
        "storyboard",
        "test",
    ]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3]


def test_execution_queue_reorders_mixed_inference_client_jobs(queue_root):
    first = execution_queue.enqueue("inference", {"n": 1}, metadata={"client": "generate"})
    second = execution_queue.enqueue("inference", {"n": 2}, metadata={"client": "storyboard"})
    third = execution_queue.enqueue("inference", {"n": 3}, metadata={"client": "test"})

    execution_queue.reorder_job(third["id"], position=0)
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert [job["id"] for job in snapshot["jobs"]] == [third["id"], first["id"], second["id"]]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3]

    execution_queue.reorder_job(third["id"], position=2)
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)
    assert [job["id"] for job in snapshot["jobs"]] == [first["id"], second["id"], third["id"]]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3]


def test_inference_queue_moves_to_boundaries_without_moving_nonqueued_jobs(queue_root):
    active = execution_queue.enqueue("inference", {"n": 0})
    execution_queue.claim_next("inference")
    execution_queue.mark_running(active["id"])
    first = execution_queue.enqueue("inference", {"n": 1})
    backlog = execution_queue.enqueue("inference", {"n": 2}, initial_status="backlog")
    second = execution_queue.enqueue("inference", {"n": 3})
    third = execution_queue.enqueue("inference", {"n": 4})

    execution_queue.reorder_job(third["id"], direction="top")
    execution_queue.reorder_job(third["id"], direction="top")  # already at boundary
    jobs = execution_queue.lane_snapshot("inference", include_terminal=False)["jobs"]
    assert [job["id"] for job in jobs if job["status"] == "queued"] == [
        third["id"], first["id"], second["id"],
    ]
    assert [job["queuePosition"] for job in jobs if job["status"] == "queued"] == [1, 2, 3]

    execution_queue.reorder_job(third["id"], direction="bottom")
    jobs = execution_queue.lane_snapshot("inference", include_terminal=False)["jobs"]
    assert [job["id"] for job in jobs if job["status"] == "queued"] == [
        first["id"], second["id"], third["id"],
    ]
    assert [job["id"] for job in jobs if job["status"] != "queued"] == [
        active["id"], backlog["id"],
    ]
    assert [job["status"] for job in jobs if job["status"] != "queued"] == ["running", "backlog"]


def test_execution_queue_backlog_is_claimable_only_when_explicitly_runnable(queue_root):
    backlog = execution_queue.enqueue(
        "inference",
        {"request": {"prompt": "later"}},
        metadata={"client": "generate"},
        initial_status="backlog",
    )
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert backlog["status"] == "backlog"
    assert snapshot["jobs"][0]["queuePosition"] == 0
    assert execution_queue.claim_next("inference") is None

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={backlog["id"]},
    )
    assert claimed["id"] == backlog["id"]
    assert claimed["status"] == "starting"



def test_execution_queue_prioritizes_queued_work_before_runnable_backlog(queue_root):
    first = execution_queue.enqueue("inference", {"n": 1}, initial_status="backlog")
    second = execution_queue.enqueue("inference", {"n": 2}, initial_status="backlog")
    queued = execution_queue.enqueue("inference", {"n": 3})

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={first["id"], second["id"]},
    )
    assert claimed["id"] == queued["id"]
    execution_queue.finish_job(queued["id"], status="completed")

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={first["id"], second["id"]},
    )
    assert claimed["id"] == first["id"]
    execution_queue.finish_job(first["id"], status="completed")

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={second["id"]},
    )
    assert claimed["id"] == second["id"]


def test_execution_queue_inert_backlog_does_not_block_new_queued_work(queue_root):
    backlog = execution_queue.enqueue("inference", {"n": 1}, initial_status="backlog")
    queued = execution_queue.enqueue("inference", {"n": 2})

    claimed = execution_queue.claim_next("inference")

    assert claimed["id"] == queued["id"]
    assert execution_queue.get_job(backlog["id"])["status"] == "backlog"


def test_execution_queue_cancelled_backlog_cannot_be_claimed_from_stale_runnable_set(queue_root):
    backlog = execution_queue.enqueue("inference", {"n": 1}, initial_status="backlog")
    queued = execution_queue.enqueue("inference", {"n": 2})
    execution_queue.cancel_pending(backlog["id"])

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={backlog["id"]},
    )

    assert claimed["id"] == queued["id"]


def test_execution_queue_shelves_only_queued_work(queue_root):
    queued = execution_queue.enqueue("inference", {"n": 1})
    backlog = execution_queue.enqueue("inference", {"n": 2}, initial_status="backlog")

    changed = execution_queue.shelve_queued("inference")
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert [job["id"] for job in changed] == [queued["id"]]
    assert changed[0]["queuePosition"] == 0
    assert [job["status"] for job in snapshot["jobs"]] == ["backlog", "backlog"]
    assert snapshot["jobs"][0]["queuePosition"] == 0
    assert snapshot["jobs"][1]["id"] == backlog["id"]


def test_execution_queue_promotes_all_backlog_to_end_of_queue_in_fifo_order(queue_root):
    queued = execution_queue.enqueue("inference", {"n": 1})
    first = execution_queue.enqueue("inference", {"n": 2}, initial_status="backlog")
    second = execution_queue.enqueue("inference", {"n": 3}, initial_status="backlog")
    another = execution_queue.enqueue("inference", {"n": 4})

    promoted = execution_queue.promote_all_backlog("inference")
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert [job["id"] for job in promoted] == [first["id"], second["id"]]
    assert [job["id"] for job in snapshot["jobs"]] == [
        queued["id"],
        another["id"],
        first["id"],
        second["id"],
    ]
    assert [job["status"] for job in snapshot["jobs"]] == ["queued", "queued", "queued", "queued"]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3, 4]


def test_execution_queue_promotes_backlog_to_end_of_queue(queue_root):
    queued = execution_queue.enqueue("inference", {"n": 1})
    backlog = execution_queue.enqueue("inference", {"n": 2}, initial_status="backlog")
    another = execution_queue.enqueue("inference", {"n": 3})

    promoted = execution_queue.promote_backlog(backlog["id"])
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)

    assert promoted["status"] == "queued"
    assert [job["id"] for job in snapshot["jobs"]] == [
        queued["id"],
        another["id"],
        backlog["id"],
    ]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == [1, 2, 3]



def test_execution_queue_cancel_pending_accepts_backlog(queue_root):
    backlog = execution_queue.enqueue("inference", {"n": 1}, initial_status="backlog")

    cancelled = execution_queue.cancel_pending(backlog["id"])

    assert cancelled["status"] == "cancelled"


def test_execution_queue_cancel_all_pending_leaves_active_job_alone(queue_root):
    active = execution_queue.enqueue("inference", {"n": 1})
    queued = execution_queue.enqueue("inference", {"n": 2})
    backlog = execution_queue.enqueue("inference", {"n": 3}, initial_status="backlog")
    execution_queue.claim_next("inference")
    execution_queue.mark_running(active["id"])

    cancelled = execution_queue.cancel_all_pending("inference")

    assert {job["id"] for job in cancelled} == {queued["id"], backlog["id"]}
    assert execution_queue.get_job(active["id"])["status"] == "running"
    assert execution_queue.get_job(queued["id"])["status"] == "cancelled"
    assert execution_queue.get_job(backlog["id"])["status"] == "cancelled"




def test_execution_queue_expected_claim_uses_queue_priority(queue_root):
    backlog = execution_queue.enqueue("inference", {"n": 1}, initial_status="backlog")
    queued = execution_queue.enqueue("inference", {"n": 2})

    claimed = execution_queue.claim_next(
        "inference",
        runnable_backlog_ids={backlog["id"]},
        expected_job_id=queued["id"],
    )

    assert claimed["id"] == queued["id"]
    assert execution_queue.get_job(backlog["id"])["status"] == "backlog"


def test_execution_queue_lane_guard_is_durable_and_explicitly_clearable(queue_root):
    payload = {"providerJobIds": ["provider-1"], "reason": "cleanup pending"}

    stored = execution_queue.set_lane_guard("inference", "providerCleanup", payload)

    assert stored == payload
    assert execution_queue.lane_guard("inference", "providerCleanup") == payload

    payload["providerJobIds"].append("mutated-outside")
    assert execution_queue.lane_guard("inference", "providerCleanup") == {
        "providerJobIds": ["provider-1"],
        "reason": "cleanup pending",
    }

    assert execution_queue.set_lane_guard("inference", "providerCleanup", None) is None
    assert execution_queue.lane_guard("inference", "providerCleanup") is None


def test_execution_queue_unreadable_runtime_state_is_moved_aside_on_startup(queue_root):
    state_path = app_config.execution_queue_state_path()
    state_path.parent.mkdir(parents=True)
    state_path.write_text("{not-json", encoding="utf-8")

    assert execution_queue.recover_invalid_startup_state() is True

    snapshot = execution_queue.lane_snapshot("inference")
    assert snapshot["jobs"] == []
    assert not state_path.exists()
    backups = list(state_path.parent.glob("execution_queue.invalid-*.json"))
    assert len(backups) == 1
    assert backups[0].read_text(encoding="utf-8") == "{not-json"


def test_execution_queue_inaccessible_state_is_not_treated_as_missing(queue_root, monkeypatch):
    class InaccessibleStatePath:
        def stat(self):
            raise PermissionError("access denied")

    monkeypatch.setattr(execution_queue, "_state_path", lambda: InaccessibleStatePath())

    with pytest.raises(execution_queue.ExecutionQueueStateError, match="cannot be inspected"):
        execution_queue.lane_snapshot("inference")


def test_ephemeral_llm_targeted_cancel_leaves_other_jobs_intact(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    first = queue.enqueue({"request": {"prompt": "first"}})
    second = queue.enqueue({"request": {"prompt": "second"}})

    cancelled = queue.cancel_or_stop(second["id"])

    assert cancelled["status"] == "cancelled"
    snapshot = queue.lane_snapshot(include_terminal=False)
    assert [job["id"] for job in snapshot["jobs"]] == [first["id"]]
    assert execution_queue.transient_receipt(second["id"])["status"] == "cancelled"


def test_ephemeral_llm_targeted_stop_marks_only_active_job(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    active = queue.enqueue({"request": {"prompt": "active"}})
    queued = queue.enqueue({"request": {"prompt": "queued"}})
    queue.claim_next(expected_job_id=active["id"])
    queue.mark_running(active["id"])

    stopping = queue.cancel_or_stop(active["id"])

    assert stopping["status"] == "stopping"
    assert stopping["requestedAction"] == "stop"
    snapshot = queue.lane_snapshot(include_terminal=False)
    assert [job["id"] for job in snapshot["jobs"]] == [active["id"], queued["id"]]
    assert snapshot["jobs"][1]["status"] == "queued"


def test_ephemeral_llm_recent_history_is_bounded_and_forgets_on_reset(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    for index in range(85):
        job = queue.enqueue({"prompt": f"private-{index}"}, metadata={"client": "chat", "modelId": "remote"})
        queue.claim_next(expected_job_id=job["id"])
        queue.finish_job_transient(job["id"], result={"usage": {"completion_tokens": 12}, "content": "private answer"})
        # Delivery can be consumed independently from Activity history.
        execution_queue.transient_receipt(job["id"], consume=True)

    recent = queue.recent_snapshot(limit=80)
    assert len(recent) == 80
    assert recent[-1]["metadata"]["modelId"] == "remote"
    assert recent[0]["startedAt"] <= recent[0]["finishedAt"]
    assert all("payload" not in row for row in recent)
    assert all("content" not in row["result"] for row in recent)
    assert all("private" not in json.dumps(row) for row in recent)
    queue.clear()
    assert queue.recent_snapshot() == []


def test_ephemeral_llm_cancellation_creates_recent_activity(queue_root):
    queue = execution_queue.ephemeral_lane("llm")
    job = queue.enqueue({"prompt": "private"}, metadata={"client": "chat"})
    queue.cancel_or_stop(job["id"])
    recent = queue.recent_snapshot()
    assert len(recent) == 1
    assert recent[0]["status"] == "cancelled"
    assert recent[0]["startedAt"] is None


def test_batch_enqueue_and_promote_are_atomic_and_preserve_existing_fifo(queue_root, monkeypatch):
    existing = execution_queue.enqueue("inference", {"n": 0})
    original_write = execution_queue._write_state
    writes = []
    def record_write(state):
        writes.append(True)
        return original_write(state)
    monkeypatch.setattr(execution_queue, "_write_state", record_write)

    entries = [
        {"payload": {"n": n}, "metadata": {"client": "test"}}
        for n in range(1, 101)
    ]
    added = execution_queue.enqueue_many("inference", entries, initial_status="backlog")
    assert len(added) == 100
    assert len(writes) == 1
    assert all(job["status"] == "backlog" for job in added)
    assert all(job["queuePosition"] == 0 for job in added)
    entries[0]["payload"]["n"] = 9000
    assert execution_queue.get_job(added[0]["id"], include_payload=True)["payload"] == {"n": 1}

    promoted = execution_queue.promote_backlog_many(
        "inference", [job["id"] for job in added]
    )
    assert len(writes) == 2
    assert [job["id"] for job in promoted] == [job["id"] for job in added]
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)
    assert [job["id"] for job in snapshot["jobs"]] == [
        existing["id"], *(job["id"] for job in added)
    ]
    assert [job["queuePosition"] for job in snapshot["jobs"]] == list(range(1, 102))
    assert execution_queue.claim_next("inference")["id"] == existing["id"]


def test_batch_promotion_rejects_missing_job_without_partial_mutation(queue_root):
    first = execution_queue.enqueue(
        "inference", {"n": 1}, initial_status="backlog"
    )
    with pytest.raises(FileNotFoundError):
        execution_queue.promote_backlog_many("inference", [first["id"], "not-a-job"])
    assert execution_queue.get_job(first["id"])["status"] == "backlog"


def test_batch_snapshot_reads_state_once_and_preserves_requested_identity(queue_root, monkeypatch):
    added = execution_queue.enqueue_many(
        "inference",
        [{"payload": {"n": i}} for i in range(100)],
    )
    original_read = execution_queue._read_state
    reads = []
    def tracked_read():
        reads.append(True)
        return original_read()
    monkeypatch.setattr(execution_queue, "_read_state", tracked_read)
    jobs = execution_queue.jobs_by_id([item["id"] for item in added] + ["missing"])
    assert len(reads) == 1
    assert len(jobs) == len(added)
    assert "missing" not in jobs
    assert all(job["status"] == "queued" for job in jobs.values())


def test_requeued_inference_failure_retains_exact_source_until_resume(queue_root):
    first = execution_queue.enqueue("inference", {"request": {"prompt": "first"}}, metadata={"client": "storyboard", "sceneId": "scene-one"})
    second = execution_queue.enqueue("inference", {"request": {"prompt": "second"}}, metadata={"client": "test"})
    execution_queue.claim_next("inference", expected_job_id=first["id"])
    execution_queue.mark_running(first["id"])

    execution_queue.requeue_active_and_pause(first["id"], "Inference paused after an execution error: no lora found")
    snapshot = execution_queue.lane_snapshot("inference", include_terminal=False)
    assert snapshot["paused"] is True
    assert snapshot["activeJobId"] == ""
    assert snapshot["failedJobId"] == first["id"]
    assert [job["id"] for job in snapshot["jobs"]] == [first["id"], second["id"]]
    assert snapshot["jobs"][0]["metadata"]["sceneId"] == "scene-one"

    execution_queue.resume_lane("inference")
    assert execution_queue.lane_snapshot("inference")["failedJobId"] == ""
