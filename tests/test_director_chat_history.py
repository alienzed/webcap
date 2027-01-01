"""Assistant conversations are durable, independent of Story navigation, and fail loudly."""

import json

import pytest

from tool.server import config, director_chat_history as history


def test_history_summary_exposes_project_label_without_saved_creative_material():
    chat = {"id": "chat-one", "mode": "storyboard", "title": "A deliberate title",
            "createdAt": "then", "updatedAt": "now", "revision": 1,
            "storyAccess": {"storyId": "project-one", "label": "Last Light"},
            "messages": [{"role": "user", "content": "Creative material"}]}
    summary = history._summary(chat)
    assert summary["projectTitle"] == "Last Light"
    assert summary["title"] == "A deliberate title"
    assert "messages" not in summary


@pytest.fixture
def sessions(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "app_state_root", lambda: tmp_path / "app-data" / "state")
    return tmp_path / "app-data" / "state" / "director_chats"


def test_roundtrip_persists_messages_draft_and_explicit_snapshot(sessions):
    created = history.create_chat("storyboard")
    assert created["mode"] == "storyboard"
    assert (sessions / created["id"] / "conversation.json").exists()

    saved = history.save_chat(created["id"], {
        "expectedRevision": 0,
        "title": "Brainstorming a new ending",
        "messages": [
            {"role": "user", "content": "Review these Scenes"},
            {"role": "assistant", "content": "Scene 4 feels abrupt."},
        ],
        "draft": "Let's rewrite Scene 4",
        "workshop": {"storyId": "story-1", "sceneId": "scene-4",
                     "expectedPrompt": "Original timed shots", "shots": "[Shot 1] ..."},
        "attachments": {
            "story:example": {
                "key": "story:example", "label": "Story: Test",
                "content": '{"concept":"A brief story."}',
            },
            "section:Lighting": {"label": "Lighting", "content": "Soft morning light"},
        },
    })
    assert saved["revision"] == 1
    assert history.open_chat(created["id"])["messages"][1]["content"] == "Scene 4 feels abrupt."
    assert history.open_chat(created["id"])["draft"] == "Let's rewrite Scene 4"
    assert history.open_chat(created["id"])["workshop"]["sceneId"] == "scene-4"
    assert "section:Lighting" in history.open_chat(created["id"])["attachments"]

    on_disk = json.loads((sessions / created["id"] / "conversation.json").read_text())
    assert on_disk["title"] == "Brainstorming a new ending"
    assert history.list_chats()["activeByMode"]["storyboard"] == created["id"]



def test_studio_model_response_and_prior_capture_survive_followup_and_reload(sessions):
    chat = history.create_chat("storyboard")
    prior_capture = {"field": "prompt", "sceneId": "scene-1",
                     "content": "Complete authored H3 Prompt with timed shots."}
    raw = json.dumps({
        "reply": "Here's the draft.",
        "readiness": {"checks": [], "readHints": [], "writeHint": "",
                      "writeFields": [], "sceneId": "", "capture": prior_capture},
    })
    first_messages = [
        {"role": "user", "content": "Write the H3 Prompt."},
        {"role": "assistant", "content": "Here's the draft.", "rawResponse": raw},
    ]
    first = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Scene development", "draft": "",
        "messages": first_messages,
    })
    second = history.save_chat(chat["id"], {
        "expectedRevision": first["revision"], "title": "Scene development", "draft": "",
        "messages": first_messages + [
            {"role": "user", "content": "Let's discuss an alternative."},
            {"role": "assistant", "content": "We could move the camera lower."},
        ],
        "readiness": {"checks": [], "readHints": [], "writeHint": "",
                      "writeFields": [], "sceneId": ""},
    })
    assert second["readiness"].get("capture") is None
    restored = history.open_chat(chat["id"])
    assert restored["messages"][1]["rawResponse"] == raw
    assert json.loads(restored["messages"][1]["rawResponse"])["readiness"]["capture"] == prior_capture
    assert "rawResponse" not in restored["messages"][-1]
    assert json.loads((sessions / chat["id"] / "conversation.json").read_text())["messages"][1]["rawResponse"] == raw


