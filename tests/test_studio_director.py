"""Studio Director implicit knowledge and bootstrap API contracts."""

import pytest

from tool.server import config as app_config
from tool.server.studio_director import guidance, ACTIONS
from tool.server.llm_guidance import text_for as llm_guidance_text


def test_creative_role_is_concise_and_separate_from_technical_h3_reference(monkeypatch):
    monkeypatch.setattr(app_config, "config", {
        "generation_model_guidance": {"minimax_h3": "Empirical observation about lip sync."}
    })
    result = guidance(profile="current")
    system, reference = result["system"], result["promptContract"]
    assert system.startswith("STUDIO DIRECTOR | CREATIVE PARTNER")
    assert "understand the author's vision" in system.lower()
    assert "Concept / overview" in system
    assert "Visual / atmosphere" in system
    assert "Invariants" in system
    assert "self-contained specification for independent generation" in system
    assert "WebCap saves Project and Scene fields" in system
    assert "MiniMax H3" in system
    assert "Empirical observation about lip sync." not in system
    assert "Empirical observation about lip sync." in reference
    assert "integrated_multimodal_description:" in reference
    assert "[Shot 1]" in reference
    assert len(system) < 10000


@pytest.mark.parametrize("profile", ["classic", "current", "imaginative", "render"])
def test_all_profiles_share_core_expertise_without_automatic_event_bias(profile):
    system = guidance(profile=profile)["system"]
    for phrase in ("composition", "stillness", "dialogue", "montages",
                   "independent clips", "recurring consistency matters",
                   "author's vision", "Talk naturally and proportionately",
                   "rapid 1–2-second montage", "synchronized audio",
                   "consequential visible details"):
        assert phrase.casefold() in system.casefold()
    assert "worthwhile event" not in system
    assert "clear physical changes" not in system
    assert "choose durations to suit" not in system
    assert "intended progression" not in system
    assert "durationSeconds" not in system
    assert "H3 PROMPT AUTHORING REFERENCE" not in system
    assert "integrated_multimodal_description:" not in system
    assert "studio_scenes_draft" not in system
    assert len(system) < 10000


def test_profiles_have_distinct_stances_but_same_project_scope():
    from tool.server.studio_director import PROFILES
    assert [item["id"] for item in PROFILES] == [
        "classic", "current", "imaginative", "render"
    ]
    roles = {item["id"]: guidance(profile=item["id"])["system"] for item in PROFILES}
    assert len(set(roles.values())) == 4
    for role in roles.values():
        assert '<criterion name="Premise">What the production depicts.</criterion>' in role
        assert "Invariants describe deliberately stable recurring subjects" in role
        assert "individual Scenes carry their own actions" in role
    assert "versatile creative partner" in roles["classic"]
    assert "active editorial role" in roles["current"]
    assert "bold, distinctive interpretations" in roles["imaginative"]
    assert "particularly attentive production judgment" in roles["render"]


def test_chat_can_discuss_and_show_creative_drafts_without_saving():
    system = guidance(profile="current")["system"]
    assert "substantial requests merit developed ideas or complete drafts" in system
    assert "Talk naturally and proportionately" in system
    assert "Ask a focused question" in system
    assert "Conversation can explore or draft creative content" in system
    assert "through the author's explicit Write actions" in system


def test_h3_toolkit_is_capability_knowledge_not_fixed_shot_structure():
    toolkit = llm_guidance_text("h3.toolkit")
    for phrase in ("up to 15 seconds", "rapid 1–2-second montage",
                   "continuous fixed or moving shot", "dialogue-led coverage",
                   "visually rich tableaux", "the exact spoken words",
                   "speaker", "language", "vocal identity", "vocal delivery",
                   "ambience", "music", "silence", "unambiguously",
                   "continuity where an unintended variation"):
        assert phrase.casefold() in toolkit.casefold()
    for phrase in ("worthwhile event", "strong physical changes",
                   "mandatory progression", "never", "avoid", "do not"):
        assert phrase not in toolkit.casefold()


