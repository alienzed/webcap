import copy
import logging
import threading
import time
import traceback

from .execution_queue import (
    backlog_active as execution_backlog_active,
    cancel_all_pending_transient as execution_cancel_all_pending_transient,
    cancel_pending_transient as execution_cancel_pending_transient,
    consume_terminal_job as execution_consume_terminal_job,
    claim_next as execution_claim_next,
    enqueue as execution_enqueue,
    enqueue_many as execution_enqueue_many,
    replace_pending_with_many as execution_replace_pending_with_many,
    discard_terminal_and_recent as execution_discard_terminal_and_recent,
    finish_job_transient as execution_finish_job_transient,
    get_job as execution_get_job,
    jobs_by_id as execution_jobs_by_id,
    lane_snapshot as execution_lane_snapshot,
    mark_running as execution_mark_running,
    pause_lane as execution_pause_lane,
    promote_all_backlog as execution_promote_all_backlog,
    promote_backlog as execution_promote_backlog,
    shelve_queued as execution_shelve_queued,
    shelve_unfinished as execution_shelve_unfinished,
    reorder_job as execution_reorder_job,
    requeue_active_and_pause as execution_requeue_active_and_pause,
    request_stop as execution_request_stop,
    resolve_job_transient as execution_resolve_job_transient,
    transient_receipt as execution_transient_receipt,
    update_job as execution_update_job,
    resource_owner as execution_resource_owner,
    resume_lane as execution_resume_lane,
)


EXECUTION_LANE = "inference"
GPU_RESERVATION_OWNER = EXECUTION_LANE
PROVIDER_ACTIVE_STATUSES = {"pending", "in_progress"}

_dispatch_lock = threading.Lock()
_reconcile_lock = threading.Lock()
_startup_reconciled = False
_monitor_lock = threading.Lock()
_monitor_thread = None
_provider_runtime_hold_lock = threading.Lock()
_provider_runtime_holds = set()
_backlog_lock = threading.Lock()
_backlog_wait_reason = ""
_backlog_drain_enabled = threading.Event()
_backlog_deferred_ids = set()
_logger = logging.getLogger(__name__)


def _reserve_gpu():
    from .training_runner import reserve_gpu_for_external_work
    return reserve_gpu_for_external_work(GPU_RESERVATION_OWNER)


def _release_gpu():
    from .training_runner import release_gpu_for_external_work
    release_gpu_for_external_work(GPU_RESERVATION_OWNER)


def _set_backlog_wait_reason(reason):
    global _backlog_wait_reason
    with _backlog_lock:
        _backlog_wait_reason = str(reason or "")


def _hold_live_provider_runtime(provider_job_id):
    """Retain current-session GPU ownership only for provider work confirmed live."""
    provider_job_id = str(provider_job_id or "").strip()
    if not provider_job_id:
        return
    with _provider_runtime_hold_lock:
        _provider_runtime_holds.add(provider_job_id)


def _reconcile_live_provider_runtime_holds():
    with _provider_runtime_hold_lock:
        pending = list(_provider_runtime_holds)
    if not pending:
        return True

    from . import inference_runtime
    confirmed_live = []
    for provider_job_id in pending:
        try:
            job = inference_runtime.read_job(provider_job_id)
        except Exception:
            _logger.warning(
                "Could not verify current-session inference provider job %s; "
                "releasing its runtime GPU hold rather than blocking on uncertainty.",
                provider_job_id,
                exc_info=True,
            )
            continue
        status = str(job.get("status") or "").strip().lower() if isinstance(job, dict) else ""
        if status in PROVIDER_ACTIVE_STATUSES:
            confirmed_live.append(provider_job_id)
        elif job is not None and status not in {"completed", "failed", "cancelled"}:
            _logger.error(
                "ComfyUI returned unknown status %r for current-session provider job %s; "
                "releasing its runtime GPU hold rather than treating unknown state as active.",
                status,
                provider_job_id,
            )

    with _provider_runtime_hold_lock:
        _provider_runtime_holds.intersection_update(confirmed_live)
        remaining = bool(_provider_runtime_holds)

    owner = execution_resource_owner()
    if remaining:
        if owner == GPU_RESERVATION_OWNER:
            return False
        _logger.error(
            "Confirmed live ComfyUI work lost its inference GPU reservation to %s; "
            "dropping the runtime hold rather than blocking another lane.",
            owner or "no owner",
        )
        with _provider_runtime_hold_lock:
            _provider_runtime_holds.clear()
        return True

    if owner == GPU_RESERVATION_OWNER:
        _release_gpu()
    return True


def prepare_startup_backlog():
    """Return all persisted unfinished inference work to Backlog."""
    _backlog_drain_enabled.clear()
    _backlog_deferred_ids.clear()
    _set_backlog_wait_reason("")
    with _provider_runtime_hold_lock:
        _provider_runtime_holds.clear()
    _ensure_execution_reconciled()
    return execution_lane_snapshot(EXECUTION_LANE, include_terminal=False).get("jobs", [])