@pytest.mark.parametrize("message", [
    {"role": "user", "content": "A prompt", "rawResponse": "{}"},
    {"role": "assistant", "content": "A reply", "rawResponse": ""},
    {"role": "assistant", "content": "A reply", "rawResponse": 123},
])
def test_complete_response_metadata_is_assistant_only(sessions, message):
    chat = history.create_chat("storyboard")
    with pytest.raises(ValueError, match="Only assistant messages"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "Invalid raw response", "draft": "",
            "messages": [message],
        })
    assert history.open_chat(chat["id"])["revision"] == 0

def test_mixed_director_deliverables_and_edited_scene_review_survive_session_reload(sessions):
    chat = history.create_chat("storyboard")
    raw = json.dumps({
        "reply": "The visual style should be colder. Here is the new scene.",
        "changes": {"project": {"style": "Moonlit blue haze"},
                    "scene": {"prompt": "A revised existing Scene."}},
        "scenes": [{"title": "Night platform",
                    "prompt": "Complete H3 scene with the approaching train.",
                    "durationSeconds": 8}],
    })
    project_action = {
        "kind": "create_project", "actionKey": "alternate-0",
        "instruction": "Develop the project and scenes", "request": "Develop the project and scenes",
        "projectId": "project-1", "fields": ["style"],
        "authoredFields": {"style": "Moonlit blue haze"},
        "completed": False,
    }
    scene_action = {
        "kind": "write_scenes", "actionKey": "alternate-1",
        "instruction": "Develop the project and scenes", "request": "Develop the project and scenes",
        "projectId": "project-1", "scene": {"projectId": "project-1", "sceneId": "scene-1"},
        "fields": ["prompt"], "completed": False,
        "reviewDraft": {
            "projectId": "project-1", "sceneId": "scene-1",
            "values": {"prompt": "My edited H3 Scene prompt.", "durationSeconds": "10"},
        },
    }
    new_scene_action = {
        "kind": "create_scene", "actionKey": "primary",
        "instruction": "Develop the project and scenes", "request": "Develop the project and scenes",
        "projectId": "project-1", "fields": [], "completed": False,
    }
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Mixed creative work", "draft": "",
        "messages": [{"role": "assistant", "content": "Here is the work.",
                      "rawResponse": raw, "writeAction": new_scene_action,
                      "otherWriteActions": [project_action, scene_action]}],
        "workingDraft": {
            "projects": {"project-1": {"style": "Unsaved warmer look"}},
            "scenes": {"scene-1": {"title": "Unsaved title"}},
            "newProject": {}, "newScene": {},
            "draftOrigins": {
                "projects": {"project-1": {
                    "request": "Revise atmosphere",
                    "baseline": '{"style":"Original"}', "fields": ["style"]}},
                "scenes": {"scene-1": {
                    "projectId": "project-1", "request": "Revise the Scene",
                    "baseline": '{"prompt":"Original"}', "fields": ["title"],
                    "timingNeedsReview": False}},
                "newProject": None, "newScene": None,
            },
        },
    })
    assert saved["revision"] == 1
    restored = history.open_chat(chat["id"])
    reply = restored["messages"][0]
    assert reply["rawResponse"] == raw
    assert reply["writeAction"]["kind"] == "create_scene"
    assert reply["writeAction"]["actionKey"] == "primary"
    assert reply["otherWriteActions"][0]["kind"] == "create_project"
    assert reply["otherWriteActions"][0]["completed"] is False
    assert reply["otherWriteActions"][1]["reviewDraft"]["values"]["prompt"] == "My edited H3 Scene prompt."
    assert "authoredFields" not in reply["otherWriteActions"][0], (
        "model-authored fields come from rawResponse, not a second cached authority")
    assert restored["workingDraft"]["draftOrigins"]["scenes"]["scene-1"]["fields"] == ["title"]
    assert restored["workingDraft"]["draftOrigins"]["projects"]["project-1"]["baseline"] == (
        '{"style":"Original"}')
    assert restored["workingDraft"]["draftOrigins"]["scenes"]["scene-1"]["projectId"] == "project-1"

    revision = history.save_chat(chat["id"], {
        "expectedRevision": 1, "title": "Mixed creative work", "draft": "",
        "messages": [{**reply, "otherWriteActions": [
            reply["otherWriteActions"][0],
            {**reply["otherWriteActions"][1], "completed": True},
        ]}],
        "workingDraft": restored["workingDraft"],
    })
    assert revision["messages"][0]["otherWriteActions"][1]["completed"] is True
    assert revision["messages"][0]["writeAction"]["completed"] is False
    assert revision["messages"][0]["otherWriteActions"][0]["completed"] is False, (
        "saving one deliverable must not complete or hide either other result")