def test_chat_can_skip_h3_authoring_load_and_empirical_playbook(monkeypatch):
    from tool.server import studio_director
    original = studio_director.llm_guidance_text
    seen = []

    def observe(module_id):
        seen.append(module_id)
        if module_id == "h3.authoring":
            raise AssertionError("Ordinary chat loaded the technical authoring contract")
        return original(module_id)

    monkeypatch.setattr(studio_director, "llm_guidance_text", observe)
    monkeypatch.setattr(app_config, "config", {})
    from pathlib import Path
    original_read = Path.read_text

    def forbid_prompt_reads(path, *args, **kwargs):
        if path.name in {"mmh3-prompt-runtime-context.txt", "storyboard-director-context.txt"}:
            raise AssertionError("Unrelated prompt document was read during Studio Chat")
        return original_read(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", forbid_prompt_reads)
    result = guidance(profile="classic", include_prompt_contract=False)
    assert result["system"]
    assert result["promptContract"] == ""
    assert seen == ["studio.classic", "h3.toolkit"]


def test_action_catalog_excludes_low_value_studio_director_operations():
    from tool.server.studio_director import ACTIONS
    by_name = {action["name"]: action for action in ACTIONS}
    assert set(by_name) == {"context.read", "project.write", "scenes.write"}
    assert all(action["status"] == "available" for action in ACTIONS)
    for retired in ("scene.move", "scene.duplicate", "scene.split", "scene.invariants",
                    "playbook.propose", "scene.sequence.draft", "scene.batch.revise"):
        assert retired not in by_name


def test_chat_and_write_response_contracts_are_distinct():
    from tool.server.studio_director import chat_response_schema
    schema = chat_response_schema()
    assert schema["required"] == ["reply"]
    assert set(schema["properties"]) == {"reply"}
    for field in ("changes", "scenes", "action"):
        assert field not in schema["properties"]


def test_studio_guidance_api_remains_read_only_and_scoped():
    from tool.server.app import app
    client = app.test_client()
    chat = client.get("/fs/studio/director/guidance?profile=classic&includePromptContract=0")
    assert chat.status_code == 200
    assert chat.json["system"]
    assert chat.json["promptContract"] == ""
    assert chat.json["actions"][0]["name"] == "context.read"
    scene_write = client.get("/fs/studio/director/guidance?profile=classic&includePromptContract=1")
    assert scene_write.status_code == 200
    assert "integrated_multimodal_description:" in scene_write.json["promptContract"]
    assert scene_write.json["system"] == chat.json["system"]
    assert scene_write.json["profile"] == chat.json["profile"]


def test_unsupported_generation_model_fails_instead_of_misapplying_h3_guidance():
    from tool.server.app import app
    response = app.test_client().get("/fs/studio/director/guidance?targetModel=unknown")
    assert response.status_code == 400
    assert "currently supports MiniMax H3" in response.json["error"]


def test_h3_runtime_reference_uses_current_studio_fields_and_conditional_legacy_guidelines():
    prompt = guidance(profile="current")["promptContract"]
    assert "Supplied Project Concept, Visual / atmosphere, relevant Invariants, Story facts and references constitute established generation context." in prompt
    assert "Scene revisions use the saved Scene Prompt" in prompt
    assert "legacy Story Guidelines apply only when explicitly supplied" in prompt
    assert "integrated_multimodal_description:" in prompt


def test_h3_playbook_review_uses_existing_config_and_checks_conflicts(monkeypatch):
    import copy
    from tool.server.app import app
    saved = {"generation_model_guidance": {"minimax_h3": "Original guidance."}}
    writes = []

    monkeypatch.setattr(app_config, "load_config_from_disk", lambda: copy.deepcopy(saved))

    def save(value):
        saved.clear()
        saved.update(copy.deepcopy(value))
        writes.append(copy.deepcopy(value))
        return value

    monkeypatch.setattr(app_config, "save_config_to_disk", save)
    monkeypatch.setattr(app_config, "reload_runtime_config", lambda: None)
    client = app.test_client()
    before = client.get("/fs/studio/director/playbook")
    assert before.status_code == 200
    assert before.json["guidance"] == "Original guidance."

    update = client.post("/fs/studio/director/playbook", json={
        "expected": "Original guidance.", "guidance": "Keep actions physically clear."
    })
    assert update.status_code == 200
    assert saved["generation_model_guidance"]["minimax_h3"] == "Keep actions physically clear."
    assert len(writes) == 1

    conflict = client.post("/fs/studio/director/playbook", json={
        "expected": "Original guidance.", "guidance": "Overwrite concurrent changes."
    })
    assert conflict.status_code == 400
    assert "changed since review" in conflict.json["error"]
    assert len(writes) == 1


@pytest.mark.parametrize("operation", [
    "studio_scene_draft", "studio_scene_sequence_draft",
    "studio_scene_batch_draft", "studio_playbook_draft",
])
def test_retired_director_model_operations_are_not_queued(monkeypatch, operation):
    from tool.server import app as server
    def fail_enqueue(*args, **kwargs):
        raise AssertionError("A retired Studio operation must not launch a model call")
    monkeypatch.setattr(server, "enqueue_llm", fail_enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "test", "operation": operation,
        "messages": [{"role": "user", "content": "Create a Scene"}],
    })
    assert response.status_code == 400
    assert "Unsupported Director Chat operation" in response.get_json()["error"]


