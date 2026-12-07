# Configurable LLM guidance — implementation and request inventory

## Purpose

Give the author explicit, editable ownership of creative prompts while keeping WebCap's deterministic contracts, saving and queue behavior in code. A configured module **replaces** its named default; blank/reset restores the versioned built-in source. This is not a second prompt appended on top of an uneditable copy.

## Active sources

| Path / operation | Creative guidance source | Task/technical material |
| --- | --- | --- |
| Studio Chat | Single editable `studio.chat` + `h3.toolkit` + `h3.authoring` | Full saved conversation; shared Rulebook and configured empirical playbook once; no Write schema |
| Studio Write Project | Selected `studio.*` profile + `h3.toolkit` | Author's selected task and Project fields, operation response schema |
| Studio Write Scene | Selected `studio.*` profile + `h3.toolkit` | `h3.authoring`, current task and saved Scene/Project context, response schema; empirical playbook |
| First Cut concept / Scene planning | `storyboard.director` | Operation-specific request, relevant Project context; Scene development also uses `h3.authoring` + `h3.toolkit` + empirical playbook |
| Standalone Visual Direction | `task.visual_direction` | Existing Scene prompt, relevant Project scope, `h3.authoring` + `h3.toolkit`, schema |
| Prompt Assist | `task.prompt_assist` | Text-only Scene, relevant Project context and optional Project Deep QA findings; schema |
| Project Deep QA | `task.project_deep_qa` | Complete supplied Project Scene text and exact finding schema |
| Generate Director | `task.generate` | User idea / refine instruction; model-dependent `h3.authoring` + `h3.toolkit` + playbook for H3; image guidance remains model-specific |
| Action Advisor | `task.action_advisor` | Known action context, output schema; no access to hidden saved Project facts |

The existing `generation_model_guidance` remains the empirical playbook in app config. Its data is neither discarded nor duplicated into module overrides; it is edited in **Settings → LLM Guidance** and delivered to existing authoring operations.

## Ownership

- `tool/server/studio_guidance_defaults.py` contains the structured Chat default and four versioned Write profile defaults. All five built-in defaults reuse the same creative-development, directorial-judgment and Overview definition blocks. Role/profile and response guidance remain separate; existing full-module overrides still replace their respective defaults.
- `tool/server/llm_guidance.py` owns the catalog, H3 creative toolkit, standalone specialist role defaults, and replacement lookup.
- `docs/mmh3-prompt-runtime-context.txt` remains the canonical H3 prompt reference default. `docs/storyboard-director-context.txt` remains the Storyboard Director default.
- `config.json.llm_guidance` contains only sparse text overrides, validated against known IDs.
- `/fs/llm/guidance/catalog` returns module identities, descriptions, defaults and saved override status for the Settings editor.
- `tool/js/app_settings.js` edits one selected module at a time, with immediate Reset to Default and the existing Save buttons.
- Subsequent requests see saved guidance immediately without reboot; in-flight jobs are unchanged.

## Boundaries preserved

User-configurable instructions are *creative/behavioral prompts*. WebCap still owns operation selection, current task parameters, selected/saved context, target IDs, response schemas, parsing, persistence, model queueing, GPU coordination, first/last-frame alignment, and failure reporting. Dynamic operation task payloads remain assembled in the owning function. No implicit chat Write, changed Scene count policy, new gating, or automatic model review is introduced.

## Specialist guidance XML migration — 2026-11-28

Scope: `task.prompt_assist`, `task.project_deep_qa`, `task.visual_direction`, `task.generate`, `task.storyboard.expand_concept`, `task.storyboard.define_invariants`, and `task.storyboard.develop_story`. These are isolated, editable defaults in `tool/server/llm_guidance.py`; the first three are system prompts, the three First Cut tasks are `[CURRENT TASK]` blocks, and Generate supplies its role in `[DIRECTOR CONTEXT]` for both image and video prompt writing/refining.

Phases:

1. Inventory each existing default, request location, shared guidance and response contract. Keep module IDs, source ownership, overrides, user content, operation wiring and schemas intact.
2. Add semantic XML tags around the original instructions, in their original order. Preserve exact wording, including scope exclusions and existing response instructions; rewriting or removing requirements is a separate decision. Keep the other guidance modules unchanged.
3. Parse the defaults and compare their extracted text against the frozen prose. Build each affected real request with the XML default and with the original prose supplied as an override; confirm the only difference is the one guidance block. Run existing specialist, First Cut, Generate and guidance tests in the existing Studio CI workflow.

This is a format-only change, not a claim of identical model responses. [R01 — prompt structure](ai-research/R01-prompt-structure.md) supports making semantic sections identifiable, but records that formatting can affect model results and does not establish a universal best format. Live model behavior remains unverified by the mechanical parity checks. No new runtime XML parsing, validation gate, or model calls are introduced. The H3 toolkit, Storyboard Director, Action Advisor and legacy profiles are outside this pass.

## Audited remaining hardcoded material

The following are currently **task payloads**, not editable persona/modules: operation-specific `[CURRENT TASK]` segments inside `storyboard_llm_contract.py`, per-target Write instructions built by `director_chat.js`, response schema descriptions, certain text/image captioning assistants in separate workspaces, and specialized LoRA/training guidance. Their scope must be individually checked before extraction because many contain concrete task parameters, selected scope, or output requirements. Do not blindly move every string into global H3 guidance.

One verified drift was reconciled: Storyboard prompt revision's 6–15s wording now matches supported H3 4–15s generation. Further artistic guidance revisions (e.g. central-event bias) should be evaluated separately using live rendered examples; migrating ownership does not silently rewrite established prompts.

## Verification and rollout

1. Test the original profile content with no overrides (parity), and the independent Chat composition and unchanged Write reference scope.
2. Test each override as a replacement, default reset by omission, validation of unknown IDs, and immediate settings persistence.
3. Test Generate, First Cut/Storyboard, Visual Direction, Prompt Assist, Project Deep QA, Advisor, and Studio request assembly independently.
4. Inspect real outbound Studio Model I/O and representative live LLM operations, comparing content before/after editing a module.
5. Keep unchanged behavior in unrelated captioning, media, queues, and saved Scene prompts.

Automation/live LLM tests may require the author's configured runtime and cannot be claimed passed solely from Python or static tests.

## Restoration of tested guidance

After the v4 rewrite, the production Classic v3 role and H3 toolkit were restored verbatim from `c801959ec3c5bb7f1ffa89e9faa671b963a9aac1`, matching the frozen `classic-v3` package in `experiments/studio_guidance/unified_final/packages.json`. The other profile defaults, H3 and Storyboard references, and original Studio delivery (role plus toolkit for Chat and Write, technical reference and playbook for prompt-writing tasks only) were also restored from that commit. The operation-scoped Storyboard lookup and system-message diagnostics from #1102 remain. No new prompt wording or changes to user overrides are introduced. Subsequent refinements should be isolated against this baseline.

## Studio guidance consolidation — 2026-12-03

Chat composes `studio.chat` with `h3.authoring`; Project Write composes the selected existing profile with `h3.toolkit`, and Scene Write additionally receives `h3.authoring` and the user's playbook. The [consolidation](studio-director-guidance-consolidation.md) restores brief creative conversation versus requested complete authoring, locates the seven creative criteria within Overview development, consolidates directorial judgment, and recovers compression guidance. The shared H3 reference is explicitly scoped to Scene authoring. The final reconciliation shares the identical Overview and directorial/development blocks across built-in Chat and Write defaults rather than maintaining paraphrases. Request paths, schemas, saving, module IDs and saved override precedence remain intact. Historical experimental packages are unchanged; the rejected December 3 bundle is not used at runtime. These defaults reach only modules without a saved override.

## Shared authoring domain definitions — implementation plan and change

