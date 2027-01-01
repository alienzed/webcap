import copy
from contextlib import nullcontext
import json
import os
import logging
import threading
import time

from .execution_queue import (
    discard_persisted_lane as execution_discard_persisted_lane,
    ephemeral_lane as execution_ephemeral_lane,
    resource_owner as execution_resource_owner,
    transient_receipt as execution_transient_receipt,
)


EXECUTION_LANE = "llm"
GPU_RESERVATION_OWNER = EXECUTION_LANE
_execution_queue = execution_ephemeral_lane(EXECUTION_LANE)

def _require_llm_lane(lane_name):
    if str(lane_name or "").strip() != EXECUTION_LANE:
        raise ValueError("LLM execution lane is required.")


execution_clear_lane = _execution_queue.clear
execution_consume_terminal_job = _execution_queue.consume_terminal_job
execution_cancel_or_stop = _execution_queue.cancel_or_stop


def execution_claim_next(lane_name, runnable_backlog_ids=None, expected_job_id=""):
    _require_llm_lane(lane_name)
    if runnable_backlog_ids:
        raise ValueError("LLM execution does not support a backlog.")
    return _execution_queue.claim_next(expected_job_id=expected_job_id)


def execution_enqueue(lane_name, payload, metadata=None, job_id=None, initial_status="queued"):
    _require_llm_lane(lane_name)
    return _execution_queue.enqueue(
        payload,
        metadata=metadata,
        job_id=job_id,
        initial_status=initial_status,
    )


execution_finish_job_transient = _execution_queue.finish_job_transient
execution_get_job = _execution_queue.get_job


def execution_lane_snapshot(lane_name, include_terminal=True):
    _require_llm_lane(lane_name)
    return _execution_queue.lane_snapshot(include_terminal=include_terminal)


execution_mark_running = _execution_queue.mark_running
execution_reset_unfinished = _execution_queue.reset_unfinished



_dispatch_lock = threading.Lock()
_enqueue_lock = threading.Lock()
_reconcile_lock = threading.Lock()
_startup_reconciled = False
_monitor_lock = threading.Lock()
_monitor_thread = None
_revision_progress = {}
_revision_progress_lock = threading.Lock()
_logger = logging.getLogger(__name__)


def _redact_diagnostic_value(value):
    if isinstance(value, dict):
        return {key: _redact_diagnostic_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_redact_diagnostic_value(item) for item in value]
    if isinstance(value, str) and value.startswith("data:image/"):
        header = value.split(",", 1)[0]
        return header + ",<embedded image omitted; {} chars>".format(len(value))
    return value


def _diagnostic_contract_json(contract):
    return json.dumps(_redact_diagnostic_value(contract), indent=2, ensure_ascii=False)


def _reserve_gpu():
    from .training_runner import reserve_gpu_for_external_work
    return reserve_gpu_for_external_work(GPU_RESERVATION_OWNER)


def _release_gpu():
    from .training_runner import release_gpu_for_external_work
    release_gpu_for_external_work(GPU_RESERVATION_OWNER)


def _job_model_id(job):
    if not isinstance(job, dict):
        return ""
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    return str(metadata.get("modelId") or job.get("modelId") or "").strip()


def local_gpu_work_runnable():
    """Return whether the current FIFO head needs the local GPU."""
    _ensure_execution_reconciled()
    current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    if current.get("activeJobId"):
        return False
    queued = [job for job in current.get("jobs", []) if str(job.get("status") or "") == "queued"]
    if not queued:
        return False
    from .storyboard_llm_runtime import uses_local_gpu
    return uses_local_gpu(_job_model_id(queued[0]))


def _job_view(job):
    if not isinstance(job, dict):
        return None
    metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
    result = job.get("result") if isinstance(job.get("result"), dict) else {}
    with _revision_progress_lock:
        revision = dict(_revision_progress.get(str(job.get("id") or ""), {}))
    return {
        "revisionProgress": revision,
        "jobId": str(job.get("id") or ""),
        "client": str(metadata.get("client") or ""),
        "label": str(metadata.get("label") or ""),
        "operation": str(metadata.get("operation") or ""),
        "modelId": str(metadata.get("modelId") or ""),
        "modelLabel": str(metadata.get("modelLabel") or ""),
        "storyId": str(metadata.get("storyId") or ""),
        "storyTitle": str(metadata.get("storyTitle") or ""),
        "sceneId": str(metadata.get("sceneId") or ""),
        "sceneNumber": int(metadata.get("sceneNumber") or 0),
        "sceneTitle": str(metadata.get("sceneTitle") or ""),
        **({"folder": str(metadata["folder"]), "source": str(metadata["source"])}
           if metadata.get("folder") and metadata.get("source") else {}),
        "status": str(job.get("status") or ""),
        "queuePosition": int(job.get("queuePosition") or 0),
        "createdAt": job.get("createdAt"),
        "startedAt": job.get("startedAt"),
        "finishedAt": job.get("finishedAt"),
        "result": copy.deepcopy(result),
        "error": str(job.get("error") or ""),
    }


def _ensure_execution_reconciled():
    global _startup_reconciled
    if _startup_reconciled:
        return
    with _reconcile_lock:
        if _startup_reconciled:
            return
        # LLM requests are session work, not durable history or restartable
        # backlog. Successfully applied Story/prompt state already lives in its
        # real store; everything else is intentionally forgotten on restart.
        execution_discard_persisted_lane(EXECUTION_LANE)
        execution_clear_lane()
        _startup_reconciled = True


def reconcile_startup():
    _ensure_execution_reconciled()
    _ensure_monitor_started()


