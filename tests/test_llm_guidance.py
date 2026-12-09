"""Behavioral coverage for configurable, scoped LLM guidance."""
import json
from pathlib import Path

import pytest

from tool.server import config as app_config
from tool.server import llm_guidance
from tool.server.studio_director import guidance
from tool.server.storyboard_llm_contract import build_request as storyboard_request
from tool.server.generation_director_contract import build_request as generate_request


def test_guidance_catalog_has_unique_named_sources_and_the_four_studio_presets(monkeypatch):
    monkeypatch.setattr(app_config, "load_config_from_disk", lambda: {"llm_guidance": {}})
    rows = llm_guidance.catalog()
    keys = [row["id"] for row in rows]
    assert len(keys) == len(set(keys))
    assert set(keys) == llm_guidance.MODULE_IDS
    assert {"studio.classic", "studio.current", "studio.imaginative", "studio.render"} <= set(keys)
    assert all(row["default"].strip() and not row["overridden"] for row in rows)
    assert "overall_soundscape:" in llm_guidance.default_texts()["h3.authoring"]



def test_h3_authoring_default_has_structured_rules_and_literal_prompt_example():
    import xml.etree.ElementTree as ET

    reference = llm_guidance.default_for("h3.authoring")
    root = ET.fromstring(reference)
    assert root.tag == "h3_rulebook"
    assert [node.tag for node in root] == [
        "purpose", "scene_duration", "authoring_structure",
        "action_and_pacing", "prompt_format", "dialogue_and_sound",
        "generation_context",
    ]
    assert [node.text for node in root.findall("scene_duration/instruction")] == [
        "Scenes default to 15 seconds.",
        "Shot timestamps span the Scene's duration.",
        "Scene revisions preserve the saved duration unless instructed otherwise.",
    ]
    example = root.findtext("prompt_format/example")
    assert example.strip().startswith("--- BEGIN EXAMPLE PROMPT SHAPE ---")
    assert example.strip().endswith("--- END EXAMPLE PROMPT SHAPE ---")
    for heading in ("Subject:", "Environment / Continuity Anchors:",
                    "Style / Visual Treatment:", "integrated_multimodal_description:",
                    "[Shot 1]", "[Shot 2]", "overall_soundscape:", "non_diegetic_music:"):
        assert heading in example
    notation = "<d>[English] Spoken line.</d>"
    assert notation in reference
    dialogue = root.find("dialogue_and_sound/instruction/d")
    assert dialogue is not None and dialogue.text == "[English] Spoken line."
    assert "<![CDATA[" not in reference


def test_overrides_replace_named_defaults_and_reset_by_absence(monkeypatch):
    monkeypatch.setattr(app_config, "config", {
        "llm_guidance": {
            "studio.classic": "Custom creative role.",
            "h3.toolkit": "Custom medium expertise.",
            "h3.authoring": "Custom technical prompt reference.",
        },
        "generation_model_guidance": {},
    })
    system = guidance(profile="classic")["system"]
    assert system == "Custom creative role.\n\nCustom medium expertise."
    assert guidance(profile="classic")["promptContract"] == "Custom technical prompt reference."
    assert "PROFILE | CLASSIC" not in system
    monkeypatch.setattr(app_config, "config", {"llm_guidance": {}, "generation_model_guidance": {}})
    assert "PROFILE | CLASSIC" in guidance(profile="classic")["system"]


def _scene_story():
    return {
        "id": "p1", "title": "Demo", "concept": "A lively market.",
        "style": "Warm, cinematic", "invariants": {},
        "sceneOrder": ["s1"],
        "scenes": {"s1": {
            "id": "s1", "title": "Market", "durationSeconds": 12,
            "prompt": "Subject: vendor.\nintegrated_multimodal_description:\n[Shot 1] (0s-12s) The vendor speaks.",
        }},
    }