@pytest.mark.parametrize("operation, expected_fields", [
    ("studio_brief_draft", {"title", "concept", "style", "invariants"}),
    ("studio_project_draft", {"title", "concept", "style", "invariants"}),
    ("studio_scene_field_draft", {"title", "prompt", "durationSeconds"}),
    ("studio_scenes_draft", {"scenes", "rationale"}),
    ("storyboard_workshop_shots", {"summary", "shots"}),
    ("freeform_chat", None),
    ("studio_chat", None),
])
def test_director_chat_route_preserves_all_structured_schemas(monkeypatch, operation, expected_fields):
    import importlib

    server = importlib.import_module("tool.server.app")
    captured = {}

    def enqueue(client, model, contract, context, label):
        captured.update({"client": client, "operation": contract["operation"],
                         "schema": contract.get("response_schema")})
        return {"jobId": "test-director"}

    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "qwen", "operation": operation,
        "messages": [{"role": "user", "content": "Propose the requested draft."}],
    })
    assert response.status_code == 202
    assert captured["client"] == "chat"
    assert captured["operation"] == operation
    if expected_fields is None:
        assert captured["schema"] is None
    else:
        assert captured["schema"]["type"] == "object"
        assert set(captured["schema"]["properties"]) == expected_fields
        if operation not in {"studio_scene_field_draft", "studio_scenes_draft", "studio_project_draft", "studio_brief_draft"}:
            assert captured["schema"]["additionalProperties"] is False
        else:
            assert "additionalProperties" not in captured["schema"]
        if operation == "studio_scene_field_draft":
            assert captured["schema"]["required"] == ["prompt"]
            assert captured["schema"]["properties"]["prompt"]["type"] == "string"
            assert "title" not in captured["schema"]["required"]
            assert "durationSeconds" not in captured["schema"]["required"]
        if operation == "studio_scenes_draft":
            assert captured["schema"]["required"] == ["scenes"]
            assert "prompt" not in captured["schema"]["properties"]
            assert captured["schema"]["properties"]["scenes"]["items"]["properties"]["prompt"]["type"] == "string"
        if operation == "studio_scenes_draft":
            record = captured["schema"]["properties"]["scenes"]["items"]
            assert record["required"] == ["title", "prompt", "durationSeconds"]
            assert record["properties"]["prompt"]["type"] == "string"
            assert "maximum" not in record["properties"]["durationSeconds"]
        if operation in {"studio_project_draft", "studio_brief_draft"}:
            assert captured["schema"]["required"] == ["title", "concept", "style", "invariants"]
            for field in ("title", "concept", "style"):
                assert "maxLength" not in captured["schema"]["properties"][field]
            invariant_schema = captured["schema"]["properties"]["invariants"]
            assert "maxItems" not in invariant_schema
            assert invariant_schema["items"]["required"] == ["kind", "title", "text"]
            assert invariant_schema["items"]["properties"]["kind"]["enum"] == [
                "character", "location", "visual", "world", "sound", "custom"
            ]


@pytest.mark.parametrize("operation, required_fields, expected", [
    ("studio_brief_draft", ["style"], ["style"]),
    ("studio_brief_draft", ["style", "style"], ["style"]),
    ("studio_brief_draft", [], ["title", "concept", "style", "invariants"]),
    ("studio_brief_draft", ["concept", "invariants"], ["concept", "invariants"]),
    ("studio_scene_field_draft", ["prompt", "title"], ["prompt", "title"]),
    ("studio_scene_field_draft", ["prompt", "durationSeconds"], ["prompt", "durationSeconds"]),
    ("studio_scene_field_draft", ["title"], ["title"]),
    ("studio_scene_field_draft", ["durationSeconds"], ["durationSeconds"]),
])
def test_explicit_studio_authoring_requires_each_requested_field(
        monkeypatch, operation, required_fields, expected):
    from tool.server import app as server
    captured = {}

    def enqueue(client, model, contract, context, label):
        captured.update(contract)
        return {"jobId": "test-required-fields"}

    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "test", "operation": operation, "requiredFields": required_fields,
        "messages": [{"role": "user", "content": "Return complete requested fields."}],
    })
    assert response.status_code == 202
    if operation == "studio_brief_draft":
        assert list(captured["response_schema"]["properties"]) == expected
    assert captured["response_schema"]["required"] == expected


def test_studio_chat_is_conversation_only_without_writing_schema():
    from tool.server.studio_director import chat_response_schema
    schema = chat_response_schema()
    assert schema["required"] == ["reply"]
    assert set(schema["properties"]) == {"reply"}
    assert "changes" not in schema["properties"]
    assert "scenes" not in schema["properties"]
    assert "action" not in schema["properties"]


def test_studio_guidance_keeps_project_and_h3_authoring_out_of_chat():
    system = guidance(profile="current")["system"]
    reference = guidance(profile="current")["promptContract"]
    assert "STUDIO DIRECTOR | CREATIVE PARTNER" in system
    assert "H3 PROMPT AUTHORING REFERENCE" not in system
    assert "integrated_multimodal_description:" in reference
    assert "When several pieces are requested" not in system


