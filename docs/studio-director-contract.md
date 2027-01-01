# Studio Director functional contract

**Authoritative design — 2026-11-17.** Supersedes earlier Director proposals, including conversational captures, Review/Apply, automatic action selection, abbreviated context, and standing production templates. The implementation tracker records actual code and verification status; historical design documents are not additional requirements.

## Vision

Studio Director is an imaginative, capable creative partner. The author can discuss ideas and make creative decisions in one ongoing conversation. The author explicitly invokes **Write → Project** or **Write → Scene(s)** when it is time to commit creative work. WebCap supplies the request and saves the resulting material. It is not a model supervisor or creative judge.

### 1. Ordinary conversation

- Open Studio Director as a normal, continuous conversation. Answer questions, challenge ideas constructively, and make useful recommendations. Follow Chat etiquette: talk naturally and proportionately, generally in one short paragraph, developing one consideration at a time. Discuss Scene ideas and focused excerpts in Chat; reserve complete Scene authoring for Write.
- Read is a one-time user action, not an LLM call. The complete snapshot remains visible and durable; subsequent requests use the latest explicit Read and, if captured, the compact Discuss Project overview, with current Scene baselines taking precedence over historical prompts. Chat **does not author application fields, invoke Write, offer structured draft captures, or save**. Any proposed Project or Scene work is discussion until the author clicks an explicit Write function.
- New Read snapshots group selected values under `project` and `scenes`, with direct keys such as `prompt` and `durationSeconds` and the saved Scene `number`. Storage IDs and selection paths stay in application targeting, outside the submitted content. Existing conversation snapshots remain unchanged.
- Chat receives the single editable structured `studio.chat` guidance, the shared H3 toolkit, `h3.authoring` Rulebook and configured empirical playbook once, and the selected working conversation. Project/Scene writing schemas and WebCap action catalog remain outside ordinary Chat. The enqueue boundary adds a lightweight Chat etiquette reminder to the latest outbound user message only.
- WebCap does not infer the author's intent from prose to choose a function. Ordinary Chat Director cannot stage, initiate or authorize Writes or perform hidden readiness/repair steps. The optional independent Action Advisor may recommend and prefill manual controls, never execute them.
- The original model output, including malformed or unexpected responses, and outbound request remain inspectable in I/O. No hidden rewrite, semantic grading, recovery or automatic retry.

### Creative judgment and Project structure

The Director understands that a Project may be a continuous narrative, montage, themed collection, repeating format, parallel set of moments, or independently generatable clips. The author's intent determines whether adjacent Scenes need narrative continuity, variation, contrast, or no relationship at all. Each Scene is creatively substantial in terms appropriate to its concept: image, composition, sound, movement, performance, stillness, juxtaposition or other intended experience. No particular event or progression is implied. The Director can identify meaningful gaps in subject identity, staging, action, dialogue, shot focus, pacing and production feasibility, choose routine creative details, and ask one focused question when a consequential creative choice is unresolved. Offer practical H3 advice without promising deterministic generation. Keep this as concise shared creative knowledge, not a new model operation, storage field, or production prompt template.

Concept captures the premise, core appeal, broad structure and relationships between Scenes; Visual / atmosphere captures the shared look, mood and camera language. Invariants capture only deliberately fixed recurring identities or world details where cross-Scene consistency matters, such as distinctive visible character traits or recognizable location layouts. The Director can propose useful specifics without turning one-off actions, props or intended variations into permanent constraints. It distinguishes genuinely consequential missing shared facts from deliberately flexible choices and places each detail at its narrowest creative scope. A Scene that continues an earlier event still provides its own needed visible starting conditions for independent generation.

### Creative guidance profiles

Director Chat has one editable structured role in Settings → LLM Guidance (`studio.chat`), opened directly by Edit Chat guidance. The existing Write profile selection is independent of Chat; Classic, Current, Imaginative and Render-focused retain their original defaults and behavior.

Profile IDs remain stable, and versions document revised defaults. Saved user overrides take precedence over later built-in defaults. The browser remembers the selected profile; new requests use the selected version without rewriting previous messages. Studio Model I/O displays the actual outbound system message and conversation.


### Optional Action Advisor

Unless disabled in Settings → Director, a completed, saved Studio conversation reply may launch an **independent sidecar on Director's selected model** to suggest at most one focused next action. It receives the conversation and known operation context under its own system prompt; its output is ephemeral UI advice, never a chat message, authoring result, saved Project field, or authorization. A compact, contextual action chip can populate existing Read/Write controls only after the author clicks it. The existing Read and Write buttons remain the sole execution triggers. Sidecar errors and incomplete suggestions must not interrupt conversation or manual workflows. See [Action Advisor MVP](studio-action-advisor-mvp.md).

### 2. Write functions

**The selected UI action is the operation.** The model receives the available conversation in order with current artifact context selected deterministically, followed by that operation's focused task instruction, exact necessary saved material, task-specific guidance and **task-specific response schema**.