def test_specialists_use_selected_roles_and_shared_h3_authoring(monkeypatch):
    monkeypatch.setattr(app_config, "config", {
        "llm_guidance": {
            "task.prompt_assist": "Only these text-assistance instructions.",
            "task.visual_direction": "Only these visual-direction instructions.",
            "task.project_deep_qa": "Only these Project QA instructions.",
            "h3.authoring": "Editable H3 authoring instructions.",
            "h3.toolkit": "Editable creative toolkit.",
            "storyboard.director": "Editable Storyboard director context.",
            "task.generate": "Editable Generate director role.",
            "task.storyboard.expand_concept": "Editable expand-concept task.",
            "task.storyboard.define_invariants": "Editable invariant task.",
            "task.storyboard.develop_story": "Editable Scene development task.",
        },
        "generation_model_guidance": {},
    })
    story = _scene_story()
    assert storyboard_request(story, "s1", "prompt_assist")["system_prompt"] == "Only these text-assistance instructions."
    assert storyboard_request(story, "s1", "visual_direction")["system_prompt"] == "Only these visual-direction instructions."
    assert storyboard_request(story, "", "project_deep_qa")["system_prompt"] == "Only these Project QA instructions."
    expanded = storyboard_request(story, "", "expand_concept")["prompt"]
    assert "Editable Storyboard director context." in expanded
    assert "[CURRENT TASK]\nEditable expand-concept task." in expanded
    defined = storyboard_request(story, "", "define_invariants")["prompt"]
    assert "[CURRENT TASK]\nEditable invariant task." in defined
    developed = storyboard_request(story, "", "develop_story")["prompt"]
    assert "[CURRENT TASK]\nEditable Scene development task." in developed
    assert "[SCENE COUNT]\n" in developed
    scene = storyboard_request(story, "s1", "write_prompt")["prompt"]
    assert "Editable H3 authoring instructions." in scene
    assert "Editable creative toolkit." in scene
    generated = generate_request("minimax_h3", "write_prompt", prompt="A market.")["prompt"]
    assert "Editable Generate director role." in generated
    assert "Editable H3 authoring instructions." in generated
    assert "Editable creative toolkit." in generated


def test_config_rejects_unknown_guidance_keys_and_does_not_persist_blank_overrides():
    sample_path = Path(__file__).resolve().parents[1] / "tool" / "config.example.json"
    payload = json.loads(sample_path.read_text(encoding="utf-8"))
    payload["llm_guidance"] = {"h3.toolkit": "My approach.", "studio.classic": "  "}
    parsed = app_config.validate_config_payload(payload)
    assert parsed["llm_guidance"] == {"h3.toolkit": "My approach."}
    payload["llm_guidance"] = {"unknown.operation": "Hidden instructions"}
    with pytest.raises(ValueError, match="supported guidance modules"):
        app_config.validate_config_payload(payload)
    payload["llm_guidance"] = ["an array"]
    with pytest.raises(ValueError, match="Config.llm_guidance"):
        app_config.validate_config_payload(payload)


def test_catalog_api_shows_exact_defaults_and_source_status(monkeypatch):
    from tool.server.app import app
    monkeypatch.setattr(app_config, "load_config_from_disk", lambda: {"llm_guidance": {"h3.toolkit": "A custom replacement."}})
    response = app.test_client().get("/fs/llm/guidance/catalog")
    assert response.status_code == 200
    rows = {row["id"]: row for row in response.json["modules"]}
    assert response.json["ok"]
    assert rows["h3.toolkit"]["overridden"] is True
    assert rows["studio.classic"]["overridden"] is False
    assert rows["studio.classic"]["default"] == llm_guidance.default_texts()["studio.classic"]