def _client_result(client, context, llm_result, job_id="", frozen_contract=None):
    if client in {"chat", "caption"}:
        if client == "caption" and context.get("testAutoVl") is True:
            if str((frozen_contract or {}).get("operation") or "") != "vision_question":
                raise ValueError("Automatic Test VL requires a vision_question job.")
            from .epoch_test_bench import complete_test_auto_vl
            seconds = llm_result.get("requestSeconds")
            elapsed_ms = int(float(seconds) * 1000) if isinstance(seconds, (int, float)) else 0
            complete_test_auto_vl(context, llm_result["text"], elapsed_ms)
        result = {
            "text": llm_result["text"],
            "reasoning": llm_result.get("reasoning", ""),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
            "contextSize": llm_result.get("contextSize"),
            "requestSeconds": llm_result.get("requestSeconds"),
            **({"editorial": llm_result["editorial"]} if "editorial" in llm_result else {}),
        }
        operation = str((frozen_contract or {}).get("operation") or "").strip()
        if client == "caption" and operation == "caption_vision_validate":
            from .caption_vision import normalize_caption_vision_result
            result["vision"] = normalize_caption_vision_result(
                llm_result["text"],
                context.get("visionGroups"),
                caption_text=context.get("visionCaption") or "",
            )
        if client == "caption" and operation == "vision_caption_extras":
            from .caption_vision import normalize_vision_caption_extras_result
            result["visionExtras"] = normalize_vision_caption_extras_result(llm_result["text"])
        if client == "caption" and operation == "vision_schema_sight":
            from .vision_schema_assist import normalize_vision_schema_sight_result
            raw_text = llm_result["text"]
            finish_reason = str(llm_result.get("finishReason") or "").lower()
            if finish_reason in {"length", "max_tokens"}:
                raw_text = raw_text.split("\n\n[Output truncated by model/runtime token or context limit.]", 1)[0]
                result["structureWarning"] = "Output truncated by model/runtime limit."
            try:
                result["sight"] = normalize_vision_schema_sight_result(raw_text)
            except ValueError as exc:
                result["sight"] = None
                result["structureWarning"] = (result.get("structureWarning", "") + " " + str(exc)).strip()
        if client == "caption" and operation == "vision_vocabulary_sight":
            from .vision_schema_assist import normalize_vision_vocabulary_sight_result
            try:
                result["vocabularySight"] = normalize_vision_vocabulary_sight_result(
                    llm_result["text"],
                    context.get("existingGroups"),
                )
            except ValueError as exc:
                result["vocabularySight"] = None
                result["structureWarning"] = str(exc)
        return result

    if client == "generate" and str((frozen_contract or {}).get("operation") or "") == "lora_plan":
        from .lora_director_plan import validate_plan
        import json
        raw = llm_result.get("data")
        if not isinstance(raw, dict):
            raw = json.loads(llm_result.get("text") or "{}")
        return {
            "proposal": validate_plan(
                raw, (frozen_contract or {}).get("catalogue") or [],
                (frozen_contract or {}).get("scenes") or [],
            ),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if client == "generate":
        return {
            "result": llm_result["text"],
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if client == "qa":
        operation = str((frozen_contract or {}).get("operation") or "").strip()
        if operation == "qa_curate_caption":
            from .qa_curation import normalize_caption_curation_result
            rejected = []
            observations = normalize_caption_curation_result(
                llm_result.get("data"),
                (frozen_contract or {}).get("caption_sources") or {},
                rejected,
            )
            return {
                "captionObservations": observations,
                "captionObservationWarnings": rejected,
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
            }
        if operation == "qa_curate_set":
            from .qa_curation import normalize_curation_result
            return {
                "analysis": normalize_curation_result(
                    llm_result.get("data"),
                    (frozen_contract or {}).get("concept_ids") or [],
                ),
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
            }
        if operation == "qa_set_review":
            from .qa_llm_contract import normalize_set_review_result
            return {
                "analysis": normalize_set_review_result(
                    llm_result.get("data"), allowed_files=(frozen_contract or {}).get("source_files") or [],
                ),
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
            }
        if operation != "qa_deep_scan":
            raise RuntimeError("Unsupported QA LLM operation: " + (operation or "empty"))
        from .qa_llm_contract import normalize_result
        return {
            "analysis": normalize_result(
                llm_result.get("data"),
                allowed_files=(frozen_contract or {}).get("source_files") or [],
                captions_by_file=context.get("captionsByFile") or {},
                recheck=bool((frozen_contract or {}).get("recheck")),
                investigate=bool((frozen_contract or {}).get("investigate")),
            ),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if client == "schema":
        operation = str((frozen_contract or {}).get("operation") or "").strip()
        if operation == "vision_schema_suggest":
            from .vision_schema_contract import normalize_result
            return {
                "schema": normalize_result(
                    llm_result.get("data"),
                    sight_evidence=(frozen_contract or {}).get("sight_evidence") or [],
                    existing_groups=(frozen_contract or {}).get("existing_groups") or [],
                ),
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
                "requestSeconds": llm_result.get("requestSeconds"),
            }
        if operation == "vision_schema_challenge":
            from .vision_schema_contract import normalize_result
            return {
                "schema": normalize_result(
                    llm_result.get("data"),
                    sight_evidence=(frozen_contract or {}).get("sight_evidence") or [],
                    existing_groups=(frozen_contract or {}).get("existing_groups") or [],
                ),
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
            }
        if operation == "vision_tag_suggest":
            from .vision_schema_contract import normalize_assignment_result
            return {
                "tagCandidates": normalize_assignment_result(
                    llm_result.get("data"),
                    existing_groups=(frozen_contract or {}).get("existing_groups") or [],
                    allowed_files=(frozen_contract or {}).get("source_files") or [],
                    current_assignments=(frozen_contract or {}).get("current_assignments") or {},
                    existing_only=bool((frozen_contract or {}).get("existing_only")),
                ),
                "model": llm_result["model"],
                "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings"),
            }
        raise RuntimeError("Unsupported Schema Assist LLM operation: " + (operation or "empty"))

    if client == "test":
        operation = str((frozen_contract or {}).get("operation") or "").strip()
        if operation == "propose_epoch_finder_plan":
            from .epoch_finder_plan import normalize_proposal
            analysis = normalize_proposal(llm_result.get("data"))
        elif operation == "analyze_caption_wildcard":
            from .test_wildcard_contract import normalize_result
            analysis = normalize_result(llm_result.get("data"))
        elif operation == "epoch_profile_enrichment":
            from .model_epoch_profile import validate_enrichment
            analysis = validate_enrichment(llm_result.get("data"))
        elif operation == "interpret_run_analytics":
            from .run_analytics import normalize_director_response
            analysis = normalize_director_response(llm_result.get("data"))
        else:
            raise RuntimeError("Unsupported Test Generations LLM operation: " + (operation or "empty"))
        return {
            "analysis": analysis,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if client != "storyboard":
        raise RuntimeError("Unsupported LLM client: " + (client or "empty"))

    story_id = str(context.get("storyId") or "").strip()
    operation = str(context.get("operation") or "").strip()
    if not story_id:
        raise RuntimeError("Storyboard LLM job is missing its Story ID.")
    if frozen_contract is None:
        raise RuntimeError("Storyboard LLM job is missing its frozen contract.")

    if operation == "summarize_scene":
        from .storyboard_store import save_scene_summary
        scene_id = context["sceneId"]
        summary = save_scene_summary(
            story_id, scene_id, frozen_contract["sourceSignature"], llm_result.get("text")
        )
        return {"storyId": story_id, "sceneId": scene_id, "summary": summary,
                "summarySourceSignature": frozen_contract["sourceSignature"],
                "model": llm_result["model"], "usage": llm_result.get("usage"),
                "timings": llm_result.get("timings")}

    if operation == "interpret_atmosphere":
        suggestion = str(llm_result.get("text") or "").strip()
        if not suggestion:
            raise ValueError("Director returned no Visual / Atmosphere proposal.")
        return {"storyId": story_id, "result": suggestion,
                "model": llm_result["model"], "finishReason": llm_result.get("finishReason"),
                "usage": llm_result.get("usage"), "timings": llm_result.get("timings")}

    if operation == "expand_concept":
        from .storyboard_store import apply_concept_expansion
        story = apply_concept_expansion(story_id, llm_result.get("text"))
        return {
            "storyId": story["id"],
            "result": story["concept"],
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "define_invariants":
        from .storyboard_store import apply_defined_invariants
        story, added_count = apply_defined_invariants(story_id, llm_result.get("data"))
        return {
            "storyId": story["id"],
            "guidelineSuggestions": {},  # Backward-compatible response; new guidelines are deprecated.
            "addedCount": added_count,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "repair_scenes":
        from .storyboard_store import apply_scene_repairs

        repair_payload = copy.deepcopy(llm_result.get("data"))
        if not isinstance(repair_payload, dict) or not isinstance(repair_payload.get("changes"), list):
            raise ValueError("Storyboard Scene repair response must contain a changes array.")

        story, changed_scene_count, changed_field_count = apply_scene_repairs(
            story_id,
            repair_payload,
            context.get("repairBase"),
            model_id=llm_result["model"],
            job_id=job_id,
        )
        return {
            "storyId": story["id"],
            "changedSceneCount": changed_scene_count,
            "changedFieldCount": changed_field_count,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "develop_story_outline":
        data = copy.deepcopy(llm_result.get("data"))
        if not isinstance(data, dict) or not isinstance(data.get("scenes"), list) or not data["scenes"]:
            raise ValueError("Storyboard Director returned an invalid Scene outline.")
        return {
            "storyId": story_id,
            "outline": data,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "develop_story_scene":
        data = copy.deepcopy(llm_result.get("data"))
        if not isinstance(data, dict) or not isinstance(data.get("scene"), dict):
            raise ValueError("Storyboard Director returned an invalid individual Scene.")
        return {
            "storyId": story_id,
            "scene": data["scene"],
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "develop_story":
        from .storyboard_generation import generation_queue
        from .storyboard_store import apply_developed_plan
        active_generation = generation_queue(story_id)
        if active_generation.get("jobs"):
            raise RuntimeError(
                "Story has pending Take generation. Stop or finish it before applying developed Scenes."
            )
        plan = copy.deepcopy(llm_result.get("data"))
        if not isinstance(plan, dict):
            raise ValueError("Storyboard Director returned an invalid Scene plan.")
        story = apply_developed_plan(
            story_id,
            plan,
            model_id=llm_result["model"],
        )
        return {
            "storyId": story["id"],
            "sceneCount": len(story.get("sceneOrder") or []),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "extend_story":
        from .storyboard_store import extend_director_story
        plan = copy.deepcopy(llm_result.get("data"))
        if not isinstance(plan, dict):
            raise ValueError("Storyboard Director returned an invalid Story extension.")
        story, added_ids = extend_director_story(story_id, plan, model_id=llm_result["model"])
        return {
            "storyId": story["id"],
            "sceneCount": len(added_ids),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "insert_scene":
        scene_id = str(context.get("sceneId") or "").strip()
        if not scene_id:
            raise RuntimeError("Storyboard Insert Scene job is missing its anchor Scene ID.")
        data = copy.deepcopy(llm_result.get("data"))
        if not isinstance(data, dict) or not isinstance(data.get("scene"), dict):
            raise ValueError("Storyboard Director Insert Scene response must contain a scene object.")
        from .storyboard_store import insert_director_scene_after
        story, scene = insert_director_scene_after(
            story_id,
            scene_id,
            data["scene"],
            model_id=llm_result["model"],
        )
        return {
            "storyId": story["id"],
            "sceneId": scene["id"],
            "insertedAfterSceneId": scene_id,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "project_deep_qa":
        data = llm_result.get("data")
        if not isinstance(data, dict) or not isinstance(data.get("findings"), list):
            raise ValueError("Project Deep QA returned an invalid findings list.")
        from .storyboard_store import save_project_deep_qa
        record = save_project_deep_qa(
            story_id, data["findings"], model_id=llm_result.get("model", ""), job_id=job_id,
            expected_signature=str(context.get("sourceSignature") or ""),
        )
        return {
            "storyId": story_id,
            "findings": record["findings"],
            "sourceSignature": record["sourceSignature"],
            "createdAt": record["createdAt"],
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "prompt_assist":
        # Return proposals only; the separate guarded apply endpoint owns mutation.
        scene_id = str(context.get("sceneId") or "").strip()
        if not scene_id:
            raise RuntimeError("Prompt Assist job is missing its Scene ID.")
        data = llm_result.get("data")
        if not isinstance(data, dict) or not isinstance(data.get("findings"), list):
            raise ValueError("Prompt Assist returned an invalid findings list.")
        from .storyboard_store import load_story
        story = load_story(story_id)
        scene = (story.get("scenes") or {}).get(scene_id)
        if not isinstance(scene, dict):
            raise FileNotFoundError("Prompt Assist target Scene no longer exists.")
        source_prompt = str(context.get("sourcePrompt") or "")
        if str(scene.get("prompt") or "") != source_prompt:
            raise RuntimeError("Scene prompt changed while Prompt Assist was running. Rerun against the current prompt.")
        findings = []
        seen_targets = set()
        for index, item in enumerate(data["findings"]):
            if not isinstance(item, dict):
                continue
            finding = {
                "id": "prompt-assist-" + str(index + 1),
                "problem": str(item.get("problem") or "").strip(),
                "location": str(item.get("location") or "").strip(),
                "suggestedFix": str(item.get("suggestedFix") or "").strip(),
                "targetText": str(item.get("targetText") or ""),
                "replacementText": str(item.get("replacementText") or ""),
            }
            target_key = finding["targetText"]
            if (all(finding[key] for key in ("problem", "location", "suggestedFix", "targetText", "replacementText"))
                    and target_key not in seen_targets
                    and source_prompt.count(target_key) == 1
                    and target_key != finding["replacementText"]):
                findings.append(finding)
                seen_targets.add(target_key)
        return {
            "storyId": story_id,
            "sceneId": scene_id,
            "sourcePrompt": source_prompt,
            "findings": findings,
            "discardedFindingCount": len(data["findings"]) - len(findings),
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation == "check_coherence":
        data = llm_result.get("data")
        if not isinstance(data, dict) or not str(data.get("prompt") or "").strip():
            raise ValueError("Check Coherence returned an empty or invalid prompt.")
        return {
            "storyId": story_id,
            "sceneId": str(context.get("sceneId") or ""),
            "result": data["prompt"],
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    if operation in {"write_prompt", "refine_prompt", "visual_direction"}:
        scene_id = str(context.get("sceneId") or "").strip()
        if not scene_id:
            raise RuntimeError("Storyboard Scene Director job is missing its Scene ID.")

        data = llm_result.get("data")
        if not isinstance(data, dict):
            raise ValueError("Storyboard Director returned invalid structured Scene prompt data.")

        if operation in {"refine_prompt", "visual_direction"} and data.get("changed") is False:
            from .storyboard_store import load_story
            story = load_story(story_id)
            scene = (story.get("scenes") or {}).get(scene_id)
            if not isinstance(scene, dict):
                raise FileNotFoundError("Scene does not exist.")
        else:
            prompt = str(data.get("prompt") or "").strip()
            if not prompt:
                raise ValueError("Storyboard Director returned an empty Scene prompt.")
            from .storyboard_store import apply_director_prompt
            duration_override = data.get("durationSeconds") if operation == "refine_prompt" else None
            story, scene = apply_director_prompt(
                story_id,
                scene_id,
                prompt,
                model_id=llm_result["model"],
                job_id=job_id,
                operation="refine_prompt" if operation == "visual_direction" else operation,
                duration_override=duration_override,
            )
        return {
            "storyId": story["id"],
            "sceneId": scene["id"],
            "result": scene["prompt"],
            "changed": data.get("changed") is not False,
            "model": llm_result["model"],
            "finishReason": llm_result.get("finishReason"),
            "usage": llm_result.get("usage"),
            "timings": llm_result.get("timings"),
        }

    raise RuntimeError("Unsupported Storyboard LLM operation: " + (operation or "empty"))


def _editorial_prompt(job_id, model_id, messages, scene, gpu_reserved, thinking):
    """Return one corrected prompt, or retain the authored prompt with a visible warning."""
    from .studio_director import editorial_messages
    from .storyboard_llm_runtime import run_freeform_chat

    if execution_get_job(job_id).get("status") == "stopping":
        return scene["prompt"], None
    evidence = {"originalPrompt": scene["prompt"]}
    try:
        request = editorial_messages(messages, scene)
        result = run_freeform_chat(
            model_id, request, gpu_reserved=bool(gpu_reserved), thinking=thinking,
            sampling_profile="studio_chat",
            response_schema={
                "type": "object", "additionalProperties": False,
                "required": ["prompt"],
                "properties": {"prompt": {"type": "string", "minLength": 1}},
            },
        )
        evidence.update(rawResponse=result.get("text"), requestSeconds=result.get("requestSeconds"))
        corrected = json.loads(result["text"])
        if (str(result.get("finishReason") or "").lower() in {"length", "max_tokens"}
                or not isinstance(corrected, dict)
                or not isinstance(corrected.get("prompt"), str)
                or not corrected["prompt"].strip()):
            raise ValueError("Editorial Pass returned no complete prompt.")
        return corrected["prompt"], evidence
    except Exception as exc:
        evidence["warning"] = "Editorial Pass failed; authored prompt retained: " + str(exc)
        _logger.warning("Studio Editorial Pass failed: %s", type(exc).__name__)
        return scene["prompt"], evidence


def _editorial_write(job_id, model_id, contract, context, result, gpu_reserved):
    """Edit each usable prompt independently; never replace titles, durations or record order."""
    try:
        draft = json.loads(result["text"])
    except (TypeError, ValueError):
        return result
    if not isinstance(draft, dict):
        return result
    records = draft.get("scenes") if isinstance(draft.get("scenes"), list) else [draft]
    evidence = []
    for index, record in enumerate(records):
        if execution_get_job(job_id).get("status") == "stopping":
            break
        if not isinstance(record, dict) or not isinstance(record.get("prompt"), str) or not record["prompt"].strip():
            continue
        scene = {key: record[key] for key in ("title", "durationSeconds", "prompt") if key in record}
        # The initial Project Scene brief and selected field scope own metadata.
        if contract["operation"] == "studio_scene_field_draft":
            required = contract["response_schema"]["required"]
            baseline = context.get("editorialScene", {})
            for key in ("title", "durationSeconds"):
                value = scene.get(key)
                usable = (isinstance(value, str) if key == "title" else
                          isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0)
                if (key not in required or not usable) and key in baseline:
                    scene[key] = baseline[key]
        duration = scene.get("durationSeconds")
        if not isinstance(duration, (int, float)) or isinstance(duration, bool) or not 0 < duration < float("inf"):
            evidence.append({"sceneIndex": index, "warning": "Editorial Pass skipped; authored Scene has no usable duration."})
            continue
        with _revision_progress_lock:
            _revision_progress[job_id] = {"phase": "Editorial Pass", "completed": index, "total": len(records)}
        record["prompt"], receipt = _editorial_prompt(
            job_id, model_id, contract["messages"], scene, gpu_reserved,
            context.get("thinking") is True,
        )
        if receipt is not None:
            evidence.append({"sceneIndex": index, **receipt})
    if not evidence:
        return result
    return {**result, "text": json.dumps(draft, ensure_ascii=False),
            "editorial": {"originalResponse": result["text"], "scenes": evidence}}


def _execute_claimed(job_id, gpu_reserved):
    stored = execution_get_job(job_id, include_payload=True)
    metadata = stored.get("metadata") if isinstance(stored.get("metadata"), dict) else {}
    payload = stored.get("payload") if isinstance(stored.get("payload"), dict) else {}
    contract = payload.get("contract") if isinstance(payload.get("contract"), dict) else None
    context = payload.get("clientContext") if isinstance(payload.get("clientContext"), dict) else {}
    model_id = str(metadata.get("modelId") or "").strip()
    client = str(metadata.get("client") or "").strip()
    if not model_id or contract is None:
        raise RuntimeError("LLM job is missing its frozen model or contract.")

    if client == "storyboard":
        metadata_story_id = str(metadata.get("storyId") or "").strip()
        context_story_id = str(context.get("storyId") or "").strip()
        metadata_scene_id = str(metadata.get("sceneId") or "").strip()
        context_scene_id = str(context.get("sceneId") or "").strip()
        metadata_operation = str(metadata.get("operation") or "").strip()
        context_operation = str(context.get("operation") or "").strip()
        contract_operation = str(contract.get("operation") or "").strip()
        if not context_story_id or metadata_story_id != context_story_id:
            raise RuntimeError("Storyboard LLM job Story identity is inconsistent.")
        if metadata_scene_id != context_scene_id:
            raise RuntimeError("Storyboard LLM job Scene identity is inconsistent.")
        if metadata_operation != context_operation or contract_operation != context_operation:
            raise RuntimeError("Storyboard LLM job operation identity is inconsistent.")

    running = execution_mark_running(job_id, details={"phase": "preparing"})
    if str(running.get("status") or "") == "stopping":
        return execution_finish_job_transient(
            job_id,
            status="stopped",
            error="LLM request stopped before execution.",
        )

    if client == "caption" and context.get("testAutoVl") is True:
        from . import config as app_config
        from .caption_vision import build_vision_question_messages, vision_media_data_url
        from .epoch_test_bench import resolve_result_media
        folder = app_config.safe_join_fs_root(str(context["testFolder"]))
        media = resolve_result_media(folder, str(context["testSession"]), str(context["testMedia"]))
        contract = dict(contract)
        contract["messages"] = build_vision_question_messages(
            str(context["testQuestion"]), vision_media_data_url(media)
        )

    sight_target = context.get("setSight")
    sight_signature = None
    if client == "caption" and contract.get("operation") == "vision_schema_sight" and sight_target:
        from .vision_schema_assist import prepare_queued_sight
        messages, sight_signature = prepare_queued_sight(sight_target)
        contract = {**contract, "messages": messages}

    if client == "storyboard" and contract.get("operation") == "summarize_scene":
        from .storyboard_store import load_story, current_scene_summary, scene_summary_signature
        story = load_story(context["storyId"])
        scene = (story.get("scenes") or {}).get(context["sceneId"])
        if not isinstance(scene, dict):
            raise FileNotFoundError("Scene does not exist.")
        if scene_summary_signature(str(scene.get("prompt") or "")) != contract["sourceSignature"]:
            raise RuntimeError("Scene prompt changed before summarization. Refresh the summary for the current prompt.")
        summary = current_scene_summary(scene)
        if summary is not None:
            with _enqueue_lock:
                if execution_get_job(job_id).get("status") == "stopping":
                    return execution_finish_job_transient(job_id, status="stopped", error="LLM request stopped.")
                return execution_finish_job_transient(job_id, status="completed", result={
                    "storyId": context["storyId"], "sceneId": context["sceneId"], "summary": summary,
                    "summarySourceSignature": contract["sourceSignature"],
                })

    from .storyboard_llm_runtime import run_contract, run_freeform_chat
    if client == "caption" and contract.get("operation") == "caption_prepare":
        from .caption_preparation import prepare_caption, publish_prepared_caption

        preparation = context["captionPreparation"]
        target, token = preparation["target"], preparation["token"]

        def cancelled():
            return execution_get_job(job_id).get("status") == "stopping"

        def publish(record):
            with _enqueue_lock:
                if not cancelled():
                    publish_prepared_caption(target, token, record)

        def run(messages):
            if cancelled():
                raise RuntimeError("Caption preparation stopped.")
            return run_freeform_chat(model_id, messages, gpu_reserved=bool(gpu_reserved))

        result = prepare_caption(target, run, cancelled, publish)
        with _enqueue_lock:
            if cancelled():
                return execution_finish_job_transient(job_id, status="stopped",
                                                      error="Caption preparation stopped.")
            return execution_finish_job_transient(job_id, status="completed", result=result or {})

    if client == "storyboard" and context.get("operation") == "first_cut_sequence":
        from .storyboard_first_cut import run_director_steps

        def apply_step(step_contract, step_operation, scene_id, instruction):
            # A stopped batch must not apply a late model response.
            with _enqueue_lock:
                if execution_get_job(job_id).get("status") == "stopping":
                    raise RuntimeError("First Cut stopped before its next Director step.")
            response = run_contract(
                model_id, step_contract, gpu_reserved=bool(gpu_reserved),
                thinking=context.get("thinking") is True,
            )
            with _enqueue_lock:
                if execution_get_job(job_id).get("status") == "stopping":
                    raise RuntimeError("First Cut stopped before applying its Director response.")
                _client_result(
                    "storyboard",
                    {
                        "storyId": context["storyId"], "sceneId": scene_id,
                        "operation": step_operation, "sourceInstruction": instruction,
                    },
                    response, job_id=job_id, frozen_contract=step_contract,
                )

        scene_count = run_director_steps(str(context.get("firstCutBatchId") or ""), apply_step)
        return execution_finish_job_transient(job_id, status="completed", result={
            "storyId": context["storyId"], "sceneCount": scene_count,
        })

    if client == "storyboard" and context.get("operation") == "develop_scenes_sequence":
        from .storyboard_store import load_story, apply_developed_plan, _mutation_lock
        from .storyboard_llm_contract import build_request
        from .storyboard_generation import generation_queue
        story_id = str(context["storyId"])
        source_revision = str(context.get("sourceUpdatedAt") or "")
        replace_existing = context.get("replaceExisting") is True
        authored = []

        def check_stopped():
            if execution_get_job(job_id).get("status") == "stopping":
                raise InterruptedError("Develop Scenes stopped; existing Scenes were left unchanged.")

        try:
            check_stopped()
            story = load_story(story_id)
            if str(story.get("updatedAt") or "") != source_revision:
                raise RuntimeError("Story inputs changed before individual Scene development started.")
            outline_contract = build_request(story, "", "develop_story_outline")
            outline_result = run_contract(
                model_id, outline_contract, gpu_reserved=bool(gpu_reserved),
                thinking=context.get("thinking") is True,
            )
            check_stopped()
            outline_data = _client_result(
                "storyboard", {"storyId": story_id, "operation": "develop_story_outline"},
                outline_result, job_id=job_id, frozen_contract=outline_contract,
            )
            outline = outline_data["outline"]
            total = len(outline["scenes"])
            for index in range(total):
                check_stopped()
                with _revision_progress_lock:
                    _revision_progress[job_id] = {
                        "phase": "Developing Scenes", "completed": len(authored), "total": total,
                    }
                scene_contract = build_request(
                    story, "", "develop_story_scene", development={
                        "outline": outline, "sceneIndex": index,
                        "previousScene": authored[-1] if authored else None,
                    },
                )
                scene_result = run_contract(
                    model_id, scene_contract, gpu_reserved=bool(gpu_reserved),
                    thinking=context.get("thinking") is True,
                )
                check_stopped()
                scene_data = _client_result(
                    "storyboard", {"storyId": story_id, "operation": "develop_story_scene"},
                    scene_result, job_id=job_id, frozen_contract=scene_contract,
                )
                authored.append(scene_data["scene"])
            with _revision_progress_lock:
                _revision_progress[job_id] = {
                    "phase": "Applying Scenes", "completed": total, "total": total,
                }
            # Serialize the final mutation and queue completion with Stop,
            # as for individual Director responses.
            with _enqueue_lock:
                with _mutation_lock:
                    check_stopped()
                    current = load_story(story_id)
                    if str(current.get("updatedAt") or "") != source_revision:
                        raise RuntimeError("Story inputs changed during individual Scene development; the staged result was not applied.")
                    if current.get("sceneOrder") and not replace_existing:
                        raise RuntimeError("Story now has Scenes; the staged result was not applied.")
                    if generation_queue(story_id).get("jobs"):
                        raise RuntimeError("Story has pending Take generation; the staged result was not applied.")
                    updated = apply_developed_plan(story_id, {"scenes": authored}, model_id=model_id)
                    return execution_finish_job_transient(job_id, status="completed", result={
                        "storyId": story_id, "sceneCount": len(updated.get("sceneOrder") or []),
                        "model": model_id,
                    })
        except InterruptedError as exc:
            return execution_finish_job_transient(job_id, status="stopped", error=str(exc))
        except Exception as exc:
            raise RuntimeError("Develop Scenes failed after " + str(len(authored)) +
                               " of " + str(len(outline["scenes"]) if "outline" in locals() else 0) +
                               " Scenes; existing Scenes were left unchanged: " + str(exc)) from exc
        finally:
            with _revision_progress_lock:
                _revision_progress.pop(job_id, None)

    if client == "storyboard" and context.get("operation") == "check_coherence_sequence":
        from .storyboard_store import load_story
        from .storyboard_llm_contract import build_request
        scene_ids = list(context.get("sceneIds") or [])
        reviewed = []
        errors = []
        with _revision_progress_lock:
            _revision_progress[job_id] = {
                "completed": 0, "total": len(scene_ids), "phase": "Checking Coherence",
            }
        try:
            for scene_id in scene_ids:
                with _enqueue_lock:
                    if execution_get_job(job_id).get("status") == "stopping":
                        return execution_finish_job_transient(
                            job_id, status="stopped",
                            error="Check Coherence stopped after " + str(len(reviewed)) + " Scenes.",
                        )
                try:
                    story = load_story(str(context.get("storyId") or ""))
                    scene = (story.get("scenes") or {}).get(scene_id)
                    if not isinstance(scene, dict):
                        raise FileNotFoundError("Scene no longer exists.")
                    original = str(scene.get("prompt") or "")
                    if not original.strip():
                        raise ValueError("No saved H3 Prompt to check.")
                    scene_contract = build_request(story, scene_id, "check_coherence")
                    result = run_contract(
                        model_id, scene_contract, gpu_reserved=bool(gpu_reserved),
                        thinking=context.get("thinking") is True,
                    )
                    with _enqueue_lock:
                        if execution_get_job(job_id).get("status") == "stopping":
                            return execution_finish_job_transient(
                                job_id, status="stopped",
                                error="Check Coherence stopped after " + str(len(reviewed)) + " Scenes.",
                            )
                    data = result.get("data")
                    if not isinstance(data, dict) or not str(data.get("prompt") or "").strip():
                        raise ValueError("Director returned an empty or invalid coherence prompt.")
                    reviewed.append({
                        "sceneId": scene_id,
                        "title": str(scene.get("title") or ""),
                        "originalPrompt": original,
                        "prompt": str(data["prompt"]),
                    })
                except Exception as exc:
                    # A broken Scene or model response must not discard the
                    # successful independent reviews of other Scenes.
                    errors.append({"sceneId": scene_id, "error": str(exc)})
                    _logger.exception("Check Coherence failed for Scene %s", scene_id)
                with _revision_progress_lock:
                    _revision_progress[job_id] = {
                        "completed": len(reviewed) + len(errors), "total": len(scene_ids),
                        "phase": "Checking Coherence",
                    }
        finally:
            with _revision_progress_lock:
                _revision_progress.pop(job_id, None)
        return execution_finish_job_transient(job_id, status="completed", result={
            "storyId": context["storyId"], "scenes": reviewed, "errors": errors,
            "reviewedSceneCount": len(reviewed),
            "changedSceneCount": sum(
                entry["originalPrompt"].strip() != entry["prompt"].strip()
                for entry in reviewed
            ),
        })

    if client == "storyboard" and context.get("operation") == "revise_scenes_sequence":
        from .storyboard_store import load_story
        from .storyboard_llm_contract import build_request
        scene_ids = list(context.get("sceneIds") or [])
        instruction = str(context.get("sourceInstruction") or "")
        completed = 0
        succeeded_scene_ids = []
        succeeded_scenes = []
        changed_scene_ids = []
        failures = []
        editorial_warnings = []
        editorial_evidence = []
        with _revision_progress_lock:
            _revision_progress[job_id] = {"completed": 0, "total": len(scene_ids), "phase": "Revising Scenes"}
        try:
            for scene_id in scene_ids:
                with _enqueue_lock:
                    if execution_get_job(job_id).get("status") == "stopping":
                        return execution_finish_job_transient(job_id, status="stopped",
                            error="Visual Direction stopped after " + str(completed) + " of " + str(len(scene_ids)) + " Scenes.",
                            result={
                                "storyId": context["storyId"],
                                "revisedSceneCount": len(changed_scene_ids),
                                "completedSceneCount": len(succeeded_scene_ids),
                                "succeededSceneIds": succeeded_scene_ids,
                                "succeededScenes": succeeded_scenes,
                                "changedSceneIds": changed_scene_ids,
                                "failedScenes": failures,
                                "editorialWarnings": editorial_warnings,
                                "editorialEvidence": editorial_evidence,
                                "stopped": True,
                            })
                with _revision_progress_lock:
                    _revision_progress[job_id] = {
                        "completed": completed, "total": len(scene_ids),
                        "phase": "Revising Scenes", "sceneId": scene_id,
                    }
                try:
                    story = load_story(str(context.get("storyId") or ""))
                    scene = (story.get("scenes") or {}).get(scene_id)
                    if not isinstance(scene, dict):
                        raise FileNotFoundError("Scene does not exist.")
                    pass_type = str(context.get("passType") or "standard")
                    scene_operation = "visual_direction" if pass_type == "visual_direction" else "refine_prompt"
                    scene_contract = build_request(
                        story, scene_id, scene_operation, instruction=instruction,
                        continuity_context=context.get("continuityContext") is True,
                    )
                    result = run_contract(model_id, scene_contract, gpu_reserved=bool(gpu_reserved), thinking=context.get("thinking") is True)
                    data = result.get("data")
                    if context.get("editorialPass") is True and isinstance(data, dict):
                        candidate = scene.get("prompt") if data.get("changed") is False else data.get("prompt")
                        if isinstance(candidate, str) and candidate.strip():
                            with _revision_progress_lock:
                                _revision_progress[job_id] = {
                                    "completed": completed, "total": len(scene_ids),
                                    "phase": "Editorial Pass", "sceneId": scene_id,
                                }
                            duration = (data.get("durationSeconds") if scene_operation == "refine_prompt"
                                        and data.get("changed") is not False else None)
                            corrected, receipt = _editorial_prompt(
                                job_id, model_id, [{"role": "user", "content": scene_contract["prompt"]}],
                                {"title": scene.get("title"), "durationSeconds": duration or scene.get("durationSeconds"),
                                 "prompt": candidate, "projectOverview": story.get("concept")},
                                gpu_reserved, context.get("thinking") is True,
                            )
                            if receipt:
                                editorial_evidence.append({"sceneId": scene_id, **receipt})
                            if receipt and receipt.get("warning"):
                                editorial_warnings.append({"sceneId": scene_id, "title": scene.get("title") or scene_id,
                                                           "warning": receipt["warning"]})
                            if corrected != candidate:
                                revised_data = {**data, "prompt": corrected, "changed": True}
                                if data.get("changed") is False:
                                    revised_data.pop("durationSeconds", None)
                                result = {**result, "data": revised_data}
                    with _enqueue_lock:
                        if execution_get_job(job_id).get("status") == "stopping":
                            return execution_finish_job_transient(job_id, status="stopped",
                                error="Visual Direction stopped after " + str(completed) + " of " + str(len(scene_ids)) + " Scenes.",
                                result={
                                    "storyId": context["storyId"],
                                    "revisedSceneCount": len(changed_scene_ids),
                                    "completedSceneCount": len(succeeded_scene_ids),
                                    "succeededSceneIds": succeeded_scene_ids,
                                    "succeededScenes": succeeded_scenes,
                                    "changedSceneIds": changed_scene_ids,
                                    "failedScenes": failures,
                                    "editorialWarnings": editorial_warnings,
                                    "editorialEvidence": editorial_evidence,
                                    "stopped": True,
                                })
                        applied = _client_result("storyboard", {
                            "storyId": context["storyId"], "sceneId": scene_id,
                            "operation": scene_operation, "sourceInstruction": instruction,
                        }, result, job_id=job_id, frozen_contract=scene_contract)
                    succeeded_scene_ids.append(scene_id)
                    succeeded_scenes.append({
                        "sceneId": scene_id,
                        "title": str(scene.get("title") or scene_id),
                        "changed": applied.get("changed") is True,
                    })
                    if applied.get("changed") is True:
                        changed_scene_ids.append(scene_id)
                    completed += 1
                except Exception as exc:
                    story = load_story(str(context.get("storyId") or ""))
                    scene = (story.get("scenes") or {}).get(scene_id, {})
                    failures.append({
                        "sceneId": scene_id,
                        "title": str(scene.get("title") or scene_id),
                        "error": str(exc),
                    })
                    completed += 1
                with _revision_progress_lock:
                    _revision_progress[job_id] = {
                        "completed": completed, "total": len(scene_ids),
                        "phase": "Revising Scenes", "sceneId": scene_id,
                        "failed": len(failures),
                    }
        finally:
            with _revision_progress_lock:
                _revision_progress.pop(job_id, None)
        generated = 0
        if context.get("generateFreshTakes") is True and changed_scene_ids:
            from .storyboard_generation import start_generation
            # Only successfully revised Scenes receive Takes. The handoff is server-owned.
            with _revision_progress_lock:
                _revision_progress[job_id] = {"completed": completed, "total": len(scene_ids), "phase": "Queuing fresh Takes"}
            for scene_id in changed_scene_ids:
                try:
                    start_generation(str(context["storyId"]), scene_id)
                    generated += 1
                except Exception as exc:
                    story = load_story(str(context.get("storyId") or ""))
                    scene = (story.get("scenes") or {}).get(scene_id, {})
                    failures.append({
                        "sceneId": scene_id,
                        "title": str(scene.get("title") or scene_id),
                        "error": "Prompt saved, but fresh Take could not be queued: " + str(exc),
                        "stage": "take_generation",
                    })
            with _revision_progress_lock:
                _revision_progress.pop(job_id, None)
        all_failed = bool(scene_ids) and not succeeded_scene_ids
        return execution_finish_job_transient(
            job_id, status="failed" if all_failed else "completed",
            error=("All " + str(len(scene_ids)) + " Scene revisions failed: " +
                   "; ".join(str(item.get("title") or item.get("sceneId")) + ": " + str(item.get("error"))
                             for item in failures)) if all_failed else None,
            result={
            "storyId": context["storyId"],
            "revisedSceneCount": len(changed_scene_ids),
            "completedSceneCount": len(succeeded_scene_ids),
            "succeededSceneIds": succeeded_scene_ids,
            "succeededScenes": succeeded_scenes,
            "changedSceneIds": changed_scene_ids,
            "failedScenes": failures,
            "freshTakesQueued": generated,
            "requestedSceneCount": len(scene_ids),
            **({"editorialWarnings": editorial_warnings, "editorialEvidence": editorial_evidence}
               if context.get("editorialPass") is True else {}),
        })
    try:
        if client in {"chat", "caption"}:
            overrides = context.get("runtimeOverrides") if isinstance(context.get("runtimeOverrides"), dict) else {}
            chat_kwargs = {"gpu_reserved": bool(gpu_reserved)}
            if context.get("assessmentEvidence"):
                chat_kwargs["assessment_evidence"] = True
            if context.get("thinking") is True:
                chat_kwargs["thinking"] = True
            if "maxTokens" in overrides:
                chat_kwargs["max_tokens"] = overrides["maxTokens"]
            if "contextSize" in overrides:
                chat_kwargs["context_size"] = overrides["contextSize"]
            # Director's structured operations already carry a server-defined
            # JSON schema in their contract; forward it instead of treating
            # their responses as free-form chat.
            if client == "chat" and contract.get("response_schema") is not None:
                chat_kwargs["response_schema"] = contract["response_schema"]
            messages = contract.get("messages")
            caption_operation = str(contract.get("operation") or "").strip()
            if client == "chat" and caption_operation == "studio_chat":
                # Explicit Studio conversation sampling; other chat and Write paths retain their own settings.
                chat_kwargs["sampling_profile"] = "studio_chat"
            if client == "caption" and (
                caption_operation == "vision_image_caption"
                or (caption_operation == "vision_question" and context.get("vlUserQuestion") is True)
            ):
                # Only interactive Ask VL and Describe with VL bypass Director's
                # default output cap; automated VL comparisons keep their settings.
                chat_kwargs["use_configured_max_tokens"] = False
            if client == "caption" and caption_operation in {"caption_vision_validate", "vision_image_caption", "vision_caption_extras", "vision_question", "vision_schema_sight", "vision_vocabulary_sight"}:
                from .storyboard_llm_runtime import prepare_caption_vision_messages
                chat_kwargs["allow_image_data_urls"] = True
                messages = prepare_caption_vision_messages(model_id, messages)
                if caption_operation == "caption_vision_validate":
                    from .caption_vision import CAPTION_VISION_RESPONSE_SCHEMA
                    chat_kwargs["response_schema"] = CAPTION_VISION_RESPONSE_SCHEMA
                elif caption_operation == "vision_caption_extras":
                    from .caption_vision import VISION_CAPTION_EXTRAS_RESPONSE_SCHEMA
                    chat_kwargs["response_schema"] = VISION_CAPTION_EXTRAS_RESPONSE_SCHEMA
                elif caption_operation == "vision_schema_sight":
                    from .vision_schema_assist import VISION_SCHEMA_SIGHT_RESPONSE_SCHEMA
                    chat_kwargs["response_schema"] = VISION_SCHEMA_SIGHT_RESPONSE_SCHEMA
                elif caption_operation == "vision_vocabulary_sight":
                    from .vision_schema_assist import VISION_VOCABULARY_SIGHT_RESPONSE_SCHEMA
                    chat_kwargs["response_schema"] = VISION_VOCABULARY_SIGHT_RESPONSE_SCHEMA
            llm_result = run_freeform_chat(
                model_id,
                messages,
                **chat_kwargs,
            )
        else:
            llm_result = run_contract(model_id, contract, gpu_reserved=bool(gpu_reserved), thinking=context.get("thinking") is True if client == "storyboard" else None)
    except Exception as exc:
        # Full failure detail remains in the transient job receipt / live Console.
        # Never persist contract content or exception text in server logs.
        _logger.error("LLM model stage failed: client=%s operation=%s error_type=%s",
                      client, str(contract.get("operation") or ""), type(exc).__name__)
        raise RuntimeError(
            "Director/model stage failed before WebCap ingest: " + str(exc)
        ) from exc

    if client == "chat" and context.get("editorialPass") is True:
        try:
            llm_result = _editorial_write(job_id, model_id, contract, context, llm_result, gpu_reserved)
        finally:
            with _revision_progress_lock:
                _revision_progress.pop(job_id, None)

    # Sight shares the media lock with potentially lengthy supporting analysis.
    # Wait for that lock before entering the existing cancellation/ingest boundary.
    ingest_lock = nullcontext()
    if sight_signature is not None:
        from .media import _media_metadata_lock
        ingest_lock = _media_metadata_lock

    # Enqueue, reset, and final result application share one ordering boundary.
    # If reset wins this lock, the result is discarded. If apply wins it, the
    # completed mutation is authoritative before reset begins.
    with ingest_lock, _enqueue_lock:
        current = execution_get_job(job_id)
        if str(current.get("status") or "") == "stopping":
            return execution_finish_job_transient(
                job_id,
                status="stopped",
                error="LLM request stopped.",
            )

        try:
            result = _client_result(client, context, llm_result, job_id=job_id, frozen_contract=contract)
            if sight_signature is not None:
                from .vision_schema_assist import complete_queued_sight
                complete_queued_sight(sight_target, model_id, result, sight_signature)
        except Exception as exc:
            # Keep the original error in the transient job receipt, not on disk.
            _logger.error("LLM ingest failed: client=%s operation=%s error_type=%s",
                          client, str(contract.get("operation") or ""), type(exc).__name__)
            # The model did finish. Keep its output available in the memory-only
            # terminal receipt even when it cannot be safely applied to Set state.
            # Do not turn an invalid structured result into an automatic mutation.
            return execution_finish_job_transient(
                job_id,
                status="failed",
                error="WebCap ingest failed after a successful model response: " + str(exc),
                result={
                    "rawText": str(llm_result.get("text") or ""),
                    "model": str(llm_result.get("model") or model_id),
                    "finishReason": llm_result.get("finishReason"),
                    "usage": llm_result.get("usage"),
                    "structureWarning": "Model output was retained but could not be applied.",
                },
            )

        return execution_finish_job_transient(job_id, status="completed", result=result)


def _advance_queue():
    _ensure_execution_reconciled()
    with _dispatch_lock:
        snapshot = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
        if snapshot.get("activeJobId"):
            return None
        if snapshot.get("paused"):
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        queued = [job for job in snapshot.get("jobs", []) if job.get("status") == "queued"]
        if not queued:
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        from .storyboard_llm_runtime import uses_local_gpu
        next_job = queued[0]
        next_model_id = _job_model_id(next_job)
        local_gpu = uses_local_gpu(next_model_id)
        owner = execution_resource_owner()
        if local_gpu:
            if owner and owner != GPU_RESERVATION_OWNER:
                return None
            if not owner:
                if not _reserve_gpu():
                    return None
        elif owner == GPU_RESERVATION_OWNER:
            # Runtime mode may have changed while this lane retained ownership
            # for another queued local job. Remote work does not need the GPU.
            _release_gpu()

        try:
            if local_gpu:
                from .gpu_prep import prepare_gpu_for
                if not prepare_gpu_for(GPU_RESERVATION_OWNER):
                    _release_gpu()
                    return None
            from .storyboard_llm_runtime import clear_stop_request
            clear_stop_request()
            claimed = execution_claim_next(
                EXECUTION_LANE,
                expected_job_id=str(next_job.get("id") or ""),
            )
        except Exception:
            if local_gpu and execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            raise
        if claimed is None:
            if local_gpu and execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
            return None

        job_id = str(claimed.get("id") or "")
        release_gpu = local_gpu
        terminal = None
        try:
            terminal = _execute_claimed(job_id, gpu_reserved=local_gpu)
        except Exception as exc:
            current = execution_get_job(job_id)
            current_status = str(current.get("status") or "")
            if current_status == "stopping":
                terminal = execution_finish_job_transient(
                    job_id,
                    status="stopped",
                    error="LLM request stopped.",
                )
            elif current_status in {"starting", "running"}:
                terminal = execution_finish_job_transient(
                    job_id,
                    status="failed",
                    error=str(exc),
                )
            _logger.error("Queued LLM job failed: error_type=%s", type(exc).__name__)
        finally:
            if local_gpu and release_gpu:
                current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
                keep_gpu = (
                    not current.get("paused")
                    and any(
                        str(job.get("status") or "") == "queued"
                        and uses_local_gpu(_job_model_id(job))
                        for job in current.get("jobs", [])
                    )
                )
                if keep_gpu and execution_resource_owner() == GPU_RESERVATION_OWNER:
                    release_gpu = False
            if release_gpu:
                _release_gpu()

        if terminal is None:
            raise RuntimeError("LLM job ended without a terminal execution receipt.")
        return _job_view(terminal)


def _monitor_has_work():
    snapshot = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    if snapshot.get("activeJobId"):
        return True
    if snapshot.get("paused"):
        return False
    if any(str(job.get("status") or "") == "queued" for job in snapshot.get("jobs", [])):
        return True
    return False


def _monitor_loop():
    global _monitor_thread
    while True:
        try:
            _advance_queue()
        except Exception as exc:
            _logger.error("LLM queue monitor failed: error_type=%s", type(exc).__name__)

        with _monitor_lock:
            if not _monitor_has_work():
                _monitor_thread = None
                return
        time.sleep(1)


def _ensure_monitor_started():
    global _monitor_thread
    with _monitor_lock:
        if _monitor_thread and _monitor_thread.is_alive():
            return
        _monitor_thread = threading.Thread(
            target=_monitor_loop,
            name="webcap-llm-queue",
            daemon=True,
        )
        _monitor_thread.start()


def _storyboard_target(context, operation):
    story_id = str((context or {}).get("storyId") or "").strip()
    scene_id = str((context or {}).get("sceneId") or "").strip()
    operation = str(operation or "").strip()
    if not story_id:
        return None
    if operation in {"interpret_atmosphere", "expand_concept", "define_invariants"}:
        return {"kind": "concept", "storyId": story_id, "sceneId": ""}
    if operation in {"develop_story", "develop_story_outline", "develop_story_scene", "develop_scenes_sequence", "insert_scene", "extend_story"}:
        return {"kind": "scenes", "storyId": story_id, "sceneId": ""}
    if operation == "first_cut_sequence":
        return {"kind": "first-cut", "storyId": story_id, "sceneId": ""}
    # Keep new QA operations visible to the same backend conflict checks as existing Director work.
    if operation in {"repair_scenes", "revise_scenes_sequence", "check_coherence_sequence", "project_deep_qa"}:
        return {"kind": "repair", "storyId": story_id, "sceneId": ""}
    if operation in {"write_prompt", "refine_prompt", "check_coherence", "prompt_assist"} and scene_id:
        return {"kind": "scene-prompt", "storyId": story_id, "sceneId": scene_id}
    return None



def storyboard_target_busy(story_id, kind, scene_id=""):
    wanted = {
        "kind": str(kind or "").strip(),
        "storyId": str(story_id or "").strip(),
        "sceneId": str(scene_id or "").strip(),
    }
    if not wanted["storyId"] or wanted["kind"] not in {"concept", "scenes", "repair", "scene-prompt"}:
        raise ValueError("Storyboard Director target is invalid.")
    current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    for job in current.get("jobs", []):
        metadata = job.get("metadata") if isinstance(job.get("metadata"), dict) else {}
        if str(metadata.get("client") or "") != "storyboard":
            continue
        existing = _storyboard_target(
            {
                "storyId": metadata.get("storyId"),
                "sceneId": metadata.get("sceneId"),
            },
            metadata.get("operation"),
        )
        if not existing or existing["storyId"] != wanted["storyId"]:
            continue
        if existing["kind"] == "first-cut":
            return True
        if existing["kind"] != wanted["kind"]:
            continue
        if wanted["kind"] != "scene-prompt" or existing["sceneId"] == wanted["sceneId"]:
            return True
    return False


def storyboard_story_busy(story_id):
    story_id = str(story_id or "").strip()
    if not story_id:
        raise ValueError("Story ID is required.")
    current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=False)
    return any(
        str((job.get("metadata") or {}).get("client") or "") == "storyboard"
        and str((job.get("metadata") or {}).get("storyId") or "") == story_id
        for job in current.get("jobs", [])
    )


def _request_diagnostic(client, contract):
    if client in {"chat", "caption"}:
        from .storyboard_llm_runtime import normalize_freeform_messages
        messages = normalize_freeform_messages(contract.get("messages"))
    else:
        prompt = str(contract.get("prompt") or "").strip()
        system_prompt = str(contract.get("system_prompt") or "").strip()
        messages = [{"role": "system", "content": system_prompt}] if system_prompt else []
        if prompt:
            messages.append({"role": "user", "content": prompt})

    diagnostic = {
        "messages": copy.deepcopy(messages),
        "messageCount": len(messages),
        "contentChars": sum(len(str(message.get("content") or "")) for message in messages),
    }
    # Inspect the exact server-supplied schema in a real Director request.
    # This exposes no additional saved creative fields and never changes inference.
    if (client == "chat" and str(contract.get("operation") or "").startswith("studio_")
            and isinstance(contract.get("response_schema"), dict)):
        diagnostic["responseSchema"] = copy.deepcopy(contract["response_schema"])
    return diagnostic


def enqueue(client, model_id, contract, context=None, label=""):
    _ensure_execution_reconciled()
    client = str(client or "").strip()
    model_id = str(model_id or "").strip()
    if client not in {"storyboard", "generate", "test", "qa", "schema", "chat", "caption"}:
        raise ValueError("Unsupported LLM client: " + (client or "empty"))
    if not model_id:
        raise ValueError("LLM model is required.")
    if not isinstance(contract, dict):
        raise ValueError("LLM contract must be an object.")

    context = copy.deepcopy(context) if isinstance(context, dict) else {}
    runtime_overrides = context.get("runtimeOverrides")
    if runtime_overrides is not None:
        if client not in {"chat", "caption"} or not isinstance(runtime_overrides, dict):
            raise ValueError("LLM runtimeOverrides are supported only for chat and caption jobs.")
        unknown_overrides = set(runtime_overrides) - {"maxTokens", "contextSize"}
        if unknown_overrides:
            raise ValueError("Unsupported LLM runtime override: " + sorted(unknown_overrides)[0])
        for field in ("maxTokens", "contextSize"):
            if field not in runtime_overrides:
                continue
            value = runtime_overrides[field]
            if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
                raise ValueError("LLM runtime override " + field + " must be a positive integer.")
        if "contextSize" in runtime_overrides and runtime_overrides["contextSize"] < 1024:
            raise ValueError("LLM runtime override contextSize must be at least 1024.")
    # Retain the durable transcript; select current artifact context for every
    # Studio operation before optional conversational compaction.
    context_trace = None
    studio_write_operations = {"studio_project_draft", "studio_brief_draft",
                               "studio_scene_field_draft", "studio_scenes_draft"}
    operation = contract.get("operation")
    if client == "chat" and operation in studio_write_operations | {"studio_chat"}:
        from .director_context import assemble_studio_context, select_studio_context
        outbound = select_studio_context(contract["messages"], operation)
        studio_context_mode = os.getenv("WEBCAP_STUDIO_CONTEXT_MODE", "chat")
        if studio_context_mode != "full" and (
                operation == "studio_chat" or studio_context_mode == "all"):
            outbound, context_trace = assemble_studio_context(outbound)
        if operation == "studio_chat" and outbound[-1]["role"] == "user":
            outbound = outbound[:-1] + [{
                **outbound[-1],
                "content": "Respond in accordance with Chat etiquette.\n\n" + outbound[-1]["content"],
            }]
            if context_trace is not None:
                context_trace["outboundChars"] = sum(len(item["content"]) for item in outbound)
        contract = {**contract, "messages": outbound}
    request_diagnostic = _request_diagnostic(client, contract)
    if context_trace is not None:
        request_diagnostic["contextAssembly"] = context_trace
    with _enqueue_lock:
        job = execution_enqueue(
            EXECUTION_LANE,
            {
                "contract": copy.deepcopy(contract),
                "clientContext": context,
            },
            metadata={
                "client": client,
                "label": str(label or "LLM"),
                "operation": str(contract.get("operation") or ""),
                "modelId": model_id,
                "modelLabel": str(context.get("modelLabel") or model_id.split("::", 1)[-1]),
                "storyId": str(context.get("storyId") or ""),
                "storyTitle": str(context.get("storyTitle") or ""),
                "sceneId": str(context.get("sceneId") or ""),
                "sceneNumber": int(context.get("sceneNumber") or 0),
                "sceneTitle": str(context.get("sceneTitle") or ""),
                **({"folder": context["setSight"]["folder"], "source": context["setSight"]["media"]}
                   if client == "caption" and contract.get("operation") == "vision_schema_sight" and context.get("setSight") else {}),
                **({"folder": context["captionPreparation"]["target"]["folder"],
                    "source": context["captionPreparation"]["target"]["media"]}
                   if client == "caption" and contract.get("operation") == "caption_prepare" else {}),
            },
        )
    _ensure_monitor_started()
    # A fast runtime may already have moved this job to its terminal receipt.
    view = job_status(job["id"])
    view["request"] = request_diagnostic
    return view


def job_status(job_id, consume=False):
    job_id = str(job_id or "").strip()
    try:
        job = execution_get_job(job_id)
        if (
            consume
            and str(job.get("status") or "") in {"completed", "failed", "cancelled", "stopped", "interrupted"}
        ):
            job = execution_consume_terminal_job(job_id)
    except FileNotFoundError:
        job = execution_transient_receipt(job_id, consume=consume)
    return _job_view(job)


def _queue_wait_state(current):
    queued = [job for job in current.get("jobs", []) if str(job.get("status") or "") == "queued"]
    if not queued:
        return {"queueDepth": 0, "waitOwner": "", "waitReason": ""}

    if current.get("paused"):
        return {
            "queueDepth": len(queued),
            "waitOwner": "paused",
            "waitReason": str(current.get("pauseReason") or "Director queue is paused."),
        }

    active_id = str(current.get("activeJobId") or "")
    if active_id:
        return {
            "queueDepth": len(queued),
            "waitOwner": "llm",
            "waitReason": "Another Director / Prompt Assistant request is running.",
        }

    from .storyboard_llm_runtime import uses_local_gpu
    next_model_id = _job_model_id(queued[0])
    if not uses_local_gpu(next_model_id):
        return {"queueDepth": len(queued), "waitOwner": "", "waitReason": ""}

    owner = str(execution_resource_owner() or "")
    if owner:
        labels = {"inference": "Inference", "training": "Training", "llm": "Director"}
        label = labels.get(owner, owner)
        return {
            "queueDepth": len(queued),
            "waitOwner": owner,
            "waitReason": label + " currently holds the shared GPU.",
        }

    from .training_runner import gpu_reservation_block_reason
    reason = str(gpu_reservation_block_reason(GPU_RESERVATION_OWNER) or "")

    if reason.startswith("Training "):
        return {
            "queueDepth": len(queued),
            "waitOwner": "training",
            "waitReason": reason,
        }
    return {"queueDepth": len(queued), "waitOwner": "", "waitReason": ""}


def recent_snapshot(limit=30):
    _ensure_execution_reconciled()
    return _execution_queue.recent_snapshot(limit=limit)


def snapshot(include_terminal=False):
    _ensure_execution_reconciled()
    current = execution_lane_snapshot(EXECUTION_LANE, include_terminal=include_terminal)
    return {
        "paused": bool(current.get("paused")),
        "pauseReason": str(current.get("pauseReason") or ""),
        "activeJobId": str(current.get("activeJobId") or ""),
        **_queue_wait_state(current),
        "jobs": [_job_view(job) for job in current.get("jobs", [])],
    }


def cancel_job(job_id):
    _ensure_execution_reconciled()
    job_id = str(job_id or "").strip()
    if not job_id:
        raise ValueError("LLM job ID is required.")
    with _enqueue_lock:
        try:
            result = execution_cancel_or_stop(job_id)
        except FileNotFoundError:
            result = execution_transient_receipt(job_id, consume=False)
        if str(result.get("status") or "") == "stopping":
            from .storyboard_llm_runtime import stop_active_request
            try:
                stop_active_request(_job_model_id(result))
            except (ValueError, RuntimeError) as exc:
                _logger.warning("LLM runtime could not be interrupted; abandoning its result: error_type=%s", type(exc).__name__)
        return {"job": _job_view(result), "queue": snapshot(include_terminal=False)}


def reset():
    from .caption_preparation import _admission_lock

    _ensure_execution_reconciled()
    with _admission_lock, _enqueue_lock:
        current = execution_reset_unfinished()
        active_id = str(current.get("activeJobId") or "")
        if active_id:
            from .storyboard_llm_runtime import stop_active_request
            active_job = next(
                (job for job in current.get("jobs", []) if str(job.get("id") or "") == active_id),
                None,
            )
            try:
                stop_active_request(_job_model_id(active_job))
            except (ValueError, RuntimeError) as exc:
                # Some externally-owned or generic remote runtimes cannot be
                # interrupted. The job remains stopping and its eventual result
                # is still discarded before client application.
                _logger.warning("LLM runtime could not be interrupted; abandoning its result: error_type=%s", type(exc).__name__)
        else:
            if execution_resource_owner() == GPU_RESERVATION_OWNER:
                _release_gpu()
        return snapshot(include_terminal=False)


def action(operation, job_id=""):
    _ensure_execution_reconciled()
    operation = str(operation or "").strip()
    if operation == "reset":
        return {"queue": reset()}
    if operation == "cancel_job":
        return cancel_job(job_id)
    raise ValueError("Unsupported LLM queue action: " + operation)