def _test_job_wildcard_values(job, metadata, details):
    values = details.get("wildcardValues")
    if isinstance(values, list):
        return copy.deepcopy(values)
    values = metadata.get("wildcardValues")
    if isinstance(values, list):
        return copy.deepcopy(values)
    if str(metadata.get("client") or "") != "test":
        return []
    job_id = str(job.get("id") or "").strip()
    if not job_id:
        return []
    payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
    request = payload.get("request") if isinstance(payload.get("request"), dict) else {}
    from .epoch_test_bench import _resolved_wildcard_values
    return _resolved_wildcard_values(
        request.get("sourcePrompt"),
        request.get("resolvedPrompt") or request.get("prompt"),
    )


def _job_view(job):
    if not isinstance(job, dict):
        return None
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    details = job.get("details") if isinstance(job.get("details"), dict) else {}
    result = job.get("result") if isinstance(job.get("result"), dict) else {}
    return {
        "jobId": str(job.get("id") or ""),
        "client": str(metadata.get("client") or ""),
        "label": str(metadata.get("label") or ""),
        "modelId": str(metadata.get("modelId") or ""),
        "mediaKind": str(metadata.get("mediaKind") or ""),
        "storyId": str(metadata.get("storyId") or ""),
        "storyTitle": str(metadata.get("storyTitle") or ""),
        "sceneId": str(metadata.get("sceneId") or ""),
        "sceneNumber": int(metadata.get("sceneNumber") or 0),
        "sceneTitle": str(metadata.get("sceneTitle") or ""),
        "sessionId": str(metadata.get("sessionId") or ""),
        "folder": str(metadata.get("folder") or ""),
        "source": str(metadata.get("source") or ""),
        "candidateKind": str(metadata.get("candidateKind") or ""),
        "candidateFile": str(metadata.get("candidateFile") or ""),
        "wildcardValues": _test_job_wildcard_values(job, metadata, details),
        "status": str(job.get("status") or ""),
        "queuePosition": int(job.get("queuePosition") or 0),
        "createdAt": job.get("createdAt"),
        "startedAt": job.get("startedAt"),
        "finishedAt": job.get("finishedAt"),
        "requestedAction": str(job.get("requestedAction") or ""),
        "providerJobId": str(details.get("providerJobId") or ""),
        "providerStatus": str(details.get("providerStatus") or ""),
        "progress": copy.deepcopy(details.get("providerProgress") or {}),
        "result": copy.deepcopy(result),
        "error": str(job.get("error") or ""),
        # Queue snapshots deliberately omit payload. Only explicit job-detail
        # requests may project the frozen generation configuration.
        "generationConfiguration": {
            "sourcePrompt": str((job["payload"].get("request") or {}).get("sourcePrompt") or ""),
            "settings": copy.deepcopy((job["payload"].get("request") or {}).get("settings") or {}),
            "loras": copy.deepcopy((job["payload"].get("request") or {}).get("loras") or []),
            "references": copy.deepcopy((job["payload"].get("request") or {}).get("references") or {}),
        } if metadata.get("client") == "generate" and isinstance(job.get("payload"), dict) else None,
    }


def _committed_outcome_for_restart(job):
    if not isinstance(job, dict):
        return None
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    details = job.get("details") if isinstance(job.get("details"), dict) else {}
    client = str(metadata.get("client") or "").strip()
    job_id = str(job.get("id") or "").strip()

    if client == "generate":
        from .generate_store import result_for_job
        result = result_for_job(job_id)
        if result is not None:
            return {"status": "completed", "result": result, "error": ""}
        return None

    if client == "storyboard":
        story_id = str(metadata.get("storyId") or "").strip()
        scene_id = str(metadata.get("sceneId") or "").strip()
        if not story_id or not scene_id:
            return None
        from .storyboard_store import generated_take_for_job, resolve_story_media
        try:
            take = generated_take_for_job(
                story_id,
                scene_id,
                job_id,
                provider_job_id=str(details.get("providerJobId") or ""),
            )
            if take is not None:
                resolve_story_media(story_id, take.get("mediaPath"))
        except (FileNotFoundError, ValueError, RuntimeError):
            return None
        if take is not None:
            return {
                "status": "completed",
                "result": {"takeId": str(take.get("id") or "")},
                "error": "",
            }
        return None

    if client == "test":
        from .epoch_test_bench import committed_inference_outcome
        return committed_inference_outcome(job)

    return None