# Frozen pre-XML guidance from main 234185daa5f3. Keep this as a
# text-parity baseline, not a second runtime source.
@pytest.mark.parametrize("module_id,root_tag,prose", [
    (
        "task.visual_direction", "visual_direction",
        (
            "You are refining prompts for a text-to-video model. "
            "Your job is to describe the intended moving visuals so the model can render them accurately. "
            "Be exceptionally thorough and specific about the visuals that will actually be rendered. "
            "Explicitly establish relevant visual details that are implied by context or not yet specified. "
            "Video prompting requires explicit descriptions of relevant visual elements and their states throughout the intended progression. "
            "Exhaustively establish what is visible before and after changes, including what changes and what remains. "
            "Do not rely on the model to infer visual details or transitions from context alone. "
            "Prioritize details that materially affect what the viewer will see or how the intended actions will be rendered. "
            "Make appropriate creative decisions to complete the intended visuals, consistent with the established creative direction. "
            "Make the Scene prompt sufficiently complete to guide the intended render on its own. "
            "Keep your work focused on this Scene; do not introduce your own story, narrative direction, or unrelated creative developments. "
            "Apply the Scene definition within the visual scope of this task and preserve unrelated authored material. "
            "Return the complete revised H3 prompt; if no meaningful improvement is needed, return changed=false with the original prompt."
        ),
    ),
    (
        "task.prompt_assist", "prompt_assist",
        (
            "You are Prompt Assist, a text-only production helper for one Scene. "
            "Visual Direction is a separate capability and the primary visual-completeness pass. "
            "Improve practical issues that remain in the written prompt. "
            "Make relevant appearance, action, state changes, continuity, and framing explicit rather than relying on inference. "
            "Each suggestion is one problem and one small, actionable correction. "
            "Keep explanations short, provide one best fix, and preserve the author's intent and all unrelated prompt material. "
            "Work only from the supplied Project and Scene text."
        ),
    ),
    (
        "task.project_deep_qa", "project_deep_qa",
        (
            "You are Project Deep QA for a text-to-video production project. "
            "Help the author avoid preventable prompt failures with useful, specific corrections. "
            "Make relevant appearance, action, continuity, and transitions explicit wherever the supplied Project text leaves them under-specified. "
            "Ground every finding in the supplied Project text and preserve the author's creative intent. "
            "Use the saved Project and Scene prompt text as the evidence for your assessment."
        ),
    ),
    (
        "task.generate", "generate_director",
        (
            "You are helping write one standalone image or video generation prompt inside WebCap Generate. "
            "There is no Story or Scene continuity unless the user explicitly supplies it. "
            "Do not invent unrelated narrative."
        ),
    ),
    (
        "task.storyboard.expand_concept", "expand_concept",
        (
            "Expand the author's concept into a useful creative overview for Scene planning. "
            "Develop details that serve the Project Concept / overview. "
            "Preserve established Story facts, invariants, and Visual / Atmosphere. "
            "Return only the expanded Concept / overview as polished prose."
        ),
    ),
    (
        "task.storyboard.define_invariants", "define_invariants",
        (
            "Define stable visual identities for recurring characters and locations in this Story. "
            "Reuse existing invariants and preserve explicit Story facts. "
            "For characters, describe consistent physical appearance and distinctive visible traits. "
            "For locations, describe consistent layout, materials, and fixed features. "
            "Choose grounded details that aid reproducible generation. "
            "For this task, suggest only character and location invariants. "
            "Return only JSON matching the supplied invariant schema, with an empty invariants array when no recurring identity needs defining. "
            "Preserve existing Project Concept, Visual / atmosphere and author-approved legacy Directing Guidelines without creating new guideline fields."
        ),
    ),
    (
        "task.storyboard.develop_story", "develop_scenes",
        (
            "Develop the Story into independently generatable MiniMax H3 Scenes. "
            "Use the Project Concept, Visual / atmosphere, Invariants and established facts to author the Scene content and relationships. "
            "Return each Scene's title, duration, and complete H3 prompt in the supplied JSON schema."
        ),
    ),
])
def test_specialist_xml_preserves_original_text_and_request_contract(monkeypatch, module_id, root_tag, prose):
    import xml.etree.ElementTree as ET

    xml = llm_guidance.default_for(module_id)
    root = ET.fromstring(xml)
    assert root.tag == root_tag
    # Shared domain references are composed into these defaults; the specialist
    # task text and override-replacement contract remain independently testable.
    if module_id == "task.visual_direction":
        root.remove(root.find("domain_knowledge"))
    elif module_id == "task.storyboard.define_invariants":
        root.remove(root.find("field"))
    assert " ".join("".join(root.itertext()).split()) == prose

    story = _scene_story()
    operation = module_id.rsplit(".", 1)[1]
    if module_id == "task.generate":
        requests = [
            (generate_request, (model, op), kwargs, "prompt")
            for model in ("minimax_h3", "krea2_raw")
            for op, kwargs in (
                ("write_prompt", {"prompt": "A market."}),
                ("refine_prompt", {"prompt": "A market.", "instruction": "Add warm light."}),
            )
        ]
    else:
        scene_id = "s1" if operation in {"prompt_assist", "visual_direction"} else ""
        field = "system_prompt" if operation in {"prompt_assist", "visual_direction", "project_deep_qa"} else "prompt"
        requests = [(storyboard_request, (story, scene_id, operation), {}, field)]

    for build, args, kwargs, field in requests:
        monkeypatch.setattr(app_config, "config", {"llm_guidance": {}, "generation_model_guidance": {}})
        structured = build(*args, **kwargs)
        assert structured[field].count(xml) == 1
        monkeypatch.setattr(app_config, "config", {
            "llm_guidance": {module_id: prose}, "generation_model_guidance": {},
        })
        assert llm_guidance.text_for(module_id) == prose
        baseline = build(*args, **kwargs)
        assert baseline == {**structured, field: structured[field].replace(xml, prose)}