| Explicit action | Supplied task context | Expected model material |
| --- | --- | --- |
| Write → Project → Create | Conversation and the author's Write instruction; no unrelated saved Project | Any usable authored Project title, Concept, Visual / atmosphere or Invariants; absent fields stay empty |
| Write → Project → Revise | Conversation, selected saved Project fields and author instruction | Replacement values only for requested Project fields; Invariants are individual additions/updates, never deletion by omission |
| Write → Scene(s) → Create | Conversation, selected Project direction, relevant Scene continuity, author instruction and H3 reference | One or more independently usable complete H3 prompts with titles and durations |
| Write → Scene(s) → Revise | Conversation, exact selected saved Scene prompt(s), relevant continuity, author instruction and H3 reference | Revised full prompts for requested creative changes, and requested title/duration values |

New/existing and one/many are operation parameters, not additional LLM roles or workflows. Multiple selected Scenes can be written in focused per-Scene calls. Preserve independently saved work and report actual results.

Write → Scene(s) and relevant specialist prompt-writing operations retain their existing technical H3 reference and empirical playbook. Project Write retains the shared H3 creative toolkit. Director Chat receives the Rulebook and configured empirical playbook through its own explicit operation, as expertise to apply within the conversational assignment. No keyword heuristics determine this scope.

**Working context** is selected independently of the complete durable transcript. The latest Discuss Project overview, latest explicit Read, current confirmed Project values, and the latest written Scene (unless superseded by a newer explicit Scene Read or current Write baseline) remain available. Older Reads and complete Scene records stay inspectable but are not replayed. Ordinary dialogue is unchanged by artifact selection; optional existing conversational compaction is described in [context assembly](studio_director_context_assembly.md). New Scene creation includes the final saved Scene prompt once and the other Scene titles.

### 3. Context and ownership

Five concepts remain distinct:

1. **Navigation:** which Project/Scene is open in Studio.
2. **Conversation attachment:** a durable soft link to one Project, useful for history labels or suggesting a target; not permission to read its saved content. The first explicit Read, saved-target Write, or contextual discussion action establishes it if none exists (new Project creation links after success). The header selector can explicitly change or clear it.
3. **Read snapshots:** each explicit Read captures the chosen fields from one Project at that moment, displays the exact snapshot in the conversation, and persists it as an ordinary message. Multiple Reads remain in the uninterrupted historical transcript; only the latest is eligible for working context. A pending Read is owned by the conversation active when the author invoked it: switching conversations before the saved Project fetch completes cancels that Read with a visible error, never writing into the newly selected conversation. Later edits never mutate prior snapshots; only another explicit Read captures new values. No standing approvals, refreshes, context subscriptions, system-message injection or additional model call.
4. **Discuss Project snapshot:** the Project toolbar action opens the most recently updated conversation associated with that saved Project ID, or creates one if absent. It captures saved Project Parameters and ordered Scene titles, durations, and current summaries only. Missing or stale summaries use the selected Director model and existing queue; unavailable summaries are identified without substituting full prompts. The latest captured overview is a durable, inspectable conversation attachment, not a transcript message. It can be cleared explicitly and is refreshed only by another explicit Discuss Project in that conversation; it is provided as working context alongside any later explicit Read. Later Read or Write material takes precedence over the older overview. No automatic refresh or hidden retrieval occurs on subsequent turns.
5. **Write destination:** an explicit Project/Scene chosen for that operation. A Write action for a saved target may read its exact current saved baseline; it does not authorize unrelated sources.

Changing navigation, opening a chat, or selecting a Write target does not establish a link. Once established, even Read and Write actions targeting another Project leave it unchanged. Conversation history survives those transitions. WebCap owns IDs, destination resolution and persistence; model output never authorizes a different destination.

### 4. Saving and History

- **There is no Director Review stage.** Explicit Write is the user's save instruction. Save returned fields directly to the frozen selected destination using existing deterministic file-backed operations.
- No extra consent, edit-preview or review gate between a successful explicit Write response and save.
- Save only supported values actually returned within the explicitly selected Project fields; preserve unrelated saved fields. A scoped Revise with one requested field cannot write other fields, even if the model returns them. Invariant suggestions match saved entries by category and title and apply as atomic add/update operations; omissions never delete unrelated entries. Explicit user-authored removals remain separate intentional operations.
- Existing field-scoped, browser-session **Revision History** is the text recovery mechanism for enabled textareas: snapshots after inactivity, previous/next revision navigation, and a diff viewer. It is not a persisted multi-step Undo/Redo system. Do not create parallel model-repair or proposal-management systems.
- A title-only literal edit need not invoke a creative model; a creative prompt revision returns the full new prompt.
- Use current authoritative saved values to address actual mechanical write conflicts. Report what saved and what did not; never claim success based on an action hint, a promise, or an unconfirmed receipt.
- Chat and Write operate in the same conversation; neither a new Project nor a saved Scene ends that conversation or replaces an existing association. Confirmed Writes append a visible, persisted receipt with the Project and affected Scene identities and exact saved field values, scoped to the actual save. Later Chat and Write requests see short confirmations and the selected current saved-field context, not all historical values. It is historical evidence, not a live Read or a claim about unsaved or unrelated fields.

### 5. WebCap's deliberately narrow role