def test_multiple_independent_conversations_and_active_history(sessions):
    first = history.create_chat("chat")
    storyboard = history.create_chat("storyboard")
    second = history.create_chat("chat")

    assert len(history.list_chats()["chats"]) == 3
    assert history.list_chats()["activeByMode"] == {
        "chat": second["id"], "storyboard": storyboard["id"]
    }
    history.open_chat(first["id"])
    assert history.list_chats()["activeByMode"]["chat"] == first["id"]
    history.open_chat(second["id"], activate=False)
    assert history.list_chats()["activeByMode"]["chat"] == first["id"]

    history.delete_chat(first["id"])
    assert not (sessions / first["id"]).exists()
    assert "chat" not in history.list_chats()["activeByMode"]
    assert len(history.list_chats()["chats"]) == 2
    assert history.open_chat(storyboard["id"])["messages"] == []


def test_stale_revision_cannot_overwrite_a_newer_conversation(sessions):
    chat = history.create_chat("chat")
    edit = {
        "expectedRevision": 0, "title": "First",
        "messages": [{"role": "user", "content": "Original"}],
        "draft": "", "attachments": {},
    }
    history.save_chat(chat["id"], edit)
    with pytest.raises(RuntimeError, match="changed elsewhere"):
        history.save_chat(chat["id"], {**edit, "title": "Stale"})
    assert history.open_chat(chat["id"])["title"] == "First"


def test_reject_invalid_messages_mode_and_ids(sessions):
    with pytest.raises(ValueError, match="mode"):
        history.create_chat("random")
    chat = history.create_chat("chat")
    with pytest.raises(ValueError, match="message"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "Invalid",
            "messages": [{"role": "system", "content": "Pretend"}],
            "draft": "", "attachments": {},
        })
    with pytest.raises(ValueError, match="conversation ID"):
        history.open_chat("../../secrets")
    with pytest.raises(FileNotFoundError):
        history.open_chat("20261027T155000.000000Z-deadbeef")
    assert history.open_chat(chat["id"])["revision"] == 0


def test_history_routes(sessions):
    from tool.server.app import app

    client = app.test_client()
    created = client.post("/fs/director/chats", json={"mode": "storyboard"})
    assert created.status_code == 201
    chat_id = created.json["chat"]["id"]
    saved = client.put("/fs/director/chats/" + chat_id, json={
        "expectedRevision": 0, "title": "Storyboard idea",
        "messages": [{"role": "user", "content": "Remember this"}],
        "draft": "More ideas", "attachments": {},
    })
    assert saved.status_code == 200
    assert saved.json["chat"]["revision"] == 1
    assert client.get("/fs/director/chats").json["chats"][0]["id"] == chat_id
    assert client.get("/fs/director/chats/" + chat_id).json["chat"]["draft"] == "More ideas"
    assert client.delete("/fs/director/chats/" + chat_id).status_code == 200
    assert client.get("/fs/director/chats/" + chat_id).status_code == 404


def test_studio_operations_are_separate_from_dialogue_and_bounded(sessions):
    chat = history.create_chat("storyboard")
    assert chat["operations"] == []
    receipt = {
        "kind": "brief.apply", "label": "Updated Concept / overview",
        "storyId": "story-1", "sceneIds": [], "at": "2026-10-28T12:00:00Z",
    }
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Working idea", "draft": "",
        "messages": [{"role": "user", "content": "Use that as the concept"}],
        "attachments": {}, "operations": [receipt],
    })
    assert saved["messages"] == [{"role": "user", "content": "Use that as the concept"}]
    assert saved["operations"] == [receipt]
    # Legacy clients that omit operations may still update a conversation.
    next_saved = history.save_chat(chat["id"], {
        "expectedRevision": 1, "title": "Working idea", "draft": "",
        "messages": saved["messages"], "attachments": {},
    })
    assert next_saved["operations"] == [receipt]
    with pytest.raises(ValueError, match="25"):
        history.save_chat(chat["id"], {
            "expectedRevision": 2, "title": "Working idea", "draft": "",
            "messages": saved["messages"], "attachments": {},
            "operations": [receipt] * 26,
        })
    assert history.open_chat(chat["id"])["operations"] == [receipt]