def _ensure_execution_reconciled():
    global _startup_reconciled
    if _startup_reconciled:
        return
    with _reconcile_lock:
        if _startup_reconciled:
            return

        prior = execution_lane_snapshot(EXECUTION_LANE, include_terminal=True)
        prior_unfinished = [
            job for job in prior.get("jobs", [])
            if str(job.get("status") or "") in {"backlog", "queued", "starting", "running", "stopping"}
        ]
        prior_active = [
            job for job in prior_unfinished
            if str(job.get("status") or "") in {"starting", "running", "stopping"}
        ]
        committed_outcomes = {}
        for job in prior_unfinished:
            outcome = _committed_outcome_for_restart(job)
            if outcome is not None:
                committed_outcomes[str(job.get("id") or "")] = outcome

        # A WebCap restart does not recover provider execution. Stop old WebCap
        # ComfyUI work using both our persisted IDs and ComfyUI's own queue.
        # Provider uncertainty never becomes a durable GPU reservation.
        provider_job_ids = set()
        for job in prior_active:
            details = job.get("details") if isinstance(job.get("details"), dict) else {}
            prompt_id = str(details.get("providerJobId") or "").strip()
            if prompt_id:
                provider_job_ids.add(prompt_id)

        from . import inference_runtime
        try:
            provider_job_ids.update(inference_runtime.webcap_queue_job_ids())
        except (ConnectionError, TimeoutError):
            _logger.info("ComfyUI is unavailable during inference startup reconciliation; using persisted provider IDs only.")
        except Exception:
            _logger.exception("Could not inspect ComfyUI queue during inference startup reconciliation; using persisted provider IDs only.")

        for prompt_id in sorted(provider_job_ids):
            try:
                terminal_status = inference_runtime.cancel_job_and_wait_status(prompt_id)
                if not terminal_status:
                    _logger.error(
                        "Old inference provider job %s did not confirm cancellation; "
                        "the restored request will remain in Backlog without claiming the GPU.",
                        prompt_id,
                    )
            except Exception:
                _logger.exception(
                    "Could not cancel old inference provider job %s; "
                    "the restored request will remain in Backlog without claiming the GPU.",
                    prompt_id,
                )

        # First purge only historical terminal state. This also clears any
        # process-local receipts inherited earlier in this startup path.
        execution_discard_terminal_and_recent(EXECUTION_LANE)

        for job in prior_unfinished:
            job_id = str(job.get("id") or "")
            outcome = committed_outcomes.get(job_id)
            if (outcome is None and str(job.get("status") or "") == "stopping"
                    and str(job.get("requestedAction") or "") != "backlog"):
                outcome = {
                    "status": "stopped",
                    "result": {},
                    "error": "Inference stop was preserved across the WebCap restart.",
                }
            if outcome is None:
                continue
            _cleanup_generate_job_references(job_id)
            try:
                execution_resolve_job_transient(
                    job_id,
                    status=str(outcome.get("status") or "completed"),
                    result=outcome.get("result") if isinstance(outcome.get("result"), dict) else None,
                    error=str(outcome.get("error") or ""),
                )
            except FileNotFoundError:
                # Another startup reconciliation path already resolved it.
                pass

        execution_shelve_unfinished(EXECUTION_LANE)

        _startup_reconciled = True


def reconcile_startup():
    _ensure_execution_reconciled()


def _execute_claimed(job_id):
    stored = execution_get_job(job_id, include_payload=True)
    metadata = stored.get("metadata") if isinstance(stored.get("metadata"), dict) else {}
    payload = stored.get("payload") if isinstance(stored.get("payload"), dict) else {}
    request = payload.get("request") if isinstance(payload.get("request"), dict) else None
    client = str(metadata.get("client") or "").strip()
    if request is None:
        raise RuntimeError("Inference job is missing its frozen request.")

    running = execution_mark_running(job_id, details={"providerStatus": "starting"})
    if str(running.get("status") or "") == "stopping":
        if str(running.get("requestedAction") or "") == "backlog":
            _backlog_deferred_ids.add(job_id)
            execution_backlog_active(job_id)
        else:
            _cleanup_generate_job_references(job_id)
            execution_finish_job_transient(job_id, status="stopped", error="Inference stopped before provider launch.")
        return

    if client == "generate":
        from .generate_generation import execute
        result = execute(job_id, request)
    elif client == "storyboard":
        from .storyboard_generation import execute_inference
        context = payload.get("clientContext") if isinstance(payload.get("clientContext"), dict) else {}
        result = execute_inference(job_id, request, context)
    elif client == "test":
        from .epoch_test_bench import execute_inference
        context = payload.get("clientContext") if isinstance(payload.get("clientContext"), dict) else {}
        result = execute_inference(job_id, request, context)
    else:
        raise RuntimeError("Unsupported inference client: " + (client or "empty"))

    _cleanup_generate_job_references(job_id)
    execution_finish_job_transient(job_id, status="completed", result=result)


def _execution_failure_detail(exc, job):
    """Preserve local and provider diagnostics before queue details are cleared."""
    metadata = job.get("metadata") or {}
    details = job.get("details") or {}
    context = [
        "WebCap job: " + str(job.get("id") or ""),
        "Client: " + str(metadata.get("client") or ""),
    ]
    if details.get("providerJobId"):
        context.append("ComfyUI job: " + str(details["providerJobId"]))
    if details.get("providerStatus"):
        context.append("Last recorded ComfyUI status: " + str(details["providerStatus"]))
    summary = str(exc).split("\n", 1)[0] or type(exc).__name__
    trace = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)).rstrip()
    return summary + "\n\n" + "\n".join(context) + "\n\nWebCap traceback:\n" + trace


