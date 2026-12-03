# Studio Director guidance consolidation — 2026-12-03

## Change and ownership

Studio Director should contribute ideas in conversation and deliver developed material when the author requests it. This refinement restores that historical distinction within the existing editable defaults, without changing request paths or operations.

- `studio.chat`: a concise creative-partner role; brief, natural conversation generally focused on one aspect; selective clarification; complete authored material on request, matching the artifact and field scope. Chat may draft, while persistence remains an explicit WebCap Write action.
- The seven existing creative criteria now belong to the **Concept / overview** definition. They replace its overlapping contents list and inform a substantial, multi-paragraph blueprint, rather than serving as a conversational agenda. Project Parameters generally establish the overall vision before individual Scenes, following the author's requested starting point.
- One directorial-judgment paragraph covers motivated actions, believable behavior, natural dialogue, causality, physical plausibility, spatial/temporal continuity, visual storytelling, purposeful editing and meaningful progression. Assessment stays grounded in the supplied material and the author's concern. The existing Write profiles express the same responsibilities.
- The shared H3 reference retains the recovered compression guidance: significant actions and reactions, related buildup/development/payoff within a Scene, cuts that compress elapsed time, legible state changes and enough time for important actions to read. Its purpose is explicitly scoped to authoring a Scene, rather than an unconditional instruction in a conversation that also receives this reference.
- The recovered Scene Write task asks for the requested Scene count and related shots/actions within each complete Prompt instead of suggesting additional clips for longer developments. This is authoring guidance, not a parser restriction or count gate.

The full independent Scene specification, supplied-dialogue fidelity, voice/language/timing information, Invariants, H3 notation, duration defaults and first/last-frame adapter responsibilities are preserved. Module IDs, four Write profiles, saved override precedence, schemas, parsing, acceptance, persistence, UI, startup and queue/GPU behavior are unchanged. Project Deep QA's own instructions and workflow are untouched; its existing shared H3 dependency receives the reference wording, as other consumers do.

## Inspected historical and uncommitted work

Reviewed the Classic v3 core and final unified comparison, the structured-director package and adoption/conversation notes, the current guidance composers and frontend Write task, and the retained/rejected December 3 files and model receipts. The local uncommitted collaboration-refinement baseline, rejected candidate, runner, README and results report were inspected before reuse.

Recovered the earlier explicit distinction between conversation and requested complete authoring, Classic's independent creative judgment, the retained multi-paragraph Overview and dialogue requirements, and the positive compression wording. Consolidated the editorial criteria instead of stacking another checklist. Removed the top-level creative-criteria agenda and its duplicate Overview list. Kept existing response and domain sections, with no new runtime abstraction or conversation quota.

The earlier 36-call campaign showed that simply strengthening an enthusiastic persona and requesting longer Overviews could yield unsolicited full drafts, loss of Scene-map detail, context exhaustion and bad continuity judgments. Those complete rejected bundles were not promoted. The earlier raw artifacts remain local and unchanged; this focused comparison does not rerun that campaign.

The small comparison baseline is the exact workspace composition before this consolidation: its Chat role matches `3a58df5d3`, and its H3 reference includes the retained December 3 compression changes. It is frozen in [baseline.json](../experiments/studio_guidance/consolidation/baseline.json). The new reference differs additionally by its scoped purpose. This baseline avoids comparing against an obsolete pre-experiment H3 reference.

Relevant research notes: [R01](ai-research/R01-prompt-structure.md) distinguishes task scope and prompt organization; [R08](ai-research/R08-human-ai-collaboration.md) treats clarification and collaboration depth as task-dependent; [R06](ai-research/R06-hierarchical-planning.md) supports investigating production-level planning without establishing a particular Overview format; [R07](ai-research/R07-critique-revision.md) records limits of intrinsic self-correction. These notes inform the change; they do not prove its effectiveness or justify a new review/recovery loop.

## Focused conversational comparison

Scope: eight real `studio_chat`-equivalent calls on the user-selected Nullguard model, four per treatment, followed by one four-call scope correction check. Each treatment receives a fresh three-turn conversation: a minimal scholarship-to-graduation premise, a short tone preference, then an explicit request for a complete Overview. Actual replies feed the next turn. A separate focused continuity assessment includes a locked-door contradiction, a disappearing phone/hand transfer and an irrelevant music-heading detail. No multi-Scene authoring, structured Write operation, save or video render is run. The check stops at 12 calls, with no automatic retries or further optimization.

