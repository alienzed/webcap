"""Verbatim, source-linked conversation compaction for Studio Director.

The full transcript remains in director_chat_history. This is a derived
request view, never a model-authored summary or saved creative authority.
"""
import json
import re

TRIGGER_CHARS = 24_000
RECENT_MESSAGES = 12
MEMORY_CHARS = 7_000
RETRIEVAL_CHARS = 9_000
RETRIEVAL_GROUPS = 3

_READ = "[WEBCAP EXPLICIT READ"
_APPLIED = "[WEBCAP APPLIED FIELD VALUES]"
_END_READ = "[END WEBCAP READ]"
_DISCUSS = "[WEBCAP EXPLICIT READ — DISCUSS PROJECT SNAPSHOT]"
_END_APPLIED = "[END WEBCAP APPLY]"

_TERMS = re.compile(r"[a-z0-9][a-z0-9'-]{2,}", re.IGNORECASE)
_STOP = frozenset("""about after again also always another because before between could would
should there their these those things this that then them from have into just like made
make more most only over same some such than thank what when where which while with
want were will your you're please scene scenes project projects director studio write
read prompt prompts conversation context answer give tell explain consider now here
new old one two three four five around within still going work do does did
have had has was are for not and the you our its who how can but why any yet
""".split())
_ACK = frozenset({"agreed", "agreed, proceed", "yes", "yes, please", "okay", "ok",
                  "proceed", "do it", "sounds good", "correct"})


def _accepted_previous(text):
    # Limit this to short, unqualified acknowledgments. A longer reply can
    # contain corrections and must not imply approval of its preceding draft.
    return text.strip().lower().rstrip(".! ") in _ACK


def _terms(value):
    return {word.lower() for word in _TERMS.findall(value)
            if len(word) >= 4 and word.lower() not in _STOP}


def _chars(messages):
    return sum(len(message["content"]) for message in messages)


def _role_message(message):
    return message.get("role") in {"user", "assistant"} and isinstance(message.get("content"), str)


def _authoritative_event(content):
    # Pin only the active artifact material left by request selection.
    # Short save receipts are ordinary conversation.
    return (content.startswith(_READ) or "\n" + _READ in content
            or "\n" + _APPLIED in content)


def _checkpoint(rows, title):
    if not rows:
        return ""
    return "\n".join([title] + ["[Original message %d, %s]\n%s" % (i + 1, m["role"], m["content"])
                               for i, m in rows])


def _event_payload(content, marker, end):
    """Decode the app's existing persisted event format, not conversational prose."""
    try:
        body = content.split(marker, 1)[1].split("\n", 1)[1]
        value = json.loads(body.rsplit(end, 1)[0].strip())
        return value if isinstance(value, dict) else None
    except (ValueError, IndexError):
        return None


def _without_scene_prompts(value):
    """Retain explicitly selected Scene metadata without competing prompt versions."""
    if isinstance(value.get("scenes"), list):
        return {**value, "scenes": [
            {key: field for key, field in scene.items() if key != "prompt"}
            for scene in value["scenes"]
        ]}
    return value