def _cancel_failed_provider(job):
    details = job.get("details") if isinstance(job, dict) and isinstance(job.get("details"), dict) else {}
    provider_job_id = str(details.get("providerJobId") or "").strip()
    provider_status = str(details.get("providerStatus") or "").strip().lower()
    job_id = str(job.get("id") or "").strip() if isinstance(job, dict) else ""
    if not provider_job_id or provider_status in {"completed", "failed", "cancelled", "missing"}:
        return True

    from . import inference_runtime
    try:
        terminal_status = inference_runtime.cancel_job_and_wait_status(provider_job_id)
        if terminal_status:
            if job_id:
                execution_update_job(job_id, details={"providerStatus": terminal_status})
            return True
    except Exception:
        _logger.exception(
            "Could not confirm cancellation of failed inference provider job %s.",
            provider_job_id,
        )

    try:
        provider_job = inference_runtime.read_job(provider_job_id)
    except Exception:
        _logger.warning(
            "Could not verify failed inference provider job %s after cancellation failed; "
            "releasing the GPU reservation rather than blocking on uncertainty.",
            provider_job_id,
            exc_info=True,
        )
        return True

    status = (
        str(provider_job.get("status") or "").strip().lower()
        if isinstance(provider_job, dict)
        else ""
    )
    if provider_job is None or status in {"completed", "failed", "cancelled"}:
        return True
    if status not in PROVIDER_ACTIVE_STATUSES:
        _logger.error(
            "ComfyUI returned unknown status %r for failed provider job %s; "
            "releasing the GPU reservation rather than treating unknown state as active.",
            status,
            provider_job_id,
        )
        return True

    _hold_live_provider_runtime(provider_job_id)
    _logger.error(
        "Inference provider job %s is still confirmed %s after cancellation failed; "
        "retaining the current-session GPU reservation until that live provider work ends.",
        provider_job_id,
        status or "active",
    )
    return False

def _advance_queue():
    _ensure_execution_reconciled()
    with _dispatch_lock:
        snapshot = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)

        with _provider_runtime_hold_lock:
            provider_runtime_pending = bool(_provider_runtime_holds)
        if provider_runtime_pending and not _reconcile_live_provider_runtime_holds():
            return None

        if snapshot.get("paused"):
            # Pausing dispatch must not strand ownership retained between
            # foreground jobs. A live provider hold was reconciled above;
            # an active claimed job will release at its normal boundary.
            if not snapshot.get("activeJobId") and execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None
        if snapshot.get("activeJobId"):
            return None

        jobs = snapshot.get("jobs", [])
        next_runnable = next(
            (job for job in jobs if str(job.get("status") or "") == "queued"),
            None,
        )
        drain_backlog = _backlog_drain_enabled.is_set()
        if next_runnable is None and drain_backlog:
            next_runnable = next(
                (job for job in jobs if str(job.get("status") or "") == "backlog"
                 and str(job.get("id") or "") not in _backlog_deferred_ids),
                None,
            )
        if next_runnable is None:
            _set_backlog_wait_reason("")
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        owner = execution_resource_owner()
        if owner and owner != GPU_RESERVATION_OWNER:
            _set_backlog_wait_reason("Waiting for " + owner + " to release the shared GPU.")
            return None

        # Once Inference owns the GPU, let its normal Queue drain before
        # yielding at its defined handoff boundary. New turns are arbitrated by
        # Training rather than by Inference inspecting another lane.

        # Provider availability is an execution concern, not an admission
        # concern. Keep both fresh queued work and restored backlog intact while
        # ComfyUI is unavailable. Check before touching the shared GPU so an
        # offline provider does not evict a retained Director model or contend
        # with Training.
        try:
            from . import inference_runtime
            inference_runtime.system_stats()
        except (ConnectionError, TimeoutError):
            _set_backlog_wait_reason("ComfyUI unavailable.")
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        metadata = next_runnable.get("metadata") or {}
        if metadata.get("client") == "test" and metadata.get("candidateKind") == "session":
            # Expand only the next runnable Test Session. A failed expansion
            # must not retry indefinitely and starve every job behind it.
            from .epoch_test_bench import expand_queued_session
            promise_id = str(next_runnable.get("id") or "")
            try:
                expand_queued_session(promise_id)
            except Exception as exc:
                try:
                    # A concurrent cancellation, or an atomic replacement whose
                    # Session manifest write failed, may remove the promise.
                    execution_get_job(promise_id)
                except FileNotFoundError:
                    _logger.exception(
                        "Test Session promise %s disappeared during expansion; "
                        "the queue will reconcile its remaining work.", promise_id
                    )
                    return None
                _logger.exception("Test Session %s failed to expand.", promise_id)
                execution_pause_lane(
                    EXECUTION_LANE,
                    "Inference paused after an execution error: "
                    "Test Session expansion failed: " + _execution_failure_detail(exc, next_runnable),
                )
                # This branch exits before the normal post-job GPU release.
                # A paused lane must not retain stale inference ownership.
                if execution_resource_owner() == GPU_RESERVATION_OWNER:
                    _release_gpu()
            return None

        if not owner:
            if not _reserve_gpu():
                from .training_runner import external_gpu_work_block_reason
                blocker = external_gpu_work_block_reason(GPU_RESERVATION_OWNER)
                if blocker == "llm":
                    _set_backlog_wait_reason("Waiting for Prompt Assistant / Director.")
                elif blocker == "training":
                    _set_backlog_wait_reason("Waiting for Training to release the shared GPU.")
                else:
                    _set_backlog_wait_reason("Waiting for " + blocker + " to release the shared GPU.")
                return None

        try:
            from .gpu_prep import prepare_gpu_for
            if not prepare_gpu_for(GPU_RESERVATION_OWNER):
                _set_backlog_wait_reason("Waiting for Prompt Assistant / Director.")
                if execution_resource_owner() == GPU_RESERVATION_OWNER:
                    _release_gpu()
                return None

            _set_backlog_wait_reason("")
            backlog_ids = {
                str(job.get("id") or "")
                for job in jobs
                if str(job.get("status") or "") == "backlog"
                and str(job.get("id") or "") not in _backlog_deferred_ids
            }
            claimed = execution_claim_next(
                EXECUTION_LANE,
                runnable_backlog_ids=backlog_ids,
                expected_job_id=str(next_runnable.get("id") or ""),
            )
        except Exception:
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            raise
        if claimed is None:
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        claimed_was_queued = str(next_runnable.get("status") or "") == "queued"
        job_id = str(claimed.get("id") or "")
        release_gpu = True
        try:
            _execute_claimed(job_id)
        except Exception as exc:
            from .inference_runtime import InferenceStopped
            current = execution_get_job(job_id)
            status = str(current.get("status") or "")
            if isinstance(exc, InferenceStopped):
                if status in {"starting", "running", "stopping"}:
                    if (status == "stopping"
                            and str(current.get("requestedAction") or "") == "backlog"
                            and exc.status == "stopped"):
                        _backlog_deferred_ids.add(job_id)
                        execution_backlog_active(job_id)
                    else:
                        _cleanup_generate_job_references(job_id)
                        execution_finish_job_transient(job_id, status=exc.status, error=str(exc))
            else:
                # Capture provider identity/status before cancellation or requeue changes them.
                failure_detail = _execution_failure_detail(exc, current)
                release_gpu = _cancel_failed_provider(current)
                if status == "stopping":
                    if str(current.get("requestedAction") or "") == "backlog":
                        # Provider cancellation must be confirmed before this job
                        # becomes runnable again. The generic failed-provider
                        # cleanup may release an unverifiable runtime, but that
                        # is not proof that cancellation succeeded.
                        latest = execution_get_job(job_id)
                        details = latest.get("details") or {}
                        provider_id = str(details.get("providerJobId") or "")
                        provider_status = str(details.get("providerStatus") or "").lower()
                        confirmed_done = not provider_id or provider_status in {
                            "completed", "failed", "cancelled", "missing"
                        }
                        if confirmed_done:
                            _backlog_deferred_ids.add(job_id)
                            execution_backlog_active(job_id)
                            _logger.exception("Inference backlogged after an execution error.")
                        else:
                            execution_requeue_active_and_pause(
                                job_id,
                                "Inference paused after an execution error: "
                                "Backlog cancellation could not be confirmed. " + failure_detail,
                            )
                            _logger.exception(
                                "Could not confirm ComfyUI cancellation; preserved inference request in paused Queue."
                            )
                    else:
                        _cleanup_generate_job_references(job_id)
                        execution_finish_job_transient(
                            job_id,
                            status="stopped",
                            error="Inference stopped after an execution error: " + str(exc),
                        )
                        _logger.exception("Inference stopped after an execution error.")
                elif status in {"starting", "running"}:
                    execution_requeue_active_and_pause(
                        job_id,
                        "Inference paused after an execution error: " + failure_detail,
                    )
                    _logger.exception("Queued inference attempt failed; inference was paused and the job was preserved.")
        finally:
            if release_gpu and execution_resource_owner() == GPU_RESERVATION_OWNER:
                current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
                keep_gpu = (
                    claimed_was_queued
                    and not current.get("paused")
                    and any(
                        str(job.get("status") or "") == "queued"
                        for job in current.get("jobs", [])
                    )
                )
                if not keep_gpu:
                    _release_gpu()
        try:
            return _job_view(execution_get_job(job_id))
        except FileNotFoundError:
            return _job_view(execution_transient_receipt(job_id))