WebCap assembles the explicit request, selects the working context, parses the task's structured result for deterministic field assignment, commits available values, keeps field History, and exposes actual I/O and errors. It **does not decide whether a model response is artistically good, sufficient, meaningful, or complete**.

If JSON cannot be parsed or cannot be assigned mechanically to the requested fields, display the raw response and actual error. If a provider returns gibberish, display it. Do not add synthetic defaults, recovery prompts, heuristics, extra grading, retries, or speculative gates to compensate for model behavior. A bad request/guidance/schema may be the real fault; diagnose its outbound form rather than assuming the model needs supervision.

Keep only the mechanical requirements necessary to store values in the real data format. Project Create and Revise response schemas have no arbitrary character, count, or completeness limits: Project Create accepts useful non-Concept material; Revise requests only chosen fields and preserves absent fields. Ignore unusable individual entries with a visible explanation while saving independent usable values; keep raw output in I/O. Real persistence failures remain errors. A model response with fewer creative details than the author wanted is not for WebCap to judge. When multiple independent records can be persisted, preserve actual successes and accurately report real per-record failures.

### Visual Direction in Revise Scenes

Visual Direction is an explicit preset in the Storyboard Revise & Generate workflow. Its system message defines the role, visual-completeness standard, prioritization and scope. The user message supplies the task and context: Project overview, visual atmosphere, invariants, H3 prompting guidance, reference mode, and one Scene's details and existing prompt. The response schema alone defines the required `changed` and `prompt` fields; do not duplicate output-format instructions in the user message.

For this pass, relevant visible details from invariants must be included in the Scene prompt when needed for a complete standalone render. Invariants remain constraints, not a reason to import unrelated details. Video prompting requires explicit descriptions of relevant visual elements and their states throughout the intended progression. Exhaustively establish what is visible before and after changes, including what changes and what remains. Do not rely on the model to infer visual details or transitions from context alone. Prioritize details that materially affect what the viewer sees or how intended actions render.

The operation processes only the selected Scenes, one request per Scene, through the existing Director model selection, queue and GPU coordination. The target picker defaults to all Scenes and supports selecting one or more individual Scenes. It does not receive Director chat history or other Scene prompts. It may make context-grounded creative decisions to complete the intended visuals; its boundary is staying focused on the current Scene rather than adding its own story or unrelated developments.

Successful prompt revisions use the existing Scene prompt persistence and History mechanism. An unchanged result does not rewrite the Scene. Each Scene is isolated: a failure is recorded against that Scene and does not roll back or prevent later selected Scenes from running. The job result reports named successful and failed Scenes; the UI summarizes both. Optional fresh Takes are queued only for prompts that actually changed successfully, and a Take-queue failure is reported separately without undoing the saved prompt. First Cut and the existing standard/continuity/coherence paths remain unchanged.

### 6. Existing specialist tools

Preserve useful standalone Scene development, Revise Scenes, First Cut and optional coherence functions, and their own necessary context and response contracts. They are not implicitly launched by conversation and are not discarded merely because older Director orchestration called them. Retire redundant authoring paths only after tracing the last real caller. Continue loading old Project/Scene data without destructive migrations.

### 7. Verification

Evaluate actual outbound request messages and schemas, raw provider responses, confirmed saved values, History and the browser interaction separately. Tests must cover normal conversation with H3 expertise but without a Write schema or implicit writes; explicit Project/Scene writing with full conversation; navigation/attachment/Read/destination independence; exact visible Read payload equals LLM history after reload and source mutation; new and revised Scenes; multi-Scene partial failure; raw JSON/model error visibility; Concept-empty Project creation; unrestricted Project text and Invariant counts; single-field Project Revise with off-scope model output; omitted or invalid Invariants not deleting saved entries; and working standalone specialist tools.

Static and mocked tests do not establish live-model reliability. Do not weaken a failed test simply to align with a new string or accepted output format. A verified defect in request assembly or saving is a WebCap defect; model creativity is not a WebCap gate.

## Related material

- [Studio implementation and acceptance](studio-director-implementation.md) — code status and evidence, not a second feature contract.
- [Studio user flows](studio-user-flows.md) — user journeys; historical Review assertions are superseded by this document.
- [Director behavioral audit](studio-director-behavioral-contract.md) — useful historical failure analysis; previous Review, chat-capture and abbreviated-history instructions are superseded.
- [AGENTS.md](../AGENTS.md) — repository development rules.

## Related AI research

See the [AI research index](ai-research/README.md) (R01 R02 R03 R04 R06 R08 R18) for candidate publications and future research questions. See [R01 evidence notes](ai-research/R01-prompt-structure.md) for initial findings and limitations on prompt structure and instruction hierarchy. These references do not change the feature contract or establish evidence for its current implementation.

See [R02 — Context engineering](ai-research/R02-context-engineering.md) for published evidence, limits, and applicability questions. The research note does not change this feature's contract or runtime behavior.

See [R03 — Structured outputs and schema design](ai-research/R03-structured-outputs.md) for published evidence, limits, and questions about schema meaning, decoding and output quality. This research reference does not change the feature contract.