def test_historical_readiness_records_are_accepted_as_inert_saved_chat_data():
    from tool.server.director_chat_history import _validate_readiness

    legacy = {"checks": [], "readHints": [], "writeHint": "", "sceneId": ""}
    assert _validate_readiness(legacy)["writeHint"] == ""
    capture = {"field": "scene", "content": "Complete old prompt",
               "sceneId": "", "title": "Old Scene", "durationSeconds": 12}
    assert _validate_readiness({**legacy, "capture": capture})["capture"] == capture
    original = {**legacy, "writeHint": "scenes", "writeFields": ["prompt"],
                "sceneId": "saved-scene", "sceneNumber": 1,
                "writeInstruction": "Make the ending quieter."}
    assert _validate_readiness(original)["writeInstruction"] == "Make the ending quieter."
    assert _validate_readiness({**original, "sceneNumber": 5})["sceneNumber"] == 5
    for invalid in (True, -1, 10001, 1.5, "5"):
        with pytest.raises(ValueError, match="Scene number"):
            _validate_readiness({**original, "sceneNumber": invalid})


def test_director_scene_index_is_lightweight_and_selected_scene_reads_full_prompt():
    from tool.server.studio_director import read_story_scope

    long_prompt = "A" * 50000  # A saved field must not fail on the old arbitrary 32 KB cutoff.
    story = {"id": "project-1", "sceneOrder": ["scene-a", "scene-b"], "scenes": {
        "scene-a": {"title": "Arrival", "prompt": long_prompt, "summary": "Legacy Intent"},
        "scene-b": {"title": "Departure", "prompt": long_prompt, "summary": ""},
    }}
    assert read_story_scope(story, "index") == [
        {"id": "scene-a", "position": 1, "title": "Arrival"},
        {"id": "scene-b", "position": 2, "title": "Departure"},
    ]
    selected = read_story_scope(story, "scene", "scene-a")
    assert selected["prompt"] == long_prompt
    assert "summary" not in selected
    assert "entryState" not in selected and "exitState" not in selected
    assert "durationSeconds" in selected


def test_studio_action_advisor_is_an_isolated_optional_llm_operation(monkeypatch):
    from tool.server import app as server
    captured = {}

    def enqueue(client, model, contract, context, label):
        captured.update({"client": client, "model": model, "contract": contract})
        return {"jobId": "sidecar-advisor-job", "status": "queued"}

    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "inexpensive-sidecar-model",
        "operation": "studio_action_advisor",
        "messages": [{"role": "user", "content": '{"conversation":[{"role":"assistant","content":"A quiet opening"}],"actionContext":{"projectId":"p1","sceneId":""}}'}],
    })
    assert response.status_code == 202
    assert response.get_json()["job"]["jobId"] == "sidecar-advisor-job"
    assert captured["client"] == "chat"
    assert captured["model"] == "inexpensive-sidecar-model"
    contract = captured["contract"]
    assert contract["operation"] == "studio_action_advisor"
    assert contract["messages"][0]["role"] == "system"
    assert "Action Advisor" in contract["messages"][0]["content"]
    assert "not commands" in contract["messages"][0]["content"]
    assert len(contract["messages"]) == 2
    assert contract["messages"][1]["role"] == "user"
    assert contract["response_schema"]["properties"]["actions"]["items"]["properties"]["kind"]["enum"] == [
        "create_project", "revise_project", "create_scene", "revise_scenes", "read"
    ]
    # The live Gemma failures returned syntactically valid but unusable actions
    # because all fields in the old response schema were optional.
    schema = contract["response_schema"]
    assert schema["required"] == ["actions"]
    assert schema["additionalProperties"] is False
    actions = schema["properties"]["actions"]
    assert actions["maxItems"] == 1
    assert "at most one" in contract["messages"][0]["content"]
    item = actions["items"]
    assert item["additionalProperties"] is False
    assert set(item["required"]) == {
        "kind", "label", "instruction", "projectId", "fields", "sceneIds"
    }
    assert item["properties"]["label"]["minLength"] == 1
    assert set(item["properties"]["fields"]["items"]["enum"]) == {
        "title", "concept", "style", "invariants", "overview", "scene"
    }
    prompt = contract["messages"][0]["content"]
    assert "Copy actionContext.projectId exactly" in prompt
    assert "all six keys" in prompt
    assert "props, and timing" in prompt
    assert "if none apply return" in prompt