1. Extract the complete existing Chat Project Parameters and Scene definition blocks without changing their wording, retaining the shared Overview and Invariants field definitions. Compose the same blocks into all built-in Studio profiles, replacing their shorter parallel domain summary while retaining Scene-local ownership and profile-specific collaboration.
2. Compose the same Project/Scene definitions and directorial/development blocks into the existing Storyboard Director default for First Cut, Storyboard Scene writing, insertion/extension and multi-Scene revision. Remove its superseded Scene-facts summary. Align Expand Concept's output wording with the shared Overview. Keep the Invariants-only operation limited to its existing character/location schema; it receives the shared Invariants field reference, not full Scene guidance.
3. Give Visual Direction the shared Scene definition with an explicit visual-only scope. Preserve the rest of its specialist guidance. Narrow Refine Prompt, Prompt Assist and Project Deep QA remain scoped to their existing responsibilities; they do not become full-authoring requests.
4. Verify exact shared-block delivery once per relevant default request, unchanged Chat domain text, scoped specialist requests and whole-module override replacement. No catalog IDs, schemas, task routing, persistence, model calls, H3 rules or playbook behavior change. No new UI settings or guidance module IDs are introduced. Saved whole-module overrides continue to replace their named defaults. Live inference quality is unverified; this is guidance consolidation, not a model-quality claim.

## Director and H3 linkage — 2026-12-03

Studio Chat receives the H3 creative toolkit, technical reference and configured empirical playbook once each, in its existing system message. Project Write remains scoped to the creative toolkit. Chat and Scene Write reuse the same technical reference/playbook composition. The built-in shared creative-development block connects supplied generation-model expertise to Scene development and authoring; First Cut inherits it through the existing Storyboard Director composition. Existing whole-module overrides still replace their named defaults. No changes to H3 source wording, schemas, persistence or operation routing.

Live validation: first compare the same ordinary creative conversation against the pre-change baseline and the new linkage, checking whether either produces unsolicited complete Scene specifications. Follow with an explicit request for one complete Scene, checking that the response is appropriately complete. Preserve the exact requests and responses; investigate differences before selecting another case or changing Chat guidance. This is a targeted check, not a reliability claim or a batch benchmark. R02 context-engineering notes explain why relevance matters but do not establish that extra guidance improves creative output.

## Related AI research

See the [AI research index](ai-research/README.md) (R01 R02 R03 R04 R06 R07 R08 R10 R14 R18) for candidate publications and future research questions. See [R01 evidence notes](ai-research/R01-prompt-structure.md) for initial findings and limitations on prompt structure and instruction hierarchy. These references do not change the feature contract or establish evidence for its current implementation.

See [R02 — Context engineering](ai-research/R02-context-engineering.md) for published evidence, limits, and applicability questions. The research note does not change this feature's contract or runtime behavior.

See [R03 — Structured outputs and schema design](ai-research/R03-structured-outputs.md) for published evidence, limits, and questions about schema meaning, decoding and output quality. This research reference does not change the feature contract.


## Studio native thinking — implementation and verification

1. Reuse the existing model discovery `assessment.thinking` signal and existing checkbox styling. Studio owns its selection; unsupported or undiscovered models and providers without an explicit reasoning-control adapter hide the control. Default unchecked; no automatic assessment or model call.
2. Pass the checked state through Studio Chat, Project Write, Scene Write and Revise/Coherence requests. Only explicit true is forwarded for Studio chat-route operations; unchecked keeps the prior runtime default. Storyboard revision requests honor an explicitly supplied value rather than replacing it with the separate Storyboard checkbox.
3. Reuse the existing queue, provider payload and diagnostics in `llm_runner.py` and `storyboard_llm_runtime.py`. No new provider flags, sampling changes, persistence, schemas or model calls. The separate Storyboard control and unrelated assistants retain their behavior.
4. Audit request paths and manually verify supported/unsupported model selection, checked/unchecked Chat and Write, and a revision with the separate Storyboard checkbox in the opposite state. Inspect runtime request diagnostics for reasoning_effort and enable_thinking where applicable. Existing assessment evidence is a capability signal, not proof of current model behavior or quality improvement. Generic remote providers currently have no explicit reasoning adapter; no claim of support is made for them. R01 and R02 discuss instruction adherence and context limits; neither establishes improved Scene writing from native reasoning. Compare one authoring case before expanding the experiment.