def select_studio_context(messages, operation):
    """Project the durable transcript into current, bounded artifact context.

    Ordinary dialogue is unchanged. Keep the latest explicit Read, short save
    receipts, the newest saved Project values per field, and at most one latest
    written Scene record. An explicit Scene Write's fresh baseline takes
    precedence over historical Scene prompts. No saved files are reread.
    """
    last = messages[-1]["content"] if messages else ""
    task = {}
    if operation in {"studio_scene_field_draft", "studio_scenes_draft"}:
        try:
            task = json.loads(last)
        except (TypeError, ValueError):
            pass
    has_scene_baseline = isinstance(task, dict) and (
        "savedScene" in task or "previousScene" in (task.get("project") or {})
    )
    selected = []
    seen_read = False
    seen_scene = has_scene_baseline
    project_fields = set()
    for item in reversed(messages):
        content = item["content"]
        if item["role"] != "user" or not isinstance(content, str):
            selected.append(item)
            continue
        if content.startswith(_READ) or "\n" + _READ in content:
            # Older sessions can attach a Read to a conversational request.
            # Retire only the snapshot, preserving the author's preceding text.
            prefix, marker, snapshot = content.partition(_READ)
            # The separately attached Discuss overview remains available when a
            # later explicit Read adds precise material; earlier Reads are retired.
            discussion = (marker + snapshot).startswith(_DISCUSS) and bool(item.get("projectId"))
            if seen_read and not discussion:
                if prefix.strip() and prefix.strip() != "Read the selected saved context and acknowledge receipt.":
                    selected.append({**item, "content": prefix.strip()})
                continue
            seen_read = True
            read = _event_payload(marker + snapshot, _READ, _END_READ)
            if read and discussion:
                project_fields.update((item["projectId"], key) for key in read.get("project", {}))
            if read and read.get("scenes"):
                if seen_scene:
                    read = _without_scene_prompts(read)
                    header = (marker + snapshot).split("\n", 1)[0]
                    content = prefix + header + "\n" + json.dumps(read, ensure_ascii=False) + "\n" + _END_READ
                seen_scene = True
            selected.append({**item, "content": content})
        elif "\n" + _APPLIED in content and content.startswith("Saved"):
            receipt = _event_payload(content, _APPLIED, _END_APPLIED)
            summary = content.split(_APPLIED, 1)[0].strip()
            if receipt:
                fields = receipt.get("savedFields", {})
                kept = {}
                for key, value in fields.items():
                    identity = (receipt.get("projectId"), key)
                    if identity not in project_fields:
                        kept[key] = value
                        project_fields.add(identity)
                scenes = receipt.get("scenes") or []
                active_scene = scenes[-1:] if scenes and not seen_scene else []
                seen_scene = seen_scene or bool(scenes)
                if kept or active_scene:
                    receipt = {**receipt, "savedFields": kept, "scenes": active_scene}
                    summary += "\n" + _APPLIED + "\n" + json.dumps(receipt, ensure_ascii=False) + "\n" + _END_APPLIED
            selected.append({**item, "content": summary})
        else:
            selected.append(item)
    return list(reversed(selected))