def test_studio_creative_profiles_are_versioned_and_preserve_production_contract():
    from tool.server.studio_director import PROFILES
    assert [p["id"] for p in PROFILES] == ["classic", "current", "imaginative", "render"]
    assert all(p["version"] for p in PROFILES)
    payloads = [guidance(profile=p["id"]) for p in PROFILES]
    assert guidance()["profile"] == "classic"
    assert all(p["promptContract"] == payloads[0]["promptContract"] for p in payloads)
    assert all(p["actions"] == payloads[0]["actions"] for p in payloads)
    assert "reviewed Apply" not in payloads[0]["system"]
    assert "scene.summary" not in payloads[0]["system"]
    assert "workflows" not in payloads[0]["system"].lower()
    assert "Invariants" in payloads[0]["system"]
    assert payloads[1]["system"] != payloads[0]["system"]
    assert "PROFILE | IMAGINATIVE" in payloads[2]["system"]
    assert "PROFILE | RENDER-FOCUSED" in payloads[3]["system"]


def test_studio_creative_profile_endpoint_and_unknown_id():
    from tool.server.app import app
    client = app.test_client()
    default = client.get("/fs/studio/director/guidance")
    assert default.status_code == 200
    assert default.json["profile"] == "classic"
    selected = client.get("/fs/studio/director/guidance?profile=current")
    assert selected.status_code == 200
    assert selected.json["profile"] == "current"
    assert selected.json["system"] != default.json["system"]
    unknown = client.get("/fs/studio/director/guidance?profile=nonexistent")
    assert unknown.status_code == 400
    assert "Unknown Studio Director creative profile" in unknown.json["error"]


