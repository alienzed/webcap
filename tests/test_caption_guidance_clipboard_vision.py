"""Captioning guidance and the existing Ask VL ingress; no GPU required."""
import base64
import json
from io import BytesIO

import pytest
from PIL import Image

from tool.server import caption_ops, caption_preparation


def screenshot(color):
    buffer = BytesIO()
    Image.new("RGB", (4, 4), color).save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def test_blank_guidance_preserves_existing_prompt():
    request = {"draft": "A jacket with two buttons", "model": "director"}
    assert caption_ops.caption_assist_request_messages(request) == (
        caption_ops.caption_assist_request_messages(dict(request, captionGuidance="  ", trainingFocus="Hardware"))
    )


def test_guidance_is_context_not_visual_evidence():
    request = {"draft": "A jacket with two buttons", "model": "director",
               "captionGuidance": "Describe rivet placement when visible",
               "trainingFocus": "Hardware geometry", "requiredPhrase": "myjacket"}
    messages = caption_ops.caption_assist_request_messages(request)
    prompt = messages[-1]["content"]
    payload = json.loads(prompt.split("\n\n")[-1])
    assert payload["captionGuidance"] == request["captionGuidance"]
    assert payload["trainingFocus"] == request["trainingFocus"]
    assert "do not treat guidance or training focus as visual facts" in prompt
    assert "omit the required phrase" in prompt


def test_prepared_caption_reused_only_for_matching_guidance(tmp_path, monkeypatch):
    (tmp_path / "item.png").write_bytes(b"test fixture")
    monkeypatch.setattr(caption_preparation, "_resolve_folder", lambda folder: tmp_path)
    monkeypatch.setattr(caption_preparation, "_source_current", lambda target: True)
    monkeypatch.setattr(caption_preparation, "_sight", lambda target: None)
    item = {"media": "item.png", "sourceCaption": "Original", "request": {
        "model": "director", "draft": "Original", "captionGuidance": "Describe seams",
        "trainingFocus": "Construction"}}
    target = caption_preparation._target("set", item)
    changed = caption_preparation._target("set", dict(item, request=dict(item["request"], captionGuidance="Describe rivets")))
    assert not caption_preparation._same_target(target, changed)
    calls = []
    def run(messages):
        calls.append(messages)
        return {"text": "A caption candidate"}
    result = caption_preparation.prepare_caption(target, run, lambda: False, lambda record: None)
    assert len(calls) == 1
    assert "Describe seams" in calls[0][-1]["content"]
    assert result["text"] == "A caption candidate"
    assert not (tmp_path / "item.txt").exists()


@pytest.fixture
def vision_route(monkeypatch):
    from tool.server import app as app_module
    calls = []
    monkeypatch.setattr(app_module, "list_vision_models", lambda: [{"id": "vision"}])
    def enqueue(client, model, contract, context=None, label=""):
        calls.append((client, model, contract, context, label))
        return {"jobId": "vision-job", "request": {"messages": contract["messages"]}}
    monkeypatch.setattr(app_module, "enqueue_llm", enqueue)
    return app_module.app.test_client(), calls


def test_pasted_screenshots_use_existing_vision_lane_in_order(vision_route):
    client, calls = vision_route
    images = [screenshot("red"), screenshot("blue")]
    response = client.post("/caption/vision-question", json={
        "model": "vision", "question": "Compare these details", "images": images})
    assert response.status_code == 202
    assert response.json["job"] == {"jobId": "vision-job"}
    [(lane, model, contract, context, label)] = calls
    assert (lane, model, context, label) == ("caption", "vision", {"vlUserQuestion": True}, "Ask VL")
    assert contract["operation"] == "vision_question"
    parts = contract["messages"][0]["content"]
    assert parts[0] == {"type": "text", "text": "Compare these details"}
    assert [part["image_url"]["url"] for part in parts[1:]] == images


@pytest.mark.parametrize("changes", [
    {"images": []}, {"images": ["file://secret.jpg"]},
    {"images": ["data:image/png;base64,not-a-valid-image"]},
    {"images": [screenshot("red").replace("image/png", "image/jpeg")]},
    {"images": ["data:image/svg+xml;base64,PHN2Zz4="]},
    {"question": " "}, {"model": "text-only"}, {"folder": "set", "media": "item.png"},
])
def test_invalid_clipboard_requests_never_queue(vision_route, changes):
    client, calls = vision_route
    request = {"model": "vision", "question": "What is visible?", "images": [screenshot("red")]}
    response = client.post("/caption/vision-question", json=dict(request, **changes))
    assert response.status_code == 400
    assert not calls


def test_scoped_guidance_save_survives_older_folder_snapshots(tmp_path, monkeypatch):
    from tool.server import app as app_module
    from tool.server.folder_state_store import read_folder_state, write_folder_state_atomic, write_folder_state_with_owned_drafts

    path = tmp_path / ".webcap_state.json"
    old = {"set_caption_guidance": "Previous", "stats": {"requiredPhrase": "jacket"},
           "caption_group_tags_by_media": {"item.png": {"Hardware": ["rivet"]}}}
    write_folder_state_atomic(path, old)
    monkeypatch.setattr(app_module, "_resolve_folder", lambda folder: tmp_path)
    client = app_module.app.test_client()
    response = client.post("/fs/folder_state/caption_guidance", json={"folder": "set", "guidance": "  Describe rivets  "})
    assert response.status_code == 200
    assert response.json["guidance"] == "Describe rivets"
    assert read_folder_state(path) == dict(old, set_caption_guidance="Describe rivets")
    write_folder_state_with_owned_drafts(path, old)
    assert read_folder_state(path)["set_caption_guidance"] == "Describe rivets"
    response = client.post("/fs/folder_state/caption_guidance", json={"folder": "set", "guidance": ""})
    assert response.status_code == 200
    write_folder_state_with_owned_drafts(path, old)
    assert read_folder_state(path)["set_caption_guidance"] == ""
