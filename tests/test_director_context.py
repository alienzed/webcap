"""Regression tests for Studio's source-grounded conversation compaction."""
from copy import deepcopy

from tool.server.director_context import assemble_studio_context, select_studio_context, TRIGGER_CHARS


def conversation(read=None):
    messages = [
        {"role": "system", "content": "Creative guidance"},
        {"role": "user", "content": "Keep the cobalt costume on the protagonist."},
        {"role": "assistant", "content": "I'll retain the cobalt costume."},
    ]
    if read:
        messages += [{"role": "user", "content": read},
                     {"role": "assistant", "content": "I can use that snapshot."}]
    for i in range(20):
        messages.extend([
            {"role": "user", "content": f"Iteration {i}, atmosphere and dialogue: " + "cloud " * 90},
            {"role": "assistant", "content": "Details of atmospheric dialogue: " + "echo " * 170},
        ])
    messages.append({"role": "user", "content": "Return to the cobalt costume decision."})
    assert sum(len(item["content"]) for item in messages) > TRIGGER_CHARS
    return messages


def test_short_conversations_and_new_write_payloads_pass_through():
    messages = [{"role": "system", "content": "Studio guidance"},
                {"role": "user", "content": "Develop the Scene"},
                {"role": "user", "content": '{"projectId":"p","prompt":"Complete task"}'}]
    outbound, trace = assemble_studio_context(messages)
    assert outbound is messages
    assert trace["strategy"] == "verbatim"


def test_long_context_keeps_recent_turns_and_creates_verbatim_author_checkpoint():
    messages = conversation()
    original = deepcopy(messages)
    outbound, trace = assemble_studio_context(messages)
    assert messages == original
    assert trace["strategy"] == "extractive"
    assert trace["outboundChars"] < trace["originalChars"]
    assert outbound[0] == messages[0]
    assert outbound[-12:] == messages[-12:]
    assert outbound[1]["role"] == "user"
    assert "cobalt costume" in outbound[1]["content"]
    assert "[Original message 2, user]" in outbound[1]["content"]
    assert 2 in trace["retrievedSources"]
    assert trace["omittedMessages"] > 0


def test_explicit_read_is_retrievable_only_from_existing_saved_messages():
    read = '[WEBCAP EXPLICIT READ - SAVED SNAPSHOT]\\n{"concept":"Blue cathedral roof"}\\n[END WEBCAP READ]'
    messages = conversation(read=read)
    messages[-1]["content"] = "What was the blue cathedral roof in the earlier Read?"
    outbound, trace = assemble_studio_context(messages)
    assert read in outbound[1]["content"]
    assert 4 in trace["pinnedSources"]
    without_read = [item for item in messages if item["content"] != read]
    other, _ = assemble_studio_context(without_read)
    assert read not in "".join(item["content"] for item in other)


def read_event(project, scenes=()):
    import json
    return {"role": "user", "content": "[WEBCAP EXPLICIT READ — SAVED SNAPSHOT]\n"
            + json.dumps({"project": project, "scenes": list(scenes)})
            + "\n[END WEBCAP READ]"}


def save_event(project_id, fields=None, scenes=()):
    import json
    return {"role": "user", "content": "Saved Project " + project_id
            + ": changes\n[WEBCAP APPLIED FIELD VALUES]\n"
            + json.dumps({"projectId": project_id, "savedFields": fields or {},
                          "scenes": list(scenes)}) + "\n[END WEBCAP APPLY]"}


def scene(prompt, number=1):
    return {"number": number, "title": f"Scene {number}", "savedFields": {"prompt": prompt}}


def text(messages):
    return "\n".join(message["content"] for message in messages)


def test_current_artifacts_replace_obsolete_events_even_below_compaction_threshold():
    messages = [
        {"role": "system", "content": "Creative guidance"},
        read_event({"concept": "OBSOLETE READ"}),
        save_event("p", {"concept": "OBSOLETE PROJECT"}, [scene("OBSOLETE SCENE")]),
        {"role": "assistant", "content": "Let's talk about the ending."},
        read_event({"style": "LATEST READ"}, [{"number": 1, "prompt": "READ SCENE"}]),
        save_event("p", {"concept": "LATEST PROJECT"}, [scene("BATCH FIRST"), scene("LATEST SCENE", 2)]),
        {"role": "user", "content": "What next?"},
    ]
    original = deepcopy(messages)
    outbound = select_studio_context(messages, "studio_chat")
    result = text(outbound)
    assert all(value not in result for value in (
        "OBSOLETE READ", "OBSOLETE PROJECT", "OBSOLETE SCENE", "READ SCENE", "BATCH FIRST"))
    assert all(value in result for value in (
        "LATEST READ", "LATEST PROJECT", "LATEST SCENE", "Let's talk about the ending.", "What next?"))
    assert result.count("Saved Project p: changes") == 2
    assert messages == original
    assert select_studio_context(messages, "studio_chat") == outbound