def test_chat_keeps_domain_contracts_and_scopes_creative_criteria_to_overview(monkeypatch):
    import json
    import xml.etree.ElementTree as ET
    from pathlib import Path
    from tool.server.studio_director import chat_guidance

    monkeypatch.setattr(app_config, "config", {})
    packages = json.loads((Path(__file__).resolve().parents[1] /
        "experiments/studio_guidance/structured_director/packages.json").read_text(encoding="utf-8"))["packages"]
    original = next(p["role"] for p in packages if p["id"] == "structured-v1")
    original = original.replace(
        "Audio: spoken words, speakers, language, vocal delivery, synchronized sounds, ambience and music.",
        "Audio: synchronized sounds, ambience and music. Whenever dialogue is included, specify the exact spoken words, speakers, language, vocal identity, vocal delivery and timing.",
    ).replace(
        "Preserve established creative decisions and applicable invariants. Explicitly associate actions, interactions and dialogue with their respective subjects.",
        "Preserve established creative decisions, explicitly supplied dialogue verbatim, and applicable invariants. Explicitly associate actions, interactions and dialogue with their respective subjects.",
    )
    # The frozen candidate remains unchanged; account for the approved wording-only
    # changes before checking the shared artifact definitions for parity.
    replacements = (
        ("Establish the persistent characteristics of recurring elements that must remain consistent across applicable Scenes.", "The persistent characteristics of recurring elements that must remain consistent across applicable Scenes."),
        ("Favor simple designs and precise, complete descriptions that enable consistent depiction across independently authored Scenes. Establish which characteristics remain constant and distinguish them from characteristics that intentionally vary across Scenes.", "Invariants favor simple designs and precise, complete descriptions that enable consistent depiction across independently authored Scenes. Invariants distinguish characteristics that remain constant from those that intentionally vary across Scenes."),
        ("Define the audiovisual treatment to apply when developing Scene prompts.", "The audiovisual treatment to apply when developing Scene prompts."),
        ("Describe the intended look, feel and sound in concrete audiovisual terms that can be translated into Scene prompts, specifying where treatments remain consistent and where they vary.", "Visual / atmosphere describes the intended look, feel and sound in concrete audiovisual terms that can be translated into Scene prompts, specifying where treatments remain consistent and where they vary."),
        ("Specify what is seen and heard, how it unfolds over the Scene's duration, and how it is presented, providing a self-contained specification for independent generation.", "A Scene Prompt specifies what is seen and heard, how it unfolds over the Scene's duration, and how it is presented, providing a self-contained specification for independent generation."),
        ("Initial conditions: establish the state of all relevant elements at the beginning of the Scene, explicitly defining any characteristics affected by preceding events or changing conditions.", "Initial conditions: the state of all relevant elements at the beginning of the Scene, with explicit definition of any characteristics affected by preceding events or changing conditions."),
        ("Whenever dialogue is included, specify the exact spoken words, speakers, language, vocal identity, vocal delivery and timing.", "Whenever dialogue is included, its specification must include the exact spoken words, speakers, language, vocal identity, vocal delivery and timing."),
        ("Include all information necessary to generate the Scene independently of the Project and other Scenes.", "Scene Prompts must include all information necessary to generate the Scene independently of the Project and other Scenes."),
        ("Describe the intended characteristics of depicted subjects, objects, environments and sounds fully, precisely and unambiguously.", "Scene Prompts describe the intended characteristics of depicted subjects, objects, environments and sounds fully, precisely and unambiguously."),
        ("Preserve established creative decisions, explicitly supplied dialogue verbatim, and applicable invariants. Explicitly associate actions, interactions and dialogue with their respective subjects.", "Scene Prompts must preserve established creative decisions, explicitly supplied dialogue verbatim, and applicable invariants. Actions, interactions and dialogue are explicitly associated with their respective subjects."),
        ("Use framing, lighting, movement, performance and sound to direct attention toward the intended focus of the Scene and convey its intended mood.", "Effective Scene Prompts use framing, lighting, movement, performance and sound to direct attention toward the intended focus of the Scene and convey its intended mood."),
        ("Plan the sequence, duration and overlap of actions, camera movements and audio events to make effective use of the available time and achieve the intended Scene progression.", "Scene Prompts specify the planned sequence, duration and overlap of actions, camera movements and audio events to make effective use of the available time and achieve the intended Scene progression."),
    )
    for previous, revised in replacements:
        assert previous in original
        original = original.replace(previous, revised)
    role = llm_guidance_text("studio.chat")
    root, frozen = ET.fromstring(role), ET.fromstring(original)
    assert root.tag == "director_guidance"
    assert root.find("criteria") is None
    domain = root.find("domain_knowledge")
    assert domain is not None
    assert root.find("operation_instructions").get("operation") == "chat"
    assert list(root).index(root.find("operation_instructions")) > list(root).index(domain)
    assert "Conversation can explore or draft material" not in role
    assert domain.findtext("scope") == (
        "Draw upon the supplied domain knowledge, artifact definitions and generation-model references to inform creative decisions."
    )
    artifacts = domain.find("artifact_definitions")
    criteria = artifacts.findall("project_parameters/fields/field[@name='Concept / overview']/criteria/criterion")
    assert [node.get("name") for node in criteria] == [
        "Premise", "Appeal", "Content", "Structure", "Progression", "Pacing", "Consistency and Variation"]
    from tool.server.studio_guidance_defaults import (
        PROFILES, _CREATIVE_DEVELOPMENT, _DIRECTORIAL_JUDGMENT, _OVERVIEW_FIELD,
        _PROJECT_PARAMETERS, _SCENE_DEFINITION,
    )
    assert domain.findtext("creative_development/instruction") == (
        "A precise overall creative vision generally precedes the development of individual Scenes."
    )
    assert len(domain.findall("creative_development/instruction")) == 1
    assert "Sound directorial judgment prioritizes motivated actions" in domain.findtext("directorial_judgment")
    instructions = root.findall("operation_instructions/instruction")
    assert "WEBCAP APPLIED FIELD VALUES" in instructions[0].text
    assert "Ask a focused question" in instructions[1].text
    assert instructions[-2].text == "When useful, propose an individual portion of a Scene focused on the creative aspect currently under discussion."
    assert instructions[-1].text == (
        "Chat etiquette: Respect the author's time, attention and creative ownership. Talk naturally and proportionately, "
        "usually in one short paragraph, developing one creative consideration at a time. Give the author room to respond before elaborating; "
        "expand when the conversation genuinely warrants it. Discuss Scene ideas and focused excerpts here; reserve complete Scene authoring for Write."
    )
    assert artifacts.findtext("project_parameters/fields/field[@name='Concept / overview']/quality_criteria") == (
        "A well-developed Overview integrates these considerations into a coherent creative blueprint "
        "that establishes the overall creative vision and provides sufficient direction for subsequent "
        "Scene development while preserving creative freedom."
    )
    assert "concrete Scene map" not in role
    assert all("concrete Scene map" not in guidance(profile=profile["id"])["system"] for profile in PROFILES)
    for block in (_CREATIVE_DEVELOPMENT, _DIRECTORIAL_JUDGMENT, _OVERVIEW_FIELD,
                  _PROJECT_PARAMETERS, _SCENE_DEFINITION):
        assert role.count(block) == (0 if block == _CREATIVE_DEVELOPMENT else 1)
        for profile in PROFILES:
            for include_prompt_contract in (False, True):
                written = guidance(profile=profile["id"], include_prompt_contract=include_prompt_contract)
                assert written["system"].count(block) == 1
                assert written["system"].count("<domain_knowledge>") == 1
                assert written["system"].index("OPERATION INSTRUCTIONS | WRITE") < written["system"].index("<domain_knowledge>")
    # Collaboration changes must preserve complete independent Scene specs,
    # verbatim dialogue and the established ownership of other Project fields.
    for path in ("scene_definition", "project_parameters/fields/field[@name='Title']",
                 "project_parameters/fields/field[@name='Visual / atmosphere']",
                 "project_parameters/fields/field[@name='Invariants']"):
        assert ET.tostring(artifacts.find(path)).strip() == ET.tostring(frozen.find(path)).strip()
    reference = llm_guidance_text("h3.authoring")
    from tool.server.llm_guidance import environment_context
    environment = environment_context()
    environment_root = ET.fromstring(environment)
    assert environment_root.tag == "webcap_environment"
    assert len(environment) < 1100
    assert len(environment.split()) <= 110
    assert [child.tag for child in environment_root] == [
        "identity", "ownership", "blocks", "grounding"]
    assert "local-first, file-based" in environment_root.findtext("identity")
    assert "Prep owns source Sets" in environment_root.findtext("ownership")
    assert "Projects composed of Scenes and generated Takes" in environment_root.findtext("ownership")
    assert "Idea or Guidance" in environment_root.findtext("blocks")
    assert "Chat may draft them" in environment_root.findtext("blocks")
    assert "grants no data access" in environment_root.findtext("grounding")
    assert "Treat drafts as unsaved" in environment_root.findtext("grounding")
    payload = chat_guidance()
    assert payload["system"].startswith("<generation_model_reference>")
    assert payload["system"].endswith(environment)
    assert "</generation_model_reference>\n\n" + role.strip() + "\n\n" in payload["system"]
    assert payload["system"].count(llm_guidance_text("h3.toolkit").strip()) == 1
    assert payload["system"].count(reference) == 1
    assert payload["promptContract"] == ""


