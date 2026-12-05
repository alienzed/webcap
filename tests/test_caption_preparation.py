"""Focused contracts for Set-owned prepared captions (no live inference)."""
import pytest

from tool.server import caption_preparation as prep
from tool.server import llm_runner


@pytest.fixture
def sets(tmp_path, monkeypatch):
    for name in ("one", "two"):
        folder = tmp_path / name
        folder.mkdir()
        (folder / "same.jpg").write_bytes(b"image")
        (folder / "same.txt").write_text("Original", encoding="utf-8")
    monkeypatch.setattr(prep, "_resolve_folder", lambda folder: tmp_path / folder)
    monkeypatch.setattr(prep, "load_caption_text", lambda folder, media: {
        "caption": (tmp_path / folder / "same.txt").read_text(encoding="utf-8")
    })
    monkeypatch.setattr(prep, "_sight", lambda target: {"description": "Sight", "model": "vision"})
    monkeypatch.setattr(prep, "_perspectives", lambda target: {})
    monkeypatch.setattr(prep, "_results", {})
    return tmp_path


def item(**changes):
    return {"media": "same.jpg", "sourceCaption": "Original", "autoPrimer": "",
            "savedText": "", "visionModel": "vision",
            "request": {"model": "director", "draft": "Original", "assignments": [], "tags": []},
            **changes}


def test_queue_admission_is_scoped_and_deduplicated(sets, monkeypatch):
    events, jobs = [], {}
    monkeypatch.setattr(prep, "queue_set_sight",
                        lambda folder, model, files, groups: events.append(("sight", folder)))
    def enqueue(client, model, contract, context, label):
        job = {"jobId": str(len(jobs)), "status": "queued"}
        jobs[job["jobId"]] = job
        events.append(("caption", context["captionPreparation"]["target"]["folder"]))
        return job
    monkeypatch.setattr(llm_runner, "enqueue", enqueue)
    monkeypatch.setattr(llm_runner, "job_status", lambda job_id: jobs[job_id])
    monkeypatch.setattr(llm_runner, "cancel_job", lambda job_id: jobs[job_id].update(status="cancelled"))
    first = prep.queue_prepared_captions("one", [item()], "vision", [])
    second = prep.queue_prepared_captions("two", [item()], "vision", [])
    duplicate = prep.queue_prepared_captions("one", [item()], "vision", [])
    assert first[0]["jobId"] != second[0]["jobId"]
    assert duplicate[0]["jobId"] == first[0]["jobId"] and duplicate[0]["joined"]
    assert events == [("sight", "one"), ("caption", "one"), ("sight", "two"), ("caption", "two")]


def test_prepared_result_validates_inputs_and_does_not_write_caption(sets):
    target = prep._target("one", item())
    prep._results[target["key"]] = {"target": target, "token": "one"}
    prep.publish_prepared_caption(target, "one", {
        "ready": True, "text": "Draft", "sight": prep._sight(target), "enrichment": None
    })
    assert prep.lookup_prepared_caption("one", item())["prepared"]["text"] == "Draft"
    assert prep.lookup_prepared_caption("two", item()) == {}
    assert prep.lookup_prepared_caption("one", item(savedText="Edited draft")) == {}
    assert prep.lookup_prepared_caption("one", item(savedText="Draft"))["prepared"]["text"] == "Draft"
    assert (sets / "one" / "same.txt").read_text(encoding="utf-8") == "Original"
    (sets / "one" / "same.txt").write_text("Changed", encoding="utf-8")
    assert prep.lookup_prepared_caption("one", item()) == {}
    prep.forget_prepared_caption("one", "same.jpg")
    assert target["key"] not in prep._results


def test_enrichment_failure_keeps_caption_and_saved_draft_only_enriches(sets, monkeypatch):
    monkeypatch.setattr(prep, "caption_assist_request_messages", lambda request: dict(request))
    published, calls = [], []
    def run(request):
        calls.append(request)
        if request.get("mode") == "enrich":
            raise RuntimeError("Enrichment failed")
        return {"text": "Prepared draft"}
    target = prep._target("one", item())
    with pytest.raises(RuntimeError, match="Enrichment failed"):
        prep.prepare_caption(target, run, lambda: False, lambda record: published.append(dict(record)))
    assert len(calls) == 2
    assert published[-1]["text"] == "Prepared draft"
    assert published[-1]["enrichmentError"] == "Enrichment failed"
    assert published[-1]["ready"]
    calls.clear()
    saved = prep._target("one", item(savedText="Author draft"))
    with pytest.raises(RuntimeError, match="Enrichment failed"):
        prep.prepare_caption(saved, run, lambda: False, lambda record: published.append(dict(record)))
    assert len(calls) == 1 and calls[0]["mode"] == "enrich"
    assert published[-1]["text"] == "Author draft"


def test_late_result_does_not_replace_newer_preparation(sets):
    target = prep._target("one", item())
    prep._results[target["key"]] = {"target": target, "token": "new"}
    prep.publish_prepared_caption(target, "old", {"ready": True, "text": "Old"})
    assert "text" not in prep._results[target["key"]]


