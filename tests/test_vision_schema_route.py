from pathlib import Path

from tool.server import app as app_module


def _sight(description, **inventory):
    base = {
        "viewpoint": [],
        "position": [],
        "things": [],
        "colors": [],
        "setting": [],
        "background": [],
        "lighting": [],
        "surface": [],
        "details": [],
    }
    base.update(inventory)
    return {"description": description, "inventory": base}


def test_vision_schema_synthesis_queues_frozen_schema_contract(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    (set_root / "b.jpg").write_bytes(b"b")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    monkeypatch.setattr(vision_schema_assist, "time", type("T", (), {"time": staticmethod(lambda: 1.0)}))
    vision_schema_assist.save_vision_sight(
        "set",
        "a.jpg",
        "vl",
        _sight(
            "Red triangle top with ring connector.",
            things=[{"name": "jacket panel", "qualities": ["triangle"]}],
            colors=[{"thing": "jacket panel", "color": "red"}],
            details=["ring connector"],
        ),
    )
    vision_schema_assist.save_vision_sight(
        "set",
        "b.jpg",
        "vl",
        _sight(
            "Black triangle top with ring connector.",
            things=[{"name": "jacket panel", "qualities": ["triangle"]}],
            colors=[{"thing": "jacket panel", "color": "black"}],
            details=["ring connector"],
        ),
    )

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "schema-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "synthesize",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "existingGroups": [{"group": "BT Shape", "terms": ["triangle"]}],
    })

    assert response.status_code == 202
    assert seen["client"] == "schema"
    assert seen["model"] == "director"
    assert seen["context"] == {}
    assert seen["label"] == "Schema Assist"
    assert seen["contract"]["operation"] == "vision_schema_suggest"
    assert seen["contract"]["sight_evidence"]


def test_vocabulary_synthesis_accepts_open_sight_without_context(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    for name in ("a.jpg", "b.jpg"):
        (set_root / name).write_bytes(b"image")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))
    from tool.server import vision_schema_assist
    for name in ("a.jpg", "b.jpg"):
        vision_schema_assist.save_vision_sight(
            "set", name, "vl",
            _sight("Garment with ring hardware.", details=["metal ring connector"]),
        )
    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(contract=contract, label=label)
        return {"jobId": "schema-1", "status": "queued"}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)
    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "synthesize_vocabulary",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "existingGroups": [{"group": "Detail", "terms": ["metal ring connector"]}],
    })
    assert response.status_code == 202
    assert response.get_json()["analysis"]["schemaAwareItemCount"] == 0
    assert seen["contract"]["operation"] == "vision_schema_suggest"
    assert seen["contract"]["sight_evidence"]


def test_vision_tag_suggestions_use_unified_sight(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    (set_root / "b.jpg").write_bytes(b"b")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    groups = [
        {"group": "Viewpoint", "terms": ["front", "side"]},
        {"group": "BT Shape", "terms": ["triangle", "pleated"]},
    ]
    vision_schema_assist.save_vision_sight(
        "set",
        "b.jpg",
        "vl",
        _sight(
            "Side view of a black pleated top.",
            viewpoint=["side"],
            things=[{"name": "jacket panel", "qualities": ["pleated"]}],
            colors=[{"thing": "jacket panel", "color": "black"}],
        ),
    )
    vision_schema_assist.save_vision_vocabulary_sight(
        "set",
        "b.jpg",
        "vl",
        groups,
        {
            "caption": "Black pleated top from the side.",
            "matches": [
                {"group": "Viewpoint", "terms": ["side"]},
                {"group": "BT Shape", "terms": ["pleated"]},
            ],
        },
        caption_template="{bt_shape}, {viewpoint}.",
    )

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "tags-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "suggest_tags",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "files": ["b.jpg"],
        "existingGroups": groups,
        "captionTemplate": "{bt_shape}, {viewpoint}.",
        "currentAssignments": {
            "b.jpg": [{"group": "Viewpoint", "term": "side"}],
        },
    })

    assert response.status_code == 202
    payload = response.get_json()
    assert payload["files"] == ["b.jpg"]
    assert seen["client"] == "schema"
    assert seen["label"] == "Vision Tag Assist"
    assert seen["contract"]["operation"] == "vision_tag_suggest"
    assert seen["contract"]["source_files"] == ["b.jpg"]
    assert '"openSight"' in seen["contract"]["prompt"]
    assert '"contextSight"' not in seen["contract"]["prompt"]
    assert "Black pleated top from the side." not in seen["contract"]["prompt"]