def test_project_initial_scene_progress_and_completion_receipts_survive_reopen(sessions):
    chat = history.create_chat("storyboard")
    receipts = []
    for kind, scene_ids in (
        ("project.create", []),
        ("project.scene.progress", []),
        ("scene.create", ["scene-one"]),
        ("project.scene.progress", ["scene-one"]),
        ("scene.create", ["scene-two"]),
        ("project.initial-scenes", ["scene-one", "scene-two"]),
    ):
        receipts.append({
            "kind": kind, "label": "Initial Scene work",
            "storyId": "story-one", "sceneIds": scene_ids,
            "at": "2026-11-14T20:00:00Z",
        })
        saved = history.save_chat(chat["id"], {
            "expectedRevision": len(receipts) - 1, "title": "New Project",
            "draft": "", "messages": [], "attachments": {},
            "operations": receipts,
        })
        assert saved["operations"] == receipts
        assert history.open_chat(chat["id"])["operations"] == receipts


def test_studio_receipts_reject_full_scene_or_extra_payload(sessions):
    chat = history.create_chat("storyboard")
    with pytest.raises(ValueError, match="invalid fields"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "Test", "draft": "",
            "messages": [], "attachments": {},
            "operations": [{
                "kind": "scene.create", "label": "Created",
                "storyId": "story-1", "sceneIds": [], "at": "2026-10-28T12:00:00Z",
                "prompt": "A giant prompt that does not belong in history",
            }],
        })


def test_studio_story_access_is_reference_only_and_survives_reopen(sessions):
    chat = history.create_chat("storyboard")
    assert chat["storyAccess"] is None
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Story development",
        "messages": [{"role": "user", "content": "Let's talk about Scene 1"}],
        "draft": "", "attachments": {},
        "storyAccess": {"storyId": "story-123", "label": "A Story"},
    })
    assert saved["storyAccess"] == {"storyId": "story-123", "label": "A Story"}
    assert "concept" not in json.dumps(saved["storyAccess"])
    assert history.open_chat(chat["id"])["storyAccess"]["storyId"] == "story-123"
    edited = history.save_chat(chat["id"], {
        "expectedRevision": 1, "title": "Story development",
        "messages": saved["messages"], "draft": "", "attachments": {},
    })
    assert edited["storyAccess"] == saved["storyAccess"]
    revoked = history.save_chat(chat["id"], {
        "expectedRevision": 2, "title": "Story development",
        "messages": saved["messages"], "draft": "", "attachments": {},
        "storyAccess": None,
    })
    assert revoked["storyAccess"] is None


def test_project_association_can_change_independently_of_saved_conversation(sessions):
    chat = history.create_chat("storyboard")
    messages = [{"role": "user", "content": "An existing Read snapshot."}]
    title = "A long Project title " * 30
    payload = {"title": "Creative direction", "draft": "Unsent idea", "messages": messages}
    first = history.save_chat(chat["id"], {
        **payload, "expectedRevision": 0,
        "storyAccess": {"storyId": "project-a", "label": title.strip()},
    })
    assert history.list_chats()["chats"][0]["projectTitle"] == title.strip()
    second = history.save_chat(chat["id"], {
        **payload, "expectedRevision": first["revision"],
        "storyAccess": {"storyId": "project-b", "label": "Second Project"},
    })
    reopened = history.open_chat(chat["id"])
    assert reopened["storyAccess"] == second["storyAccess"]
    assert reopened["messages"] == messages
    assert reopened["draft"] == payload["draft"]
    assert history.list_chats()["chats"][0]["projectTitle"] == "Second Project"
    cleared = history.save_chat(chat["id"], {
        **payload, "expectedRevision": second["revision"], "storyAccess": None,
    })
    assert cleared["storyAccess"] is None
    assert cleared["messages"] == messages
    assert history.list_chats()["chats"][0]["projectTitle"] == ""


def test_studio_readiness_roundtrips_without_becoming_project_storage(sessions):
    chat = history.create_chat("storyboard")
    readiness = {
        "checks": [{
            "name": "Concept", "scope": "project", "ready": True,
            "content": "The first Scene establishes the central encounter.",
        }],
        "readHints": ["project.concept", "scene.current.summary"],
        "writeHint": "scene-edit", "sceneId": "scene-12",
    }
    history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Creative development",
        "messages": [{"role": "user", "content": "Let's develop the scene."}],
        "draft": "", "readiness": readiness,
    })
    assert history.open_chat(chat["id"])["readiness"] == readiness
    assert "readiness" in json.loads((sessions / chat["id"] / "conversation.json").read_text())



