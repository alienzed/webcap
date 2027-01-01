import pytest

from tool.server import storyboard_store as store
from tool.server.storyboard_llm_contract import build_request


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setattr(store.app_config, "output_root", lambda: tmp_path)
    story = store.create_story({"title": "Project", "concept": "Unrelated project concept"})
    story, scene = store.add_scene(story["id"], {
        "title": "Scene", "prompt": "Mara crosses the room. She says: Hello."
    })
    return story, scene


def test_legacy_summary_is_preserved_but_not_current(project):
    story, scene = project
    scene["summary"] = "Old outline"
    store._write_json_atomic(store._story_path(story["id"]), story)
    assert store.current_scene_summary(scene) is None
    _, saved = store.update_scene(story["id"], scene["id"], {
        "summary": "Injected", "summarySourceSignature": store.scene_summary_signature(scene["prompt"]),
        "title": "Renamed",
    })
    assert saved["summary"] == "Old outline"
    assert store.current_scene_summary(saved) is None


def test_summary_lifecycle_uses_only_prompt_and_preserves_creative_revisions(project):
    story, scene = project
    story_id, scene_id = story["id"], scene["id"]
    signature = store.scene_summary_signature(scene["prompt"])
    assert store.save_scene_summary(story_id, scene_id, signature, "  Mara greets someone.  ") == "Mara greets someone."
    loaded = store.load_story(story_id)
    assert loaded["updatedAt"] == story["updatedAt"]
    assert loaded["scenes"][scene_id]["updatedAt"] == scene["updatedAt"]
    assert store.current_scene_summary(loaded["scenes"][scene_id]) == "Mara greets someone."
    _, saved = store.update_scene(story_id, scene_id, {
        "title": "Renamed", "durationSeconds": 10, "prompt": scene["prompt"],
        "summary": "Injected", "summarySourceSignature": "bad",
    })
    assert store.current_scene_summary(saved) == "Mara greets someone."
    _, copied = store.duplicate_scene(story_id, scene_id)
    assert store.current_scene_summary(copied) == "Mara greets someone."
    duplicate = store.duplicate_story(story_id)
    assert all(store.current_scene_summary(s) == "Mara greets someone." for s in duplicate["scenes"].values())

    _, revised = store.apply_studio_scene_fields(story_id, scene_id,
                                                {"prompt": scene["prompt"]}, {"prompt": "Mara leaves."})
    assert store.current_scene_summary(revised) is None
    assert "summary" not in revised and "summarySourceSignature" not in revised
    with pytest.raises(RuntimeError, match="prompt changed"):
        store.save_scene_summary(story_id, scene_id, signature, "Late summary.")
    new_signature = store.scene_summary_signature(revised["prompt"])
    with pytest.raises(ValueError, match="no Scene summary"):
        store.save_scene_summary(story_id, scene_id, new_signature, " ")
    assert store.save_scene_summary(story_id, scene_id, new_signature, "Mara departs.") == "Mara departs."
    _, revised_again = store.apply_prompt_assist(story_id, scene_id, "Mara leaves.", "leaves", "runs")
    assert store.current_scene_summary(revised_again) is None
    store.save_scene_summary(story_id, scene_id, store.scene_summary_signature(revised_again["prompt"]), "Mara runs.")
    _, restored = store.restore_previous_prompt(story_id, scene_id)
    assert restored["prompt"] == "Mara leaves."
    assert store.current_scene_summary(restored) is None
    assert store.current_scene_summary(store.load_story(story_id)["scenes"][copied["id"]]) == "Mara greets someone."
    _, blank = store.update_scene(story_id, scene_id, {"prompt": ""})
    assert store.current_scene_summary(blank) is None


def test_summary_contract_isolated_from_project_chat_and_other_scenes(project):
    story, scene = project
    story, _ = store.add_scene(story["id"], {"prompt": "Other Scene marker"})
    contract = build_request(story, scene["id"], "summarize_scene")
    assert contract["prompt"] == scene["prompt"]
    assert contract["sourceSignature"] == store.scene_summary_signature(scene["prompt"])
    assert contract["output"] == "text"
    assert "one concise paragraph" in contract["system_prompt"]
    assert "Other Scene marker" not in str(contract)
    assert "Unrelated project concept" not in str(contract)


def test_discussion_snapshot_uses_current_summary_and_saved_scene_order(project):
    story, first = project
    story, second = store.add_scene(story["id"], {"title": "Second", "prompt": "Private prompt"})
    story, blank = store.add_scene(story["id"], {"title": "Blank", "prompt": ""})
    store.save_scene_summary(story["id"], first["id"], store.scene_summary_signature(first["prompt"]), "Mara greets someone.")
    store.save_scene_summary(story["id"], second["id"], store.scene_summary_signature(second["prompt"]), "Old summary.")
    store.update_scene(story["id"], second["id"], {"prompt": "Changed private prompt"})
    store.reorder_scenes(story["id"], [second["id"], first["id"], blank["id"]])
    snapshot = store.project_discussion_snapshot(story["id"])
    assert snapshot["project"]["concept"] == story["concept"]
    assert [row["id"] for row in snapshot["scenes"]] == [second["id"], first["id"], blank["id"]]
    assert [row["summary"] for row in snapshot["scenes"]] == [None, "Mara greets someone.", None]
    assert [row["hasPrompt"] for row in snapshot["scenes"]] == [True, True, False]
    assert "Private prompt" not in str(snapshot) and "Old summary" not in str(snapshot)
    assert all("prompt" not in row for row in snapshot["scenes"])
