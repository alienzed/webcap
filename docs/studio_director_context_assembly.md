# Studio Director context assembly — implementation and rollout

## Why this exists

Studio Director historically sent every visible chat message again on every Chat
and explicit Write request. That includes repeated assistant paraphrases of the
author's instructions. The complete transcript must remain durable; the working
model context does not need to equal that transcript.

## Code ownership

- `tool/js/director_chat.js`: visible conversation, explicit Read snapshots,
  request assembly and exact Director I/O inspector
- `tool/server/director_chat_history.py`: durable, unabridged conversations
- `tool/server/app.py`: the existing `/fs/director/chat` API; no new operation
- `tool/server/llm_runner.py`: one enqueue boundary shared by Studio Chat and
  explicit Write; exact outbound request diagnostics
- `tool/server/director_context.py`: pure, deterministic context selection

## Current artifact selection (2026-12-26)

Before optional conversational compaction, the existing enqueue boundary
deterministically selects the working artifact context for Studio Chat and
Project/Scene Write. Only the latest explicit Read snapshot is eligible; earlier
Reads remain visible in the saved conversation but are not replayed. Write
receipts keep their short save confirmations. The newest confirmed Project
values per Project/field and the final Scene from the latest Scene Write remain
available; older Scene records and superseded Project field values stay in I/O.
A newer explicit Read of Scenes takes precedence over earlier written Scene
material. A later Scene Write or a fresh explicit Scene authoring baseline
takes precedence over historical Scene prompts, retaining Read metadata and
selected Project values. Explicit Read can still select multiple Scenes.
New Scene creation carries saved Scene titles and the final Scene's prompt once;
selected Scene revisions use their exact current target. No hidden reread,
extra inference or change to transcript persistence is involved in these requests.

An explicit Discuss Project action separately captures Project Parameters and
current Scene summaries in a conversation attachment, generating missing summaries
through the existing Director queue only during that action. The request builder
inserts the latest captured overview at its capture position for artifact selection.
An earlier full Read is superseded; a later explicit Read stays available alongside
the compact overview. The overview is pinned by the existing compactor and never
added to the durable transcript.

Chat etiquette lives in the editable default Studio Chat guidance. The final
outbound Chat user message gets a lightweight etiquette reminder; Write
requests and the saved user message remain unchanged. H3 expertise remains
available in Chat. The exact queued request is shown in the existing inspector.

Context compaction below remains optional and applies **after** artifact
selection; source indexes refer to the selected request before compaction.
Even `WEBCAP_STUDIO_CONTEXT_MODE=full` disables only conversational compaction,
not deterministic artifact selection or the Chat reminder.

## Existing conversational compaction phases

**Phase 1 — source-grounded assembly (implemented).** For short requests,
forward every message unmodified. At roughly 24,000 characters of message
content, keep the latest 12 messages verbatim, build an *extractive* author
checkpoint from older exact text, and retrieve relevant older user/assistant
pairs by query-term overlap. The remaining selected Read and applied-field values
are pinned, even if they exceed the ordinary retrieval budget. Each
excerpt is labeled with its original
1-based message position. The checkpoint is request-only; it does not
contain inferred facts or silently alter Project/Scene state. Large
noncompressible requests continue verbatim.

**Phase 2 — one deterministic execution boundary (implemented).** Invoke the
assembler for `studio_chat` inside `llm_runner.enqueue`, after WebCap has
constructed the task and before the queued job/diagnostic snapshot. Explicit
Project/Scene Writes remain full-history by default until creative regression
comparisons justify enabling their compact context. The optional `all` mode
can run that comparison without further code changes. Ordinary Assistant Chat,
the optional Action Advisor, and dedicated workshop operations are unchanged.
No extra LLM request, background summarizer, embedding DB, or automatic Read.
All explicitly retrieved data available to the assembler comes from prior,
visible conversation messages or the inspectable Discuss Project attachment.

**Phase 3 — inspectability and recovery (implemented).** The exact assembled
messages are present in the existing Director I/O request inspector. Its
context status reports original and outbound sizes; provenance includes
selected message indexes. Full conversation history stays unchanged on disk,
so opening old chats never loses anything.
`WEBCAP_STUDIO_CONTEXT_MODE=full` preserves ordinary conversational history without compaction;
the default `chat` mode compacts only Studio Chat; `all` additionally enables
compaction in explicit Studio Writes for deliberate comparison.

**Phase 4 — validation (implemented in regression suite).** Test short-chat
identity, large-history reduction, verbatim latest instructions, explicitly
Read snapshot retrieval without re-reading, correction handling, deterministic
output, and compatibility with unusual system-message placement. Run these
in the Storyboard header CI alongside the existing Director persistence tests.

## Boundaries and future evaluation

This is a deliberately conservative *extractive* checkpoint, not abstractive
LLM memory. Preserving a large active explicit Read may reduce or eliminate token
savings; the assembler returns to full history when it cannot compact
without losing those sources. It cannot reliably infer implicit long-distance references or
settle conflicting creative decisions. That is why saved Project/Scene fields
and explicit Reads remain authoritative, and why source labels and the
full-conversation escape hatch are retained. Do not claim that smaller prompts
automatically improve creative usefulness.

Before introducing a model-authored summary or semantic index, compare this
strategy against full-history requests in the existing Director evaluation
harness: older-decision recall, changing one's mind, multiple Projects,
long Read snapshots, author/assistant echo duplication, exact Scene Writes,
context size, and subjective creative utility. Preserve the transcript and
source positions through any later iteration. No strict rejection gate, silent
repair call, or automatic source refresh is warranted by this change.

See [R02 — Context engineering](ai-research/R02-context-engineering.md) for published evidence, limits, and applicability questions. The research note does not change this feature's contract or runtime behavior.