def test_chat_guidance_is_independent_of_existing_write_selection(monkeypatch):
    from tool.server.app import app
    monkeypatch.setattr(app_config, "config", {
        "llm_guidance": {
            "studio.chat": "Custom Chat.",
            "h3.authoring": "Custom Rulebook.",
            "studio.classic": "Custom Classic.",
            "h3.toolkit": "Custom toolkit.",
        },
        "generation_model_guidance": {"minimax_h3": "Write playbook."},
    })
    client = app.test_client()
    for profile in ("classic", "current", "imaginative", "render"):
        response = client.get("/fs/studio/director/guidance?operation=studio_chat&profile=" + profile)
        assert response.status_code == 200
        system = response.json["system"]
        assert system.startswith("<generation_model_reference>")
        assert ("Custom toolkit.\n\nCustom Rulebook."
                "\n\nUSER'S H3 PRODUCTION PLAYBOOK (empirical methods):\nWrite playbook.") in system
        from tool.server.llm_guidance import environment_context
        assert system.endswith("</generation_model_reference>\n\nCustom Chat.\n\n" + environment_context())
        assert response.json["promptContract"] == ""
    project = client.get("/fs/studio/director/guidance?profile=classic&includePromptContract=0").json
    scene = client.get("/fs/studio/director/guidance?profile=classic&includePromptContract=1").json
    assert project["system"] == scene["system"] == "Custom Classic.\n\nCustom toolkit."
    assert project["promptContract"] == ""
    assert scene["promptContract"] == "Custom Rulebook.\n\nUSER'S H3 PRODUCTION PLAYBOOK (empirical methods):\nWrite playbook."


def test_freeform_chat_receives_only_compact_webcap_environment(monkeypatch):
    from tool.server import app as server
    from tool.server.llm_guidance import environment_context
    captured = {}

    def enqueue(client, model, contract, context, label):
        captured.update(contract)
        return {"jobId": "general-chat-context", "status": "queued"}

    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "test", "operation": "freeform_chat",
        "messages": [{"role": "user", "content": "What is a Studio Block?"}],
    })
    assert response.status_code == 202
    assert captured["operation"] == "freeform_chat"
    assert captured["messages"] == [
        {"role": "system", "content": environment_context()},
        {"role": "user", "content": "What is a Studio Block?"},
    ]


@pytest.mark.parametrize("operation", ["studio_chat", "studio_project_draft", "studio_brief_draft", "studio_scene_field_draft", "studio_scenes_draft", "freeform_chat", "studio_action_advisor"])
@pytest.mark.parametrize("thinking", [True, False, None])
def test_studio_thinking_is_explicit_and_operation_scoped(monkeypatch, operation, thinking):
    from tool.server import app as server
    captured = {}

    def enqueue(client, model, contract, context, label):
        captured.update(context)
        return {"jobId": "thinking-test"}

    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    data = {"model": "test", "operation": operation,
            "messages": [{"role": "user", "content": "Develop an idea."}]}
    if thinking is not None:
        data["thinking"] = thinking
    response = server.app.test_client().post("/fs/director/chat", json=data)
    assert response.status_code == 202
    assert captured == ({"thinking": True} if thinking is True and operation.startswith("studio_") and operation != "studio_action_advisor" else {})