def assemble_studio_context(messages):
    """Build a shorter, inspectable request from the selected conversation.

    Recent turns and current Write payloads stay verbatim. Older author messages
    become an extractive checkpoint; topical older pairs are retrieved verbatim.
    Only explicitly present Read snapshots are eligible for retrieval.
    """
    if not isinstance(messages, list) or any(
            not isinstance(m, dict) or not isinstance(m.get("content"), str)
            for m in messages):
        raise ValueError("Studio context expects messages with text content.")
    total = _chars(messages)
    base = {"strategy": "verbatim", "originalMessages": len(messages),
            "originalChars": total, "outboundMessages": len(messages),
            "outboundChars": total, "checkpointSources": [], "retrievedSources": [], "pinnedSources": []}
    if total <= TRIGGER_CHARS:
        return messages, base
    systems = []
    for item in messages:
        if item.get("role") == "system":
            systems.append(item)
        else:
            break
    body = messages[len(systems):]
    # Keep unusual interleaved system instructions in their original order.
    if len(body) <= RECENT_MESSAGES or any(not _role_message(item) for item in body):
        return messages, base
    recent_start = len(body) - RECENT_MESSAGES
    # A compacted historical user note precedes the recent conversation.
    # Start the latter on an assistant boundary when possible so strict
    # user/assistant chat templates keep their normal conversation order.
    while recent_start > 0 and body[recent_start]["role"] != "assistant":
        recent_start -= 1
    older = body[:recent_start]
    recent = body[recent_start:]
    pinned = {pos for pos, item in enumerate(older)
              if item["role"] == "user" and _authoritative_event(item["content"])}
    question = next((m["content"] for m in reversed(recent) if m["role"] == "user"), "")
    focus = _terms(question)
    offset = len(systems)
    scored = []
    for pos, entry in enumerate(older):
        if pos in pinned:
            continue
        matches = focus.intersection(_terms(entry["content"]))
        if not matches:
            continue
        score = len(matches) * 6
        group = [pos]
        if entry["role"] == "user" and pos + 1 < len(older) and older[pos + 1]["role"] == "assistant":
            group.append(pos + 1)
        elif entry["role"] == "assistant" and pos and older[pos - 1]["role"] == "user":
            group.insert(0, pos - 1)
        scored.append((score, pos, group))
    scored.sort(key=lambda row: (-row[0], -row[1]))
    retrieval = set()
    retrieval_chars = 0
    for _score, _pos, group in scored:
        extra = [idx for idx in group if idx not in retrieval and idx not in pinned]
        required = sum(len(older[idx]["content"]) for idx in extra)
        if len(retrieval) >= RETRIEVAL_GROUPS * 2:
            continue
        if retrieval_chars + required > RETRIEVAL_CHARS:
            # A long assistant echo must not prevent retrieving an exact
            # author instruction or an explicitly provided Read snapshot.
            extra = [_pos] if _pos not in retrieval and _pos not in pinned else []
            required = sum(len(older[idx]["content"]) for idx in extra)
            if retrieval_chars + required > RETRIEVAL_CHARS:
                continue
        retrieval.update(extra)
        retrieval_chars += required
        if sum(older[idx]["role"] == "user" for idx in retrieval) >= RETRIEVAL_GROUPS:
            break
    memory = set()
    memory_chars = 0
    for pos in range(len(older) - 1, -1, -1):
        item = older[pos]
        if pos in retrieval or pos in pinned or item["role"] != "user":
            continue
        required = len(item["content"])
        if required > MEMORY_CHARS - memory_chars:
            continue
        memory.add(pos)
        memory_chars += required
        # The previous assistant reply can hold a proposal the author accepted.
        if _accepted_previous(item["content"]) and pos and older[pos - 1]["role"] == "assistant":
            prior = len(older[pos - 1]["content"])
            if pos - 1 not in retrieval and prior <= MEMORY_CHARS - memory_chars:
                memory.add(pos - 1)
                memory_chars += prior
        if memory_chars >= MEMORY_CHARS:
            break
    if not memory and not retrieval and not pinned:
        # Oversized noncompressible context: preserve current valid behavior.
        return messages, base
    memory_rows = [(offset + i, older[i]) for i in sorted(memory)]
    retrieved_rows = [(offset + i, older[i]) for i in sorted(retrieval)]
    # The model must see selected evidence in original time order. Grouping
    # memory and retrieval independently can accidentally put a superseded
    # instruction after its correction.
    selected = memory | retrieval | pinned
    history_rows = [(offset + i, older[i]) for i in sorted(selected)]
    note = ["[WEBCAP EXTRACTIVE CONVERSATION CHECKPOINT]",
            "WebCap-derived historical excerpts, not a new author instruction.",
            "Verbatim historical excerpts, not current saved Project or Scene values.",
            "Entries are in original chronological order; later author statements take precedence.",
            "This checkpoint does not reread saved fields.",
            _checkpoint(history_rows, "SELECTED HISTORICAL EXCERPTS (verbatim):"),
            "[END WEBCAP CONVERSATION CHECKPOINT]"]
    checkpoint = {"role": "user", "content": "\n\n".join(part for part in note if part)}
    outbound = systems + [checkpoint] + recent
    trace = {"strategy": "extractive", "originalMessages": len(messages),
             "originalChars": total, "outboundMessages": len(outbound),
             "outboundChars": _chars(outbound),
             "checkpointSources": [i + 1 for i, _ in memory_rows],
             "retrievedSources": [i + 1 for i, _ in retrieved_rows],
             "pinnedSources": [offset + i + 1 for i in sorted(pinned)],
             "recentStart": len(messages) - len(recent) + 1,
             "omittedMessages": len(older) - len(selected)}
    if trace["outboundChars"] >= total:
        return messages, base
    return outbound, trace