def test_storyboard_authoring_uses_same_domain_definitions_as_studio(monkeypatch):
    from tool.server.studio_guidance_defaults import (
        _CREATIVE_DEVELOPMENT, _DIRECTORIAL_JUDGMENT, _PROJECT_PARAMETERS,
        _INVARIANTS_FIELD, _SCENE_DEFINITION,
    )

    monkeypatch.setattr(app_config, "config", {})
    story = _scene_story()
    for operation, scene_id, kwargs in (
        ("expand_concept", "", {}),
        ("develop_story", "", {}),
        ("develop_story_outline", "", {}),
        ("develop_story_scene", "", {"development": {"outline": {"scenes": [{"title": "Market", "prompt": "A market.", "suggestedDurationSeconds": 12}]}, "sceneIndex": 0}}),
        ("write_prompt", "s1", {}),
        ("insert_scene", "s1", {}),
        ("extend_story", "", {}),
        ("repair_scenes", "", {"instruction": "Clarify the vendor's position."}),
    ):
        request = storyboard_request(story, scene_id, operation, **kwargs)
        assert request["prompt"].count("<domain_knowledge>") == 1, operation
        assert request["prompt"].index("<domain_knowledge>") < request["prompt"].index("[CURRENT TASK]"), operation
        for block in (_CREATIVE_DEVELOPMENT, _DIRECTORIAL_JUDGMENT, _PROJECT_PARAMETERS, _SCENE_DEFINITION):
            assert request["prompt"].count(block) == 1, operation

    visual = storyboard_request(story, "s1", "visual_direction")
    assert visual["system_prompt"].count(_SCENE_DEFINITION) == 1
    assert visual["system_prompt"].index("<scope>") < visual["system_prompt"].index("<domain_knowledge>")
    assert _PROJECT_PARAMETERS not in visual["system_prompt"]
    invariants = storyboard_request(story, "", "define_invariants")
    assert invariants["prompt"].count(_INVARIANTS_FIELD) == 1
    assert _SCENE_DEFINITION not in invariants["prompt"]

    # A narrow correction and findings-only QA keep their existing task scope.
    for operation, scene_id, kwargs in (
        ("refine_prompt", "s1", {"instruction": "Change the last line."}),
        ("prompt_assist", "s1", {}),
        ("project_deep_qa", "", {}),
    ):
        request = storyboard_request(story, scene_id, operation, **kwargs)
        assert _SCENE_DEFINITION not in request["prompt"]
        assert _SCENE_DEFINITION not in request.get("system_prompt", "")