def test_superseded_legacy_read_preserves_attached_author_direction():
    old = read_event({"concept": "OLD"})
    old["content"] = "Preserve the moonlit look.\n" + old["content"]
    new = read_event({"style": "NEW"})
    selected = select_studio_context([old, new, {"role": "user", "content": "Continue"}], "studio_chat")
    assert selected[0]["content"] == "Preserve the moonlit look."
    assert "OLD" not in text(selected)
    assert new in selected


def test_latest_explicit_read_scene_selection_replaces_historical_written_scene():
    read = read_event({"title": "Current"}, [{"number": 2, "prompt": "EXPLICIT SCENE"}])
    messages = [save_event("p", scenes=[scene("OLD WRITTEN SCENE")]), read,
                {"role": "user", "content": "Discuss the selected Scene."}]
    outbound = select_studio_context(messages, "studio_chat")
    assert read in outbound
    assert "OLD WRITTEN SCENE" not in text(outbound)
    assert "EXPLICIT SCENE" in text(outbound)


def test_scene_write_fresh_baseline_overrides_historical_scene_prompts():
    import json
    messages = [read_event({"title": "Current"}, [{"number": 1, "prompt": "OLD READ"}]),
                save_event("p", scenes=[scene("OLD SAVED")])]
    for operation, task in (
        ("studio_scene_field_draft", {"savedScene": {"scenes": [{"prompt": "FRESH TARGET"}]}}),
        ("studio_scenes_draft", {"project": {"previousScene": {"prompt": "FRESH TARGET"}}}),
    ):
        request = messages + [{"role": "user", "content": json.dumps(task)}]
        outbound = select_studio_context(request, operation)
        result = text(outbound)
        assert "OLD READ" not in result and "OLD SAVED" not in result
        assert result.count("FRESH TARGET") == 1
        assert outbound[-1] == request[-1]


def test_compaction_pins_only_current_read_and_saved_values():
    messages = conversation()
    messages[3:3] = [read_event({"concept": "OLD READ"}),
                     save_event("p", scenes=[scene("OLD SAVED")]),
                     read_event({"style": "LATEST READ"}),
                     save_event("p", scenes=[scene("LATEST SAVED")])]
    selected = select_studio_context(messages, "studio_chat")
    outbound, trace = assemble_studio_context(selected)
    assert trace["strategy"] == "extractive"
    result = text(outbound)
    assert "OLD READ" not in result and "OLD SAVED" not in result
    assert "LATEST READ" in result and "LATEST SAVED" in result
    assert trace["pinnedSources"]


def test_an_old_director_proposal_can_be_recalled_by_its_own_terms():
    messages = conversation()
    messages[2]["content"] = "We could stage the cobalt costume beside a huge ferris wheel."
    messages[-1]["content"] = "What did you propose about the ferris wheel?"
    outbound, trace = assemble_studio_context(messages)
    assert "huge ferris wheel" in outbound[1]["content"]
    assert 3 in trace["retrievedSources"]


def test_past_director_proposal_survives_short_author_approval():
    messages = conversation()
    messages[26]["content"] = "Director proposes a silver sundial beside the gate."
    messages[27]["content"] = "Agreed."
    messages[-1]["content"] = "Let's continue discussing lighting."
    outbound, trace = assemble_studio_context(messages)
    assert trace["strategy"] == "extractive"
    assert "silver sundial" in outbound[1]["content"]
    assert "[Original message 27, assistant]" in outbound[1]["content"]


def test_latest_correction_and_final_write_payload_are_exact():
    messages = conversation()
    messages += [{"role": "assistant", "content": "Blue is right."},
                 {"role": "user", "content": "Actually use RED, not blue."},
                 {"role": "user", "content": '{"operation":"write_scene","prompt":"RED costume"}'}]
    outbound, trace = assemble_studio_context(messages)
    assert outbound[-2:] == messages[-2:]
    assert trace["originalMessages"] == len(messages)
    assert outbound[1]["content"].startswith("[WEBCAP EXTRACTIVE CONVERSATION CHECKPOINT]")


def test_history_excerpts_follow_original_order_when_corrections_supersede_older_ideas():
    messages = conversation()
    messages[1]["content"] = "The costume is AMBER."
    messages[3]["content"] = "Correction: the costume is COBALT."
    messages[-1]["content"] = "What did we decide about the costume?"
    outbound, trace = assemble_studio_context(messages)
    history = outbound[1]["content"]
    assert "AMBER" in history and "COBALT" in history
    assert history.index("AMBER") < history.index("COBALT")
    assert trace["strategy"] == "extractive"


def test_repeatability_and_nonstandard_system_messages():
    messages = conversation()
    a, trace_a = assemble_studio_context(messages)
    b, trace_b = assemble_studio_context(messages)
    assert a == b and trace_a == trace_b
    messages.insert(4, {"role": "system", "content": "Later override"})
    outbound, trace = assemble_studio_context(messages)
    assert outbound is messages
    assert trace["strategy"] == "verbatim"