def test_write_field_hints_persist_through_real_session_roundtrip(sessions):
    chat = history.create_chat("storyboard")
    baseline = {"checks": [], "readHints": [], "writeHint": "", "sceneId": "",
                "writeFields": []}
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Untitled Studio chat", "draft": "",
        "messages": [{"role": "user", "content": "Start a conversation"}],
        "readiness": baseline,
    })
    assert saved["readiness"] == baseline
    recommended = {**baseline, "writeHint": "scene-edit",
                   "sceneId": "scene-12", "writeFields": ["prompt"]}
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 1, "title": "Studio scene", "draft": "",
        "messages": [{"role": "user", "content": "Revise only the prompt"}],
        "readiness": recommended,
    })
    assert saved["readiness"] == recommended
    assert history.open_chat(chat["id"])["readiness"] == recommended
    assert json.loads((sessions / chat["id"] / "conversation.json").read_text())["readiness"] == recommended


@pytest.mark.parametrize("operation, fields", [
    ("scene-edit", ["concept"]),
    ("scene-edit", ["prompt", "prompt"]),
    ("project", ["summary"]),
    ("scene-move", ["prompt"]),
    ("", ["prompt"]),
    ("scene-edit", "prompt"),
])
def test_write_field_hints_reject_invalid_or_mismatched_scope(sessions, operation, fields):
    chat = history.create_chat("storyboard")
    with pytest.raises(ValueError, match="Write field recommendations"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "No invalid hints", "draft": "",
            "messages": [], "readiness": {
                "checks": [], "readHints": [], "writeHint": operation, "sceneId": "",
                "writeFields": fields,
            },
        })
    assert history.open_chat(chat["id"])["revision"] == 0


def test_studio_readiness_rejects_unsupported_dimensions(sessions):
    chat = history.create_chat("storyboard")
    with pytest.raises(ValueError, match="invalid assessment"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "Invalid",
            "messages": [], "draft": "",
            "readiness": {
                "checks": [{"name": "Made up", "scope": "project", "ready": True, "content": "a"}],
                "readHints": [], "writeHint": "", "sceneId": "",
            },
        })
    assert history.open_chat(chat["id"])["revision"] == 0


def test_studio_readiness_staleness_survives_reopen_and_legacy_payloads(sessions):
    chat = history.create_chat("storyboard")
    base = {
        "checks": [{"name": "Concept", "scope": "project",
                    "ready": True, "content": "Central idea is clear."}],
        "readHints": ["project.concept"], "writeHint": "project", "sceneId": "",
    }
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Developing", "messages": [],
        "draft": "", "readiness": {**base, "stale": True},
    })
    assert saved["readiness"]["stale"] is True
    assert history.open_chat(chat["id"])["readiness"]["checks"] == base["checks"]
    updated = history.save_chat(chat["id"], {
        "expectedRevision": 1, "title": "Developing", "messages": [],
        "draft": "", "readiness": {**base, "stale": False},
    })
    assert updated["readiness"]["stale"] is False
    legacy = history.save_chat(chat["id"], {
        "expectedRevision": 2, "title": "Developing", "messages": [],
        "draft": "", "readiness": base,
    })
    assert legacy["readiness"] == base


def test_studio_readiness_stale_marker_requires_boolean(sessions):
    chat = history.create_chat("storyboard")
    with pytest.raises(ValueError, match="freshness"):
        history.save_chat(chat["id"], {
            "expectedRevision": 0, "title": "Invalid",
            "messages": [], "draft": "",
            "readiness": {"checks": [], "readHints": [],
                          "writeHint": "", "sceneId": "", "stale": "yes"},
        })