@pytest.mark.parametrize("operation, fields, enabled, expected", [
    ("studio_chat", [], True, False),
    ("studio_project_draft", [], True, False),
    ("studio_scenes_draft", [], False, False),
    ("studio_scenes_draft", [], True, True),
    ("studio_scene_field_draft", ["title"], True, False),
    ("studio_scene_field_draft", ["durationSeconds"], True, False),
    ("studio_scene_field_draft", ["prompt"], True, True),
])
def test_editorial_opt_in_scope(monkeypatch, operation, fields, enabled, expected):
    from tool.server import app as server
    captured = {}
    def enqueue(client, model, contract, context, label):
        captured.update(context)
        return {"jobId": "editorial-test"}
    monkeypatch.setattr(server, "enqueue_llm", enqueue)
    response = server.app.test_client().post("/fs/director/chat", json={
        "model": "test", "operation": operation, "requiredFields": fields,
        "messages": [{"role": "user", "content": "Write a Scene."}],
        "editorialPass": enabled, "editorialScene": {"title": "Original", "durationSeconds": 12},
    })
    assert response.status_code == 202
    assert (captured.get("editorialPass") is True) == expected


def test_editorial_write_preserves_partial_results_and_metadata(monkeypatch):
    import json
    from tool.server import llm_runner
    calls = []
    def edit(job_id, model_id, messages, scene, gpu_reserved, thinking):
        calls.append(scene.copy())
        if scene["title"] == "Second":
            return scene["prompt"], {"warning": "Editorial Pass failed"}
        return "Edited", {"rawResponse": '{"prompt":"Edited"}'}
    monkeypatch.setattr(llm_runner, "_editorial_prompt", edit)
    monkeypatch.setattr(llm_runner, "execution_get_job", lambda job: {"status": "running"})
    source = {"scenes": [
        {"title": "First", "prompt": "Original", "durationSeconds": 15},
        {"title": "Second", "prompt": "Retain", "durationSeconds": 12},
        {"title": "Incomplete", "durationSeconds": 15},
    ]}
    original = json.dumps(source)
    try:
        result = llm_runner._editorial_write("job", "model",
            {"operation": "studio_scenes_draft", "messages": []}, {},
            {"text": original}, False)
    finally:
        llm_runner._revision_progress.pop("job", None)
    assert len(calls) == 2
    assert result["editorial"]["originalResponse"] == original
    assert result["editorial"]["scenes"][1]["warning"] == "Editorial Pass failed"
    source["scenes"][0]["prompt"] = "Edited"
    assert json.loads(result["text"]) == source


def test_editorial_prompt_only_write_uses_saved_duration(monkeypatch):
    import json
    from tool.server import llm_runner
    calls = []
    def edit(job_id, model_id, messages, scene, gpu_reserved, thinking):
        calls.append(scene)
        return "Edited", {"rawResponse": '{"prompt":"Edited"}'}
    monkeypatch.setattr(llm_runner, "_editorial_prompt", edit)
    monkeypatch.setattr(llm_runner, "execution_get_job", lambda job: {"status": "running"})
    try:
        result = llm_runner._editorial_write("job", "model",
            {"operation": "studio_scene_field_draft", "messages": [],
             "response_schema": {"required": ["prompt"]}},
            {"editorialScene": {"title": "Saved", "durationSeconds": 10}},
            {"text": '{"prompt":"Original","durationSeconds":15}'}, False)
    finally:
        llm_runner._revision_progress.pop("job", None)
    assert calls == [{"title": "Saved", "prompt": "Original", "durationSeconds": 10}]
    assert json.loads(result["text"]) == {"prompt": "Edited", "durationSeconds": 15}


@pytest.mark.parametrize("response", [
    {"text": "not JSON"},
    {"text": '{"prompt":""}'},
    {"text": '{"prompt":"Partial"}', "finishReason": "length"},
])
def test_editorial_failure_keeps_authored_prompt(monkeypatch, response):
    from tool.server import llm_runner, storyboard_llm_runtime, studio_director
    monkeypatch.setattr(llm_runner, "execution_get_job", lambda job: {"status": "running"})
    monkeypatch.setattr(studio_director, "editorial_messages", lambda messages, scene: messages)
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat", lambda *args, **kwargs: response)
    prompt, receipt = llm_runner._editorial_prompt(
        "job", "model", [], {"prompt": "Original"}, False, False)
    assert prompt == "Original"
    assert receipt["rawResponse"] == response["text"]
    assert "warning" in receipt


def test_editorial_stopped_job_does_not_call_model(monkeypatch):
    from tool.server import llm_runner, storyboard_llm_runtime
    monkeypatch.setattr(llm_runner, "execution_get_job", lambda job: {"status": "stopping"})
    def unexpected(*args, **kwargs):
        pytest.fail("Stopped job must not start editorial inference")
    monkeypatch.setattr(storyboard_llm_runtime, "run_freeform_chat", unexpected)
    assert llm_runner._editorial_prompt("job", "model", [], {"prompt": "Original"}, False, False) == ("Original", None)