def _monitor_has_work():
    snapshot = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    if snapshot.get("activeJobId"):
        return True
    with _provider_runtime_hold_lock:
        if _provider_runtime_holds:
            return True
    if snapshot.get("paused"):
        # Keep the monitor alive for one more pass if a pause races with
        # the post-job sticky-ownership decision.
        return execution_resource_owner() == GPU_RESERVATION_OWNER
    drain_backlog = _backlog_drain_enabled.is_set()
    return any(
        str(job.get("status") or "") == "queued"
        or (drain_backlog and str(job.get("status") or "") == "backlog"
            and str(job.get("id") or "") not in _backlog_deferred_ids)
        for job in snapshot.get("jobs", [])
    )


def _monitor_loop():
    global _monitor_thread
    while True:
        try:
            _advance_queue()
        except Exception:
            _logger.exception("Inference queue monitor failed.")

        with _monitor_lock:
            if not _monitor_has_work():
                _backlog_drain_enabled.clear()
                _monitor_thread = None
                return
        time.sleep(2)


def _ensure_monitor_started(drain_backlog=False):
    global _monitor_thread
    with _monitor_lock:
        if drain_backlog:
            _backlog_drain_enabled.set()
        if _monitor_thread and _monitor_thread.is_alive():
            return
        _monitor_thread = threading.Thread(
            target=_monitor_loop,
            name="webcap-inference-queue",
            daemon=True,
        )
        _monitor_thread.start()


def start_observer():
    reconcile_startup()
    _ensure_monitor_started()


def _start_worker_for_requested_inference():
    _backlog_deferred_ids.clear()
    _ensure_monitor_started(drain_backlog=True)