def test_studio_creative_capture_persists_without_authorizing_project_mutation(sessions):
    chat = history.create_chat("storyboard")
    base = {"checks": [], "readHints": [], "writeHint": "project", "sceneId": ""}
    capture = {"field": "concept", "content": "A concrete creative premise.", "sceneId": ""}
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Developing", "messages": [],
        "draft": "", "readiness": {**base, "capture": capture},
    })
    assert saved["readiness"]["capture"] == capture
    assert history.open_chat(chat["id"])["readiness"]["capture"] == capture
    assert saved["operations"] == []

    with pytest.raises(ValueError, match="creative capture"):
        history.save_chat(chat["id"], {
            "expectedRevision": 1, "title": "Invalid", "messages": [],
            "draft": "", "readiness": {**base, "capture":
                {"field": "concept", "content": "", "sceneId": ""}},
        })
    with pytest.raises(ValueError, match="creative capture"):
        history.save_chat(chat["id"], {
            "expectedRevision": 1, "title": "Invalid", "messages": [],
            "draft": "", "readiness": {**base, "capture":
                {"field": "style", "content": "Neon", "sceneId": "scene-12"}},
        })
    assert history.open_chat(chat["id"])["revision"] == 1

def test_studio_invariant_capture_roundtrip_and_explicit_existing_identity(sessions):
    chat = history.create_chat("storyboard")
    base = {"checks": [], "readHints": [], "writeHint": "project", "sceneId": ""}
    capture = {
        "field": "invariant", "content": "Alice has dark hair and a red scarf.",
        "sceneId": "", "kind": "character", "title": "Alicia",
        "beforeKind": "character", "beforeTitle": "Alice",
    }
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Character development", "messages": [],
        "draft": "", "readiness": {**base, "capture": capture},
    })
    assert saved["readiness"]["capture"] == capture
    assert history.open_chat(chat["id"])["readiness"]["capture"] == capture
    assert saved["operations"] == []
    invalid = {**capture, "beforeKind": ""}
    with pytest.raises(ValueError, match="Invariant identity"):
        history.save_chat(chat["id"], {
            "expectedRevision": 1, "title": "Invalid", "messages": [],
            "draft": "", "readiness": {**base, "capture": invalid},
        })

def test_studio_scene_capture_is_tentative_conversation_material(sessions):
    chat = history.create_chat("storyboard")
    base = {"checks": [], "readHints": [], "writeHint": "scenes", "sceneId": ""}
    capture = {"field": "scene", "title": "A new moment",
               "content": "The protagonist discovers the empty platform.", "sceneId": ""}
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Scene planning", "messages": [],
        "draft": "", "readiness": {**base, "capture": capture},
    })
    assert saved["readiness"]["capture"] == capture
    assert saved["operations"] == []
    with pytest.raises(ValueError, match="Scene identity"):
        history.save_chat(chat["id"], {
            "expectedRevision": 1, "title": "Invalid", "messages": [], "draft": "",
            "readiness": {**base, "capture": {**capture, "sceneId": "scene-existing"}},
        })

def test_shipped_scene_operations_are_valid_studio_write_hints(sessions):
    chat = history.create_chat("storyboard")
    for revision, hint in enumerate(("scenes-batch", "scene-move", "scene-duplicate", "scene-split")):
        saved = history.save_chat(chat["id"], {
            "expectedRevision": revision, "title": "Guided next step", "messages": [],
            "draft": "", "readiness": {
                "checks": [], "readHints": [], "writeHint": hint, "sceneId": "",
            },
        })
        assert saved["readiness"]["writeHint"] == hint
    assert history.open_chat(chat["id"])["revision"] == 4

def test_scene_invariant_association_is_valid_guided_write_hint(sessions):
    chat = history.create_chat("storyboard")
    saved = history.save_chat(chat["id"], {
        "expectedRevision": 0, "title": "Character continuity",
        "messages": [], "draft": "",
        "readiness": {"checks": [], "readHints": [],
                      "writeHint": "scene-invariants", "sceneId": ""},
    })
    assert saved["readiness"]["writeHint"] == "scene-invariants"


def test_structured_studio_draft_survives_followup_and_reload_without_saving_story(sessions):
    created = history.create_chat("storyboard")
    first = history.save_chat(created["id"], {
        "expectedRevision": 0, "title": "Rainy Bookshop", "draft": "",
        "messages": [
            {"role": "user", "content": "Make the ending quieter"},
            {"role": "assistant", "content": "Quieter ending ready."},
        ],
        "workingDraft": {
            "projects": {"project-1": {"concept": "Nighttime bookshop", "style": "Soft warm light"}},
            "scenes": {"scene-3": {"title": "Last Page", "prompt": "Full H3 replacement",
                                   "durationSeconds": 12}},
            "newProject": {}, "newScene": {},
            "sourceRequest": "Make the ending quieter",
        },
    })
    assert first["workingDraft"]["scenes"]["scene-3"]["prompt"] == "Full H3 replacement"
    second = history.save_chat(created["id"], {
        "expectedRevision": first["revision"],
        "title": "Rainy Bookshop", "draft": "",
        "messages": first["messages"] + [
            {"role": "user", "content": "Can we discuss the lighting first?"},
            {"role": "assistant", "content": "Keep it warm."},
        ],
    })
    assert second["workingDraft"]["projects"]["project-1"]["style"] == "Soft warm light"
    assert second["workingDraft"]["scenes"]["scene-3"]["durationSeconds"] == 12
    assert history.open_chat(created["id"])["workingDraft"] == second["workingDraft"]
    assert "workingDraft" not in history._summary(second)