def test_vision_tag_suggestions_accept_partial_structured_sight(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    for name in ("a.jpg", "b.jpg"):
        (set_root / name).write_bytes(name.encode("utf-8"))
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    vision_schema_assist.save_vision_sight(
        "set",
        "a.jpg",
        "vl",
        _sight(
            "Front view of a red triangle top.",
            viewpoint=["front"],
            things=[{"name": "jacket panel", "qualities": ["triangle"]}],
        ),
    )

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "tags-partial-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "suggest_tags",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "files": ["a.jpg", "b.jpg"],
        "existingGroups": [{"group": "Viewpoint", "terms": ["front", "side"]}],
        "currentAssignments": {},
        "existingOnly": True,
    })

    assert response.status_code == 202
    payload = response.get_json()
    assert payload["files"] == ["a.jpg"]
    assert seen["contract"]["source_files"] == ["a.jpg"]


def test_structured_sight_scan_uses_caption_vision_lane_and_response_contract(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    monkeypatch.setattr(app_module, "list_vision_models", lambda: [{"id": "vl"}])
    from tool.server import llm_runner, vision_schema_assist

    monkeypatch.setattr(vision_schema_assist, "queued_sight_jobs", lambda *args: [])
    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "sight-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(llm_runner, "enqueue", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "scan_sight",
        "folder": "set",
        "visionModel": "vl",
        "media": "a.jpg",
    })

    assert response.status_code == 202
    assert seen["client"] == "caption"
    assert seen["model"] == "vl"
    assert seen["label"] == "Vision Sight · a.jpg"
    assert seen["contract"]["operation"] == "vision_schema_sight"
    assert seen["context"]["setSight"] == {"folder": "set", "media": "a.jpg", "groups": []}
    assert "runtimeOverrides" not in seen["context"]
    assert "data:image" not in str(seen["contract"])



def test_context_sight_scan_uses_template_and_exact_vocabulary(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))
    monkeypatch.setattr(app_module, "list_vision_models", lambda: [{"id": "vl"}])
    monkeypatch.setattr(app_module, "resolve_caption_vision_media", lambda folder, media: "data:image/jpeg;base64,YQ==")

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "vocab-sight-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    groups = [{"group": "BT Shape", "terms": ["triangle"]}]
    template = "{bt_shape}, {viewpoint}."
    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "scan_vocabulary_sight",
        "folder": "set",
        "visionModel": "vl",
        "media": "a.jpg",
        "existingGroups": groups,
        "captionTemplate": template,
    })

    assert response.status_code == 202
    assert seen["client"] == "caption"
    assert seen["contract"]["operation"] == "vision_vocabulary_sight"
    assert seen["context"]["existingGroups"] == groups
    assert seen["label"] == "Context Vision"
    prompt_text = seen["contract"]["messages"][1]["content"][0]["text"]
    assert template in prompt_text
    assert "triangle" in prompt_text
    assert "Prefer exact supplied terms when they clearly match what you see." in prompt_text


def test_vocabulary_synthesis_accepts_partial_visual_coverage(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    for name in ("a.jpg", "b.jpg", "c.jpg"):
        (set_root / name).write_bytes(name.encode("utf-8"))
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    groups = [{"group": "BT Shape", "terms": ["triangle"]}]
    for name in ("a.jpg", "b.jpg"):
        vision_schema_assist.save_vision_sight(
            "set",
            name,
            "vl",
            _sight(
                "Triangle top.",
                things=[{"name": "jacket panel", "qualities": ["triangle"]}],
            ),
        )
    vision_schema_assist.save_vision_vocabulary_sight(
        "set",
        "a.jpg",
        "vl",
        groups,
        {
            "caption": "Tiny triangle top.",
            "matches": [{"group": "BT Shape", "terms": ["triangle"]}],
        },
    )

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "partial-vocab-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "synthesize_vocabulary",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "existingGroups": groups,
    })

    assert response.status_code == 202
    payload = response.get_json()
    assert payload["analysis"]["openItemCount"] == 2
    assert payload["analysis"]["schemaAwareItemCount"] == 0
    assert any(row.get("source") == "sight" for row in payload["analysis"]["evidence"])
    assert seen["label"] == "Vocabulary Synthesis"


def test_vocabulary_challenge_queues_schema_contract_from_unified_sight(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    (set_root / "b.jpg").write_bytes(b"b")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    groups = [{"group": "BT Shape", "terms": ["triangle"]}]
    for name in ("a.jpg", "b.jpg"):
        vision_schema_assist.save_vision_sight(
            "set",
            name,
            "vl",
            _sight(
                "Triangle top.",
                things=[{"name": "jacket panel", "qualities": ["triangle"]}],
            ),
        )
        vision_schema_assist.save_vision_vocabulary_sight(
            "set",
            name,
            "vl",
            groups,
            {
                "caption": "Triangle top.",
                "matches": [{"group": "BT Shape", "terms": ["triangle"]}],
            },
        )

    seen = {}
    def fake_enqueue(client, model_id, contract, context=None, label=""):
        seen.update(client=client, model=model_id, contract=contract, context=context, label=label)
        return {"jobId": "challenge-1", "status": "queued", "queuePosition": 1}
    monkeypatch.setattr(app_module, "enqueue_llm", fake_enqueue)

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "challenge_vocabulary",
        "folder": "set",
        "visionModel": "vl",
        "directorModel": "director",
        "existingGroups": groups,
        "draftSchema": {"groups": []},
    })

    assert response.status_code == 202
    assert seen["client"] == "schema"
    assert seen["contract"]["operation"] == "vision_schema_challenge"
    assert seen["label"] == "Vocabulary Challenge"
    assert any(row.get("source") == "sight" for row in seen["contract"]["sight_evidence"])
    assert all(row.get("source") != "context_caption" for row in seen["contract"]["sight_evidence"])