def test_speculative_owner_release_preserves_committed_and_joined_jobs(sets, monkeypatch):
    jobs, cancelled = {}, []
    monkeypatch.setattr(prep, "queue_set_sight", lambda *args: None)
    def enqueue(client, model, contract, context, label):
        job = {"jobId": str(len(jobs)), "status": "queued"}
        jobs[job["jobId"]] = job
        return job
    def cancel(job_id):
        cancelled.append(job_id)
        jobs[job_id]["status"] = "cancelled"
    monkeypatch.setattr(llm_runner, "enqueue", enqueue)
    monkeypatch.setattr(llm_runner, "job_status", lambda job_id: jobs[job_id])
    monkeypatch.setattr(llm_runner, "cancel_job", cancel)
    first = prep.queue_prepared_captions("one", [item()], "vision", [], owner="lookahead")[0]
    prep.queue_prepared_captions("one", [item()], "vision", [], owner="review")
    prep.release_preparation("lookahead")
    assert cancelled == []
    prep.release_preparation("review")
    assert cancelled == [first["jobId"]]
    second = prep.queue_prepared_captions("two", [item()], "vision", [], owner="lookahead")[0]
    joined = prep.queue_prepared_captions("two", [item()], "vision", [])[0]
    assert joined["jobId"] == second["jobId"] and joined["joined"]
    prep.release_preparation("lookahead")
    assert jobs[second["jobId"]]["status"] == "queued"


def test_retry_failed_enrichment_reuses_draft_and_current_evidence(sets, monkeypatch):
    monkeypatch.setattr(prep, "caption_assist_request_messages", lambda request: dict(request))
    monkeypatch.setattr(prep, "queue_set_sight", lambda *args: pytest.fail("Current Sight should be reused"))
    target = prep._target("one", item())
    prep._results[target["key"]] = {"target": target, "token": "old", "ready": True,
        "text": "Draft", "sight": prep._sight(target), "enrichment": None,
        "enrichmentError": "prior failure"}
    captured = []
    def enqueue(client, model, contract, context, label):
        captured.append(context["captionPreparation"]["target"])
        return {"jobId": "retry", "status": "queued"}
    monkeypatch.setattr(llm_runner, "enqueue", enqueue)
    jobs = prep.queue_prepared_captions("one", [item()], "vision", [])
    assert jobs[0]["jobId"] == "retry"
    calls = []
    def run(request):
        calls.append(request)
        return {"text": '{"suggestions":[]}'}
    result = prep.prepare_caption(captured[0], run, lambda: False, lambda record: None)
    assert len(calls) == 1 and calls[0]["mode"] == "enrich"
    assert calls[0]["draft"] == result["text"] == "Draft"
    assert result["enrichmentReady"] is True


def test_secondary_sight_change_invalidates_only_enrichment(sets, monkeypatch):
    target = prep._target("one", item())
    prep._results[target["key"]] = {"target": target, "token": "old", "ready": True,
        "text": "Draft", "sight": prep._sight(target), "enrichment": '{"suggestions":[]}',
        "perspectives": {"first": {}}, "enrichmentError": ""}
    monkeypatch.setattr(prep, "_perspectives", lambda target: {"second": {}})
    result = prep.lookup_prepared_caption("one", item())["prepared"]
    assert result["text"] == "Draft"
    assert result["enrichmentReady"] is False


def test_malformed_enrichment_is_not_ready():
    with pytest.raises(ValueError):
        prep.validate_enrichment("invalid JSON", "Caption")
    with pytest.raises(ValueError, match="applicable caption anchors"):
        prep.validate_enrichment('{"suggestions":[{"anchor":"absent","addition":" extra"}]}', "Caption")
    assert prep.validate_enrichment('{"suggestions":[]}', "Caption") == '{"suggestions":[]}'
    assert prep.validate_enrichment('{"suggestions":[{"anchor":"Caption","addition":" detail"}]}', "Caption")


def test_stopping_job_is_not_joined_by_explicit_set_preparation(sets, monkeypatch):
    jobs = {}
    monkeypatch.setattr(prep, "queue_set_sight", lambda *args: None)
    def enqueue(client, model, contract, context, label):
        job = {"jobId": str(len(jobs)), "status": "queued"}
        jobs[job["jobId"]] = job
        return job
    monkeypatch.setattr(llm_runner, "enqueue", enqueue)
    monkeypatch.setattr(llm_runner, "job_status", lambda job_id: jobs[job_id])
    monkeypatch.setattr(llm_runner, "cancel_job", lambda job_id: jobs[job_id].update(status="stopping"))
    first = prep.queue_prepared_captions("one", [item()], "vision", [], owner="lookahead")[0]
    prep.release_preparation("lookahead")
    assert jobs[first["jobId"]]["status"] == "stopping"
    second = prep.queue_prepared_captions("one", [item()], "vision", [])[0]
    assert second["jobId"] != first["jobId"] and second["status"] == "queued"


def test_lookup_observes_publication_before_terminal_receipt(sets, monkeypatch):
    target = prep._target("one", item())
    prep._results[target["key"]] = {"target": target, "token": "token", "jobId": "job"}
    def job_status(job_id):
        prep.publish_prepared_caption(target, "token", {
            "ready": True, "text": "Draft", "sight": prep._sight(target),
            "enrichment": '{"suggestions":[]}', "perspectives": {},
        })
        return {"jobId": job_id, "status": "completed"}
    monkeypatch.setattr(llm_runner, "job_status", job_status)
    result = prep.lookup_prepared_caption("one", item())["prepared"]
    assert result["text"] == "Draft" and result["enrichmentReady"]