def test_invalid_optional_draft_fields_do_not_discard_good_fields():
    fields = history._validate_working_draft({
        "scenes": {"scene-1": {"prompt": "Full replacement", "durationSeconds": "twelve",
                                "unknown": "optional"}},
        "projects": {},
    })
    assert fields["scenes"]["scene-1"] == {"prompt": "Full replacement"}


def test_conversational_write_action_roundtrips_without_becoming_project_state(sessions):
    created = history.create_chat("storyboard")
    action = {
        "kind": "write_scenes",
        "instruction": "Make the ending quieter.",
        "fields": ["prompt"],
        "request": "Make Scene 2 quieter.",
        "projectId": "project-1",
        "scene": {"projectId": "project-1", "sceneId": "scene-2", "sceneNumber": 2},
    }
    saved = history.save_chat(created["id"], {
        "expectedRevision": created["revision"], "title": "Scene revision",
        "messages": [
            {"role": "user", "content": "Make Scene 2 quieter."},
            {"role": "assistant", "content": "I can revise the ending.", "writeAction": action},
        ],
        "draft": "",
    })
    restored = history.open_chat(created["id"])
    assert restored["messages"][1]["writeAction"] == {**action, "completed": False}
    assert "writeAction" not in restored["workingDraft"]
    assert "writeAction" not in history._summary(saved)


def test_conversational_write_action_is_only_assistant_metadata():
    result = history._validate_messages([
        {"role": "user", "content": "Discussion", "writeAction": {
            "kind": "write_scenes", "instruction": "Do something"}}
    ])
    assert "writeAction" not in result[0]


def test_editorial_io_roundtrip_is_separate_from_conversation(sessions):
    created = history.create_chat("storyboard")
    records = [
        {"operation": "studio_editorial_original", "projectId": "story-one",
         "at": "2026-12-04T00:00:00Z", "rawResponse": '{"prompt":"Original"}'},
        {"operation": "studio_editorial_revision", "projectId": "story-one",
         "at": "2026-12-04T00:00:00Z", "rawResponse": '{"prompt":"Edited"}'},
    ]
    history.save_chat(created["id"], {"expectedRevision": 0, "title": created["title"],
                                      "draft": "", "messages": [], "writeIo": records})
    saved = history.open_chat(created["id"])
    assert saved["writeIo"] == records
    assert saved["messages"] == []


def test_open_project_chat_resumes_latest_association_by_id_and_preserves_messages(sessions):
    a, created = history.open_project_chat("project-a", "Same title")
    assert created and a["storyAccess"]["storyId"] == "project-a"
    b, created = history.open_project_chat("project-b", "Same title")
    assert created and b["id"] != a["id"]
    newer = history.create_chat("storyboard", story_access={"storyId": "project-a", "label": "Same title"})
    saved = history.save_chat(newer["id"], {
        "expectedRevision": newer["revision"], "title": "Continuation", "draft": "Unsent",
        "messages": [{"role": "user", "content": "Existing conversation"}],
        "attachments": {"discuss-project:project-a": {
            "label": "Project discussion", "content": '{"scenes":[]}', "messageIndex": 1
        }},
        "storyAccess": newer["storyAccess"],
    })
    resumed, created = history.open_project_chat("project-a", "Renamed title")
    assert not created and resumed == saved
    assert resumed["attachments"]["discuss-project:project-a"]["messageIndex"] == 1
    assert history.list_chats()["activeByMode"]["storyboard"] == newer["id"]
    assert len(history.list_chats()["chats"]) == 3
    other, created = history.open_project_chat("project-b", "Same title")
    assert not created and other["id"] == b["id"]