## Experimental Studio Editorial Pass — 2026-12-04

Implementation phases:
1. Register the tested direct-revision instruction as editable `task.studio_editorial` guidance. Compose it with the shared Scene definition, H3 toolkit, technical reference and configured playbook; supply the actual authoring context and draft. Use a prompt-only response schema so the original operation retains title, duration, ordering and target ownership.
2. Add an unchecked Studio control next to Thinking. Freeze opt-in with prompt-writing requests and batch Revise; leave ordinary Chat, Project field-only Write, metadata-only Scene Write, Check Coherence, First Cut and unrelated clients unchanged.
3. Run one editorial inference per usable authored Scene prompt in the existing LLM job before its existing save/ingest boundary. Use the same model, explicit thinking selection and the tested Studio Chat sampling profile. Retain the original usable prompt and report an editorial failure rather than discard authoring work. Respect existing stop checks, partial success and fresh Take handoff; no new queue or review gate.
4. Surface progress through existing job phases. Preserve original and editorial responses in the existing project-bound Model I/O history, separate from conversation context. Report failures in existing status and Console. Keep existing history records compatible.
5. Verify opt-in and opt-out scope, original metadata, multiple Scenes with one failed correction, cancellation before save, unchanged revision behavior and I/O reload. Manual Studio execution and live renderer validation remain necessary.

Evidence: R07 documents mixed results for self-refinement. In the supplied Qwen3.5 9B Q8 experiment, a two-call assessment/revision missed explicit timing and audio-source defects and introduced a physical inconsistency. A subsequent direct revision of the same original corrected both primary defects and better preserved the intended camera treatment, but still missed speaker identification and loading details. This supports optional experimentation, not automatic validation or a general quality guarantee. The production editorial request is narrower and schema-constrained, unlike the freeform experimental replay; its effectiveness is unverified. No automatic retries or independent assessment stage.

## Director operation scope — structural clarification

1. **Trace existing requests:** Studio Chat uses its editable `studio.chat` role and shared H3 toolkit, reference and configured playbook; explicit Project/Scene Write uses the selected profile plus its existing focused task and schema; specialist revision retains its existing task, source and output contract. No changes to those request paths or reference selection.
2. **Clarify default structure:** label Chat operation instructions explicitly and place the unchanged shared domain definitions under one scoped knowledge section. Keep the existing Write profile language, placing its authoring assignment and profile before the same shared section. Apply the same grouping to the existing Storyboard Director default and the already-scoped Visual Direction Scene reference. Narrow correction, continuity and assessment paths retain their existing task scope. The shared scope sentence ties knowledge and model references to the current operation; only the Chat response instruction loses the paragraph-count anchor and clarifies explicit requests for full specifications. No new modules, saved override changes or parsing.
3. **Verify:** check shared blocks are unchanged and supplied once; operation instructions precede the knowledge block; existing schemas, task messages, override replacement and H3 delivery stay unchanged. Compare live ordinary Chat, explicit authoring and targeted revision before any further wording changes. This structural adjustment is not evidence of improved live behavior.

## Studio Chat output scope — follow-up

Studio Chat retains the same editable role, shared domain definitions, H3 toolkit, technical reference and configured empirical playbook. Compose the references before the editable Chat module, and place the built-in Chat operation instructions after its domain knowledge. Define the ordinary response as concise creative discussion and reserve a full H3 generation prompt, complete Scene specification or complete Project field for an explicit request in the latest user message. Agreement with an idea alone is discussion, and targeted requests remain targeted. Remove the redundant broad drafting language. No prompt detection, response filtering, schema, history, persistence, Write guidance or additional model calls change. Whole-module overrides still replace the defaults; a custom Chat override must be updated or reset to receive the new wording, and is now placed after the references. R01 and R02 support making task scope and context placement explicit but do not establish improved adherence for local models. Verify ordinary discussion, idea approval, targeted dialogue or shot revision, and an explicit full-prompt request against representative live conversations before drawing conclusions about reliability.