def start_requested_inference():
    """Explicit Queue submission resumes a manual pause, not an execution failure."""
    _ensure_execution_reconciled()
    lane = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    if lane.get("paused") and not str(lane.get("pauseReason") or "").startswith(
        "Inference paused after an execution error:"
    ):
        execution_resume_lane(EXECUTION_LANE)
    _start_worker_for_requested_inference()


def enqueue_generate(request, label=""):
    _ensure_execution_reconciled()
    job = execution_enqueue(
        EXECUTION_LANE,
        {"request": copy.deepcopy(request)},
        metadata={
            "client": "generate",
            "label": str(label or "Generate"),
            "modelId": str(request.get("modelId") or ""),
            "mediaKind": str(request.get("mediaKind") or ""),
        },
        initial_status="queued",
    )
    start_requested_inference()
    return _job_view(execution_get_job(job["id"]))


def enqueue_storyboard(request, story_id, scene_id, label="", migrated_from_job_id="", deferred=False):
    _ensure_execution_reconciled()
    story_id = str(story_id or "").strip()
    scene_id = str(scene_id or "").strip()
    if not story_id or not scene_id:
        raise ValueError("Storyboard inference requires Story and Scene IDs.")
    from .storyboard_store import load_story
    story = load_story(story_id)
    scene_order = list(story.get("sceneOrder") or [])
    scene = (story.get("scenes") or {}).get(scene_id) or {}
    context = {
        "storyId": story_id,
        "sceneId": scene_id,
        "entryState": str(request.get("entryState") or ""),
        "exitState": str(request.get("exitState") or ""),
        "seedMode": str(request.get("seedMode") or ""),
        "referenceRecords": copy.deepcopy(request.get("referenceRecords") or []),
    }
    frozen_request = copy.deepcopy(request)
    for key in ("entryState", "exitState", "seedMode", "referenceRecords"):
        frozen_request.pop(key, None)
    status = "backlog" if deferred else "queued"
    job = execution_enqueue(
        EXECUTION_LANE,
        {
            "request": frozen_request,
            "clientContext": context,
        },
        metadata={
            "client": "storyboard",
            "label": str(label or "Storyboard Take"),
            "modelId": str(request.get("modelId") or ""),
            "mediaKind": str(request.get("mediaKind") or ""),
            "storyId": story_id,
            "storyTitle": str(story.get("title") or "Untitled Story"),
            "sceneId": scene_id,
            "sceneNumber": scene_order.index(scene_id) + 1 if scene_id in scene_order else 0,
            "sceneTitle": str(scene.get("title") or ""),
            "migratedFromJobId": str(migrated_from_job_id or ""),
        },
        initial_status=status,
    )
    if not deferred:
        start_requested_inference()
    return _job_view(execution_get_job(job["id"]))


def enqueue_test(request, context, label="", deferred=False):
    _ensure_execution_reconciled()
    context = copy.deepcopy(context) if isinstance(context, dict) else {}
    folder = str(context.get("folder") or "").strip()
    session_id = str(context.get("sessionId") or "").strip()
    candidate_kind = str(context.get("candidateKind") or "").strip()
    if not folder or not session_id or candidate_kind not in {"base", "lora"}:
        raise ValueError("Test inference requires folder, session, and candidate context.")
    status = "backlog" if deferred else "queued"
    metadata = {
        "client": "test",
        "label": str(label or "Test"),
        "modelId": str(request.get("modelId") or ""),
        "mediaKind": str(request.get("mediaKind") or ""),
        "folder": folder,
        "source": str(context.get("source") or ""),
        "sessionId": session_id,
        "candidateKind": candidate_kind,
        "candidateFile": str(context.get("candidateFile") or ""),
    }
    # Failed sweep jobs still need their weight when no result file was produced.
    if request.get("sweepWeights") and candidate_kind == "lora":
        metadata["candidateStrength"] = float(context["candidateStrength"])
    from .epoch_test_bench import _resolved_wildcard_values
    metadata["wildcardValues"] = _resolved_wildcard_values(
        request.get("sourcePrompt"),
        context.get("variationPrompt") or request.get("resolvedPrompt") or request.get("prompt"),
    )
    job = execution_enqueue(
        EXECUTION_LANE,
        {
            "request": copy.deepcopy(request),
            "clientContext": context,
        },
        metadata=metadata,
        initial_status=status,
    )
    if not deferred:
        start_requested_inference()
    return _job_view(execution_get_job(job["id"]))



def enqueue_test_session(request, folder, session_id, label=""):
    """A queued Test Session is one promise, not one job per rendition."""
    _ensure_execution_reconciled()
    if not folder or not session_id:
        raise ValueError("Test Session requires its Set and Session identity.")
    from .epoch_test_bench import _resolved_wildcard_values
    metadata = {
        "client": "test",
        "candidateKind": "session",
        "label": str(label or "Test Session"),
        "modelId": str(request.get("modelId") or ""),
        "mediaKind": str(request.get("mediaKind") or ""),
        "folder": str(folder),
        "sessionId": str(session_id),
        "wildcardValues": _resolved_wildcard_values(
            request.get("sourcePrompt"),
            request.get("resolvedPrompt") or request.get("prompt"),
        ),
    }
    job = execution_enqueue(
        EXECUTION_LANE,
        {"request": copy.deepcopy(request)},
        metadata=metadata,
        initial_status="backlog",
    )
    return _job_view(job)