def test_enqueue_compacts_only_studio_chat_by_default(monkeypatch):
    from tool.server import llm_runner

    queued = []
    monkeypatch.setattr(llm_runner, "_ensure_execution_reconciled", lambda: None)
    monkeypatch.setattr(llm_runner, "_ensure_monitor_started", lambda: None)
    monkeypatch.setattr(llm_runner, "execution_enqueue",
                        lambda _lane, payload, metadata: queued.append(payload) or {"id": "ctx-test"})
    monkeypatch.setattr(llm_runner, "execution_get_job", lambda job_id: {"id": job_id})
    monkeypatch.setattr(llm_runner, "_job_view", lambda job: {"jobId": job["id"]})
    monkeypatch.delenv("WEBCAP_STUDIO_CONTEXT_MODE", raising=False)
    transcript = conversation()
    original = deepcopy(transcript)

    def request(operation):
        return llm_runner.enqueue("chat", "remote-1::test-model",
                                  {"operation": operation, "messages": transcript})

    studio = request("studio_chat")
    assert studio["request"]["contextAssembly"]["strategy"] == "extractive"
    assert len(queued[-1]["contract"]["messages"]) < len(transcript)
    from tool.server.storyboard_llm_runtime import normalize_freeform_messages
    assert normalize_freeform_messages(queued[-1]["contract"]["messages"]) == studio["request"]["messages"]
    assert transcript == original

    for operation in ("studio_scenes_draft", "freeform_chat", "studio_action_advisor"):
        direct = request(operation)
        assert queued[-1]["contract"]["messages"] == transcript
        assert "contextAssembly" not in direct["request"]

    monkeypatch.setenv("WEBCAP_STUDIO_CONTEXT_MODE", "all")
    expanded = request("studio_scenes_draft")
    assert expanded["request"]["contextAssembly"]["strategy"] == "extractive"

    monkeypatch.setenv("WEBCAP_STUDIO_CONTEXT_MODE", "full")
    rollback = request("studio_chat")
    assert queued[-1]["contract"]["messages"][:-1] == transcript[:-1]
    assert queued[-1]["contract"]["messages"][-1]["content"] == (
        "Respond in accordance with Chat etiquette.\n\n" + transcript[-1]["content"])
    assert "contextAssembly" not in rollback["request"]

    # Even the full-history escape hatch cannot accidentally reintroduce
    # historical artifact bodies, and the reminder is Chat-only.
    transcript[3:3] = [read_event({"concept": "SUPERSEDED"}),
                       read_event({"concept": "ACTIVE"}),
                       save_event("p", scenes=[scene("OLD SCENE")]),
                       save_event("p", scenes=[scene("NEW SCENE")])]
    for operation in ("studio_chat", "studio_scenes_draft", "studio_scene_field_draft",
                      "studio_project_draft", "studio_brief_draft"):
        result = request(operation)["request"]["messages"]
        joined = text(result)
        assert "SUPERSEDED" not in joined and "OLD SCENE" not in joined
        assert "ACTIVE" in joined and "NEW SCENE" in joined
        assert ("Respond in accordance with Chat etiquette." in joined) == (operation == "studio_chat")



def test_discuss_snapshot_replaces_older_reads_and_keeps_newer_explicit_scene_read():
    import json
    old = {"role": "user", "content": '[WEBCAP EXPLICIT READ — SAVED SNAPSHOT]\n{"scenes":[{"prompt":"Outdated full prompt"}]}\n[END WEBCAP READ]'}
    receipt = {"role": "user", "content": 'Saved: Project changes.\n[WEBCAP APPLIED FIELD VALUES]\n' +
               json.dumps({"projectId": "project-a", "savedFields": {"concept": "Old concept"}}) +
               '\n[END WEBCAP APPLY]'}
    discuss = {"role": "user", "projectId": "project-a", "content":
               '[WEBCAP EXPLICIT READ — DISCUSS PROJECT SNAPSHOT]\n' +
               json.dumps({"project": {"concept": "Current concept"}, "scenes": [{"summary": "Current summary"}]}) +
               '\n[END WEBCAP READ]'}
    newer = {"role": "user", "content": '[WEBCAP EXPLICIT READ — SAVED SNAPSHOT]\n{"scenes":[{"prompt":"Explicit new full prompt"}]}\n[END WEBCAP READ]'}
    messages = [{"role": "system", "content": "Director guidance"},old,receipt,discuss,newer,{"role": "user", "content": "What do you think?"}]
    outbound = select_studio_context(messages, "studio_chat")
    assert old not in outbound
    assert "Old concept" not in str(outbound)
    assert "Current summary" in str(outbound) and newer in outbound
    assert messages[1] == old