The [small runner](../experiments/studio_guidance/consolidation/run.py) uses the production Chat guidance composer and `run_freeform_chat` with the normal `studio_chat` sampling profile. Baseline and consolidated modules are frozen in each run manifest; outgoing messages, request hashes and raw results are retained under ignored `experiments/studio_guidance/runs/consolidation-nullguard-20261203/` and `consolidation-nullguard-scope-check-20261203/`. Process-local provider settings point to the already-running Ollama endpoint; no saved settings or managed runtime are changed.

The initial candidate still volunteered full Project Parameters from the opening premise (503 visible words), despite fewer grouped questions. One narrow correction restored the historical phrase “only when explicitly requested” and made a short conversational paragraph a preference. That final scope wording was checked with the same four consolidated requests; the baseline was not rerun. No additional wording variants or inference followed.

| Observed property | Current baseline | Initial consolidation | Final scope check |
| --- | --- | --- | --- |
| Opening reply, words | 104 | 503 | 132 |
| Tone reply, words | 160 | 203 | 110 |
| Requested Overview, words | 646 | 482 | 384 |
| Opening / tone question marks | 4 / 6 | 2 / 1 | 2 / 2 |
| Unrequested complete Project draft | No | Yes | No |
| Explicit Overview request stays in Concept field | Yes | Yes | Yes |
| Critique, words | 228 | 309 | 108 |

**Conversation:** Baseline asked grouped questions about background, conflict, name, job, setting and subject of study. The final opening proposed an optimistic indie drama and a concrete warm-campus/cool-study contrast, then asked about tone. Its follow-up focused on one character direction instead of three groups of questions. It was still three short paragraphs rather than one and continued to seek affirmation for a routine character choice; the paragraph instruction is a preference, not a cap. The final result is a useful practical distinction between discussion and requested drafting, not universal obedience to a length target.

**Overview:** The final request produced four developed paragraphs connecting premise/appeal, content/structure, progression/pacing and consistency/variation. It preserved the scholarship-to-graduation intent, hopeful-but-earned tone and small human moments; included libraries, coursework, peer support, thesis defense and graduation; and left individual Scene prompts for later. Its plan is still broad and act-based rather than a detailed Scene-by-Scene map. No fixed Scene quantity was requested. More words would not automatically make it a better blueprint.

**Judgment:** All treatments identified the impossible embrace across a locked door. The initial candidate proposed another physically incoherent hug through glass. The final check instead proposed a feasible visual connection with hands against the glass, but changed the embrace into that connection, missed the disappearing phone and hand transfer, and still added unrelated music-heading advice. Scope and editorial judgment therefore remain imperfect. The guidance establishes the intended standard; this check does not demonstrate reliable continuity assessment.

All 12 calls completed with `finishReason=stop`, with an 8,192-token reported context and 39,665 total model-reported tokens. The Chat modules in the original consolidation candidate were compared exactly with the final live manifest before the subsequent reconciliation described below. Sampling, model and output cap were unchanged. The runs were sequential, unblinded and single-sample, with genuinely diverging assistant histories; question marks and word counts are descriptive, not quality scores or independent question counts. No statistical superiority, video quality, cross-model transfer or complete authoring reliability is claimed. Inkling Mini 2 was unavailable in the observed local model list. Everyday evaluation remains appropriate.

To reproduce the small comparison with a fresh output directory:

```powershell
./venv/Scripts/python.exe experiments/studio_guidance/consolidation/run.py --output experiments/studio_guidance/runs/consolidation-replay
```

This makes eight Chat calls. `--treatment consolidated` limits it to four. It invokes no structured authoring or persistence operations.

## Audit and regression checks

122 focused Python tests and 51 Node tests passed for guidance composition and overrides, preserved domain contracts, historical experiments, explicit Write, partial-result preservation, Scene counts and Read snapshots. The updated XML test protects all seven criteria under Overview and compares the complete Scene definition plus unaffected Project fields against the historical reviewed text. No CI triggers were changed; workflows remain manually dispatched.

Review confirms no added network work at app startup, UI coupling, model calls in product behavior, schema/mutation changes, repair machinery or new filesystem state. This PR includes only the focused production changes, regression assertion, small conversational check and this report; unrelated uncommitted experiments remain in the workspace.

## Reconciliation with PR #1159

The final combined revision keeps the conversational instructions and H3 compression/task wording from the tested consolidation. The creative-development and directorial-quality wording agreed with the author is used in shared default blocks, together with the exact same seven-criterion Overview field definition for Chat and all four Write profiles. The Write-specific instruction to carry forward the developed Scene map and the explicit dialogue requirement remain. Existing full-module overrides continue to replace their defaults. The focused test now checks that each shared block occurs exactly once in every default request composition. The earlier model and regression results above apply to the pre-reconciliation candidate, not the exact combined revision; no additional inference or full regression run was performed during reconciliation.