def enqueue_test_many(request, contexts, labels=None, deferred=False, replace_pending_job_id=""):
    """Create one durable queue batch for the Test Session's ordered candidates."""
    _ensure_execution_reconciled()
    contexts = list(contexts)
    labels = list(labels or [])
    if len(contexts) != len(labels):
        raise ValueError("Each Test candidate must have a corresponding label.")
    entries = []
    for context, label in zip(contexts, labels):
        folder = str(context.get("folder") or "").strip()
        session_id = str(context.get("sessionId") or "").strip()
        candidate_kind = str(context.get("candidateKind") or "").strip()
        if not folder or not session_id or candidate_kind not in {"base", "lora"}:
            raise ValueError("Test inference requires folder, session, and candidate context.")
        metadata = {
            "client": "test",
            "label": str(label or "Test"),
            "modelId": str(request.get("modelId") or ""),
            "mediaKind": str(request.get("mediaKind") or ""),
            "folder": folder,
            "source": str(context.get("source") or ""),
            "sessionId": session_id,
            "candidateKind": candidate_kind,
            "candidateFile": str(context.get("candidateFile") or ""),
        }
        if request.get("sweepWeights") and candidate_kind == "lora":
            metadata["candidateStrength"] = float(context["candidateStrength"])
        from .epoch_test_bench import _resolved_wildcard_values
        metadata["wildcardValues"] = _resolved_wildcard_values(
            request.get("sourcePrompt"),
            context.get("variationPrompt") or request.get("resolvedPrompt") or request.get("prompt"),
        )
        # enqueue_many freezes every payload once under the durable queue lock.
        entries.append({
            "payload": {"request": request, "clientContext": context},
            "metadata": metadata,
        })
    if replace_pending_job_id:
        jobs = execution_replace_pending_with_many(replace_pending_job_id, entries)
    else:
        jobs = execution_enqueue_many(
            EXECUTION_LANE, entries, initial_status="backlog" if deferred else "queued"
        )
        if not deferred:
            start_requested_inference()
    return [{"jobId": job["id"]} for job in jobs]


def snapshot(include_terminal=False):
    current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=include_terminal)
    with _backlog_lock:
        wait_reason = str(_backlog_wait_reason or "")
    with _provider_runtime_hold_lock:
        if _provider_runtime_holds:
            wait_reason = "Waiting for confirmed active ComfyUI provider work to finish."
    jobs = current.get("jobs", [])
    legacy_ids = [
        str(job.get("id") or "") for job in jobs
        if (job.get("metadata") or {}).get("client") == "test"
        and not isinstance((job.get("details") or {}).get("wildcardValues"), list)
        and not isinstance((job.get("metadata") or {}).get("wildcardValues"), list)
    ]
    legacy = execution_jobs_by_id(legacy_ids, include_payload=True) if legacy_ids else {}
    return {
        "paused": bool(current.get("paused")),
        "pauseReason": str(current.get("pauseReason") or ""),
        "activeJobId": str(current.get("activeJobId") or ""),
        "failedJobId": str(current.get("failedJobId") or ""),
        "backlogCount": sum(1 for job in jobs if str(job.get("status") or "") == "backlog"),
        "waitReason": wait_reason,
        "jobs": [_job_view(legacy.get(str(job.get("id") or ""), job)) for job in jobs],
    }


def job_status(job_id, consume=False, include_configuration=False):
    job_id = str(job_id or "").strip()
    if consume and include_configuration:
        raise ValueError("Cannot consume a job while reading its generation configuration.")
    try:
        job = execution_get_job(job_id, include_payload=include_configuration)
        if (
            consume
            and str(job.get("status") or "") in {"completed", "failed", "cancelled", "stopped", "interrupted"}
        ):
            job = execution_consume_terminal_job(job_id)
    except FileNotFoundError:
        job = execution_transient_receipt(job_id, consume=consume)
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    details = job.get("details") if isinstance(job.get("details"), dict) else {}
    if (metadata.get("client") == "test"
            and not isinstance(metadata.get("wildcardValues"), list)
            and not isinstance(details.get("wildcardValues"), list)
            and not isinstance(job.get("payload"), dict)):
        try:
            job = execution_get_job(job_id, include_payload=True)
        except FileNotFoundError:
            pass
    return _job_view(job)


def _cleanup_generate_references_from_job(stored):
    if not isinstance(stored, dict):
        return
    metadata = stored.get("metadata") if isinstance(stored.get("metadata"), dict) else {}
    if metadata.get("client") != "generate":
        return
    payload = stored.get("payload") if isinstance(stored.get("payload"), dict) else {}
    request = payload.get("request") if isinstance(payload.get("request"), dict) else {}
    job_id = str(stored.get("id") or "")
    try:
        from .generate_store import cleanup_references
        cleanup_references(request.get("references") or {})
    except Exception:
        _logger.exception("Could not clean transient Generate references for job %s.", job_id)


def _cleanup_generate_job_references(job_id):
    try:
        stored = execution_get_job(str(job_id or "").strip(), include_payload=True)
    except FileNotFoundError:
        return
    _cleanup_generate_references_from_job(stored)