def test_intelligence_report_rehydrates_cached_unified_sight(tmp_path, monkeypatch):
    set_root = tmp_path / "set"
    set_root.mkdir()
    (set_root / "a.jpg").write_bytes(b"a")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", Path(tmp_path))

    from tool.server import vision_schema_assist
    groups = [{"group": "Viewpoint", "terms": ["front", "side"]}]
    vision_schema_assist.save_vision_sight(
        "set",
        "a.jpg",
        "vl",
        _sight("Front view.", viewpoint=["front"]),
    )
    vision_schema_assist.save_vision_vocabulary_sight(
        "set",
        "a.jpg",
        "vl",
        groups,
        {
            "caption": "Front view.",
            "matches": [{"group": "Viewpoint", "terms": ["front", "three quarter"]}],
        },
        caption_template="{viewpoint}.",
    )

    response = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "intelligence_report",
        "folder": "set",
        "visionModel": "vl",
        "files": ["a.jpg"],
        "existingGroups": groups,
        "captionTemplate": "{viewpoint}.",
    })

    assert response.status_code == 200
    payload = response.get_json()
    assert payload["open"]["structured"] == 1
    assert "context" not in payload
    assert payload["open"]["items"][0]["sight"]["description"] == "Front view."


def test_vocabulary_auto_model_selection_is_opt_in_and_resolves_before_queue(monkeypatch):
    from tool.server import model_lab_quality, storyboard_llm_runtime

    monkeypatch.setattr(app_module, "mine_vision_vocabulary",
                        lambda *a, **kw: {"itemCount": 2, "evidenceCount": 1, "evidence": []})
    monkeypatch.setattr(storyboard_llm_runtime, "list_models",
                        lambda **kw: [{"id": "local::default"}, {"id": "local::better"}])
    recommendations = []
    def recommend(default, available):
        recommendations.append((default, list(available)))
        return {"modelRef": "local::better", "reason": "Matching review."}
    monkeypatch.setattr(model_lab_quality, "schema_model_recommendation", recommend)
    queued = []
    def enqueue(client, model_id, contract, context=None, label=""):
        queued.append((model_id, contract["operation"]))
        return {"jobId": "job", "modelId": model_id}
    monkeypatch.setattr(app_module, "enqueue_llm", enqueue)
    client = app_module.app.test_client()
    request = {"operation": "synthesize_vocabulary", "folder": "set",
               "visionModel": "vl", "directorModel": "local::default"}
    explicit = client.post("/fs/vision_schema", json=request)
    assert explicit.status_code == 202
    assert explicit.get_json()["job"]["modelId"] == "local::default"
    assert "modelSelection" not in explicit.get_json()
    assert not recommendations
    automatic = client.post("/fs/vision_schema", json={**request, "autoDirectorModel": True})
    assert automatic.status_code == 202
    assert automatic.get_json()["job"]["modelId"] == "local::better"
    assert automatic.get_json()["modelSelection"]["modelRef"] == "local::better"
    assert recommendations == [("local::default", ["local::default", "local::better"])]
    assert queued == [("local::default", "vision_schema_suggest"),
                      ("local::better", "vision_schema_suggest")]


def test_sight_report_distinguishes_failed_refresh_from_saved_coverage(tmp_path, monkeypatch):
    from tool.server import vision_schema_assist

    folder = tmp_path / "set"
    folder.mkdir()
    (folder / "a.jpg").write_bytes(b"image")
    monkeypatch.setattr(app_module.app_config, "FS_ROOT", tmp_path)
    saved = vision_schema_assist.save_vision_sight("set", "a.jpg", "vl", _sight("Keep saved Sight."))
    monkeypatch.setattr(vision_schema_assist, "queued_sight_jobs", lambda *args: [])
    monkeypatch.setattr(vision_schema_assist, "recent_sight_outcomes", lambda *args: {
        "a.jpg": {"status": "failed", "error": "Model unavailable",
                  "finishedAt": saved["updatedAt"] + 1}
    })
    payload = app_module.app.test_client().post("/fs/vision_schema", json={
        "operation": "intelligence_report", "folder": "set", "visionModel": "vl",
        "files": ["a.jpg"],
    }).get_json()
    row = payload["open"]["items"][0]
    assert payload["open"]["structured"] == 1
    assert row["sight"]["description"] == "Keep saved Sight."
    assert row["lastJob"]["status"] == "failed"
    assert "Model unavailable" in row["issue"]
