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