def cancel_storyboard_pending_jobs(story_id):
    """Cancel this Story's queued/backlog Take jobs without touching the active Take."""
    _ensure_execution_reconciled()
    story_id = str(story_id or "").strip()
    if not story_id:
        raise ValueError("Story ID is required.")

    cancelled = []
    for job in execution_lane_snapshot(EXECUTION_LANE, include_terminal=False).get("jobs", []):
        metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        if (
            metadata.get("client") == "storyboard"
            and str(metadata.get("storyId") or "") == story_id
            and str(job.get("status") or "") in {"queued", "backlog"}
        ):
            cancelled.append(execution_cancel_pending_transient(str(job.get("id") or "")))
    return cancelled


def stop_storyboard_jobs(story_id, timeout=15):
    _ensure_execution_reconciled()
    story_id = str(story_id or "").strip()
    if not story_id:
        raise ValueError("Story ID is required.")

    relevant = [
        job
        for job in execution_lane_snapshot(EXECUTION_LANE, include_terminal=False).get("jobs", [])
        if isinstance(job.get("metadata"), dict)
        and job["metadata"].get("client") == "storyboard"
        and str(job["metadata"].get("storyId") or "") == story_id
    ]
    active_ids = []
    for job in relevant:
        job_id = str(job.get("id") or "")
        status = str(job.get("status") or "")
        if status in {"queued", "backlog"}:
            execution_cancel_pending_transient(job_id)
        elif status in {"starting", "running"}:
            execution_request_stop(job_id)
            active_ids.append(job_id)
        elif status == "stopping":
            active_ids.append(job_id)

    if not active_ids:
        return

    deadline = time.monotonic() + max(0.0, float(timeout or 0))
    pending = set(active_ids)
    while pending:
        for job_id in list(pending):
            try:
                status = str(job_status(job_id).get("status") or "")
            except FileNotFoundError:
                pending.remove(job_id)
                continue
            if status in {"completed", "failed", "cancelled", "stopped", "interrupted"}:
                pending.remove(job_id)
        if not pending:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(
                "Storyboard inference did not stop in time; the Story was not deleted."
            )
        time.sleep(0.1)


def action(operation, job_id="", direction="", position=None):
    _ensure_execution_reconciled()
    operation = str(operation or "").strip()
    job_id = str(job_id or "").strip()
    if operation == "cancel":
        stored = execution_get_job(job_id, include_payload=True)
        job = execution_cancel_pending_transient(job_id)
        _cleanup_generate_references_from_job(stored)
        return {"job": _job_view(job)}
    if operation == "clear_all":
        pending = {
            str(job.get("id") or ""): execution_get_job(job.get("id"), include_payload=True)
            for job in execution_lane_snapshot(EXECUTION_LANE, include_terminal=False).get("jobs", [])
            if str(job.get("status") or "") in {"queued", "backlog"}
        }
        cancelled = execution_cancel_all_pending_transient(EXECUTION_LANE)
        for job in cancelled:
            _cleanup_generate_references_from_job(pending.get(str(job.get("id") or "")))
        return {"queue": snapshot(), "cleared": len(cancelled)}
    if operation == "add_to_queue":
        promoted = execution_promote_backlog(job_id)
        start_requested_inference()
        return {"job": _job_view(promoted), "queue": snapshot()}
    if operation == "add_all_to_queue":
        promoted = execution_promote_all_backlog(EXECUTION_LANE)
        if promoted:
            start_requested_inference()
        return {"queue": snapshot(), "promoted": len(promoted)}
    if operation == "move_all_to_backlog":
        moved = execution_shelve_queued(EXECUTION_LANE)
        if moved and not execution_lane_snapshot(EXECUTION_LANE, include_terminal=False).get("paused"):
            _ensure_monitor_started(drain_backlog=True)
        return {"queue": snapshot(), "moved": len(moved)}
    if operation == "stop":
        return {"job": _job_view(execution_request_stop(job_id))}
    if operation == "backlog":
        return {"job": _job_view(execution_request_stop(job_id, requested_action="backlog"))}
    if operation == "pause_queue":
        execution_pause_lane(EXECUTION_LANE)
        # Wake the normal dispatcher to reconcile idle ownership without
        # blocking this action on a possibly long-running active render.
        _ensure_monitor_started()
        return {"queue": snapshot()}
    if operation == "resume_queue":
        # Explicit Resume also clears execution-error pauses.
        execution_resume_lane(EXECUTION_LANE)
        _start_worker_for_requested_inference()
        return {"queue": snapshot(), "resumed": True}
    if operation == "reorder":
        lane = execution_reorder_job(
            job_id,
            direction=str(direction or "").strip() or None,
            position=position,
        )
        return {
            "queue": {
                "paused": bool(lane.get("paused")),
                "pauseReason": str(lane.get("pauseReason") or ""),
                "activeJobId": str(lane.get("activeJobId") or ""),
                "jobs": [
                    _job_view(job)
                    for job in lane.get("jobs", [])
                    if job.get("status") not in {"completed", "failed", "cancelled", "stopped", "interrupted"}
                ],
            }
        }
    raise ValueError("Unsupported inference queue action: " + operation)
