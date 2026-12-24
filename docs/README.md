# WebCap Docs Map

Documentation index updated: 2026-11-20. Canonical Studio Director and Media Explorer references were reconciled against current code; older design/phase documents are historical where explicitly labeled. This is not a claim that every specialist document has undergone a line-by-line runtime audit.

This folder mixes three different kinds of documents:

1. Current-behavior references
2. Implementation notes for shipped features
3. Planning / design notes that are intentionally ahead of the code

Do not treat every file in `docs/` as live product truth.

## AI research references

- [AI research index](ai-research/README.md) — provisional model-interaction research agenda, feature mapping and candidate bibliography; not current behavior or implementation guidance.

## Canonical Current-Behavior References

Start here when you need to know what the app does today:

- `README.md` - top-level map of the app workspaces, shared shell, and workflows
- `docs/spec.md` - current behavior and route/workflow contract
- `docs/dataset_workflow.md` - end-to-end working flow
- `docs/config_file_system.md` - config-file discovery and edit flow
- `docs/filtered_selection_set.md` - visible-media training capture behavior
- `docs/train.md` - run capture, managed queue, Resume, and manual-handoff behavior
- `docs/training_runner_contract.md` - managed Training lifecycle, ownership, recovery, and failure behavior
- `docs/training_profiles.md` - supported models, persistent files, media requirements, and output roots
- `docs/training_review.md` - bucket review plus the relationship between Run setup overrides and persistent TOMLs
- `docs/dataset_config.md` - generated dataset roles, direct-folder capture, and saved-TOML behavior
- `docs/repeat_targeting.md` - fixed-reference repeat calculation and its separation from run epochs
- `docs/app_settings.md` - Settings tabs, runtime paths, Copy-to-Test roots, and repeat-reference setting; tab names reconciled 2026-10-18
- `docs/image_bucketing.md` - single-bucket image selection and audit behavior
- `docs/src_videos_semantics.md` - current `src_videos` rules
- `docs/phrase_copy.md` - helper panel, annotate strip, and tag copy/paste
- `docs/primer_mappings_v2.md` - structured mappings/rules storage and UI contract
- `docs/execution_queue.md` - shared inference/LLM scheduling, backlog, GPU arbitration, and Activity/queue boundaries; state path reconciled 2026-10-18
- `docs/gpu_coordination_invariants.md` - authoritative local-GPU coordination invariants; runtime truth, ownership, restart, and deterministic dispatch
- `docs/storyboard.md` - broad Storyboard storage and production reference, including historical pipeline sections; the current Director contract is documented separately
- `docs/studio-director-contract.md` - **authoritative Studio Director behaviour**: conversational role, visible explicit Read snapshots, direct Project/Scene Write, optional Action Advisor, History and verification
- `docs/studio-user-flows.md` - current Studio Director acceptance journeys and role boundaries
- `docs/studio-director-implementation.md` - dated implementation evidence; older phases in the same file are historical
- `docs/storyboard_llm_guidance.md` - underlying Storyboard authoring/generation boundaries and legacy operations; distinguished from current Studio controls
- `docs/studio-blocks.md` - current standalone Studio Blocks library and explicit `/` insertion workflow
- `docs/mmh3-prompt-runtime-context.txt` - **active H3 prompt-authoring reference for explicit Scene Write and specialist H3 operations**, not ordinary Studio Director chat or Project Write
- `docs/mmh3-prompt-guidelines.md` - human-readable H3 guidance and distinctions between active Studio and legacy Storyboard requests
- `INSTALLATION.md` - current installation/bootstrap and environment-diagnostics guide

## Shipped Feature Notes

- `docs/studio-prompt-assist-project-deep-qa.md` - implemented standalone Scene Prompt Assist and whole-Project Deep QA; the behavior contract also records future efficiency improvements.
- **Media Explorer (current implementation):** start with `README.md` (section *Media Explorer and Storage*) and `tool/js/media_explorer.js`. `docs/media_explorer_design.md` is the October 17 design baseline; `docs/media_explorer_ia_polish_plan.md` preserves earlier implementation phases, not the complete current shortcut/relocation contract.
- **Generate Library:** `docs/generate_library.md` is a proposed future Scratch/Saved architecture, not shipped behavior. Existing Generation record ownership and relocation are implemented by `tool/server/generate_store.py`.

These describe implemented features, but they are narrower than `README.md` / `docs/spec.md` and may lag if the UI is rearranged:

- `docs/create_set_from_results.md`
- `docs/duplicate_image.md`
- `docs/focused_annotation.md`
- `docs/annotation_term_affixes.md`
- `docs/review.md`
- `docs/console_panel.md`
- `docs/sets.md`
- `docs/face_counts.md` - Face Focus metadata and review reporting
- `docs/scene_complexity.md` - image scene-complexity metadata
- `docs/selection_pose_stack.md` - optional MediaPipe selection-pose analysis
- `docs/lora_initializer.md` - fine-tune-from-saved-LoRA workflow and validation rationale
- `docs/frame-scrubbing.md` - authoritative decoded-frame navigation and exact clip starts
- `docs/vision_schema_assist.md` - active Structured Sight / vocabulary discovery and guided tagging boundaries
- `docs/progressive_deep_qa.md` - implemented Deep QA behavior with dated implementation-plan history; current per-item retries differ from its original phase text
- `docs/studio-action-advisor-mvp.md` - shipped independent Action Advisor, enabled by default and configurable in Settings → Director; dated MVP rollout notes remain below

## Planning / Direction Docs

These are useful product notes, not authoritative implementation references:

- `docs/live_activity_panel.md` - design history for Activity presentation; verify shipped behavior in the app and execution queue reference
- `docs/model-modules.md` - North Star for model-owned training configuration and policy boundaries
- `docs/inference_workflow_direction.md` - workflow-first inference direction for Generate, Studio and Test: common task inputs, ComfyUI-owned rendering, portability and reusable subgraphs; not shipped behavior
- `docs/queue-semantics.md` - product queue-semantics North Star, **not** a claim that every fine-grained behavior is implemented
- `docs/studio-director-materialization-contract.md` - **historical** staged Studio intention-to-reviewed-Apply record; not the current contract
- `docs/studio-director-revamp.md` - **historical** evolution/design plan, not the present Studio Director primer or Write path
- `docs/filesystem_state_contract.md` - authoritative filesystem lifecycle rules (partially migrated; contains historical/planned sections)
- `docs/ui_gold_master.md`
- `docs/workspace_shell_architecture_audit.md` - pre-refactor shell audit retained as architecture history; superseded by the completed shell
- `docs/ui_shell_refactor_plan.md` - completed phased migration record for the permanent activity rail/header shell
- `docs/qa_panel.md`
- `docs/generate_config_mode.md` - current model/stage dataset configuration
- `docs/video_clip.md`
- `docs/vram_bucket_calibration.md` - implemented H3 shape calibration, persistent result reuse, Training Settings controls, and calibrated bucket margins
- `docs/stable_set_training_layout_plan.md` - approved set-root/logical-run layout and Resume implementation record
- `docs/webcap-lora-valley-candidate-detection.md` - retrospective TensorBoard valley selection and staged LoRA candidates
- `docs/high_confidence_analysis_scanner.md` - future confirmed-signal scanner boundaries and evidence rules
- `wildcard_template.md` - parked wildcard-template-builder concept

## Historical / Superseded

These are intentionally retained for context. Some have a current-status preface because later implementation superseded part of their original design:

- `docs/studio-director-useful-functions-consolidation.md` - historical scoped-workflow plan: its reviewed Write/Apply description is superseded by direct Write
- `docs/studio-director-expertise.md` - historical expertise audit baseline; its older operation matrix is not the active capability catalog
- `docs/studio-director-coherence-consolidation.md` - historical migration phases; coherence is now a separate explicit Project utility, outside the creative Write catalog; legacy tool retirement remains deferred

- `docs/epoch_test_bench_plan.md` - original Test Bench architecture; its in-memory FIFO and original session-placement design predate the shared inference lane
- `docs/prompt_assistant_activity_plan.md` - retained-model/activity-card implementation history; its original synchronous request transport predates the durable `llm` lane
- `docs/generic_inference_generate_plan.md` - implementation sequence/history; its current-baseline preface is maintained while older phase text remains historical

Additional superseded references:

- `docs/archive/ui-revamp-2026-07/` - completed workspace-consolidation planning; use `README.md` and `docs/spec.md` for current behavior
- `docs/archive/`
- `docs/feature_spec.md`
- `docs/caption-review.md`
- `docs/media_metadata.md`
- `docs/media_metadata_panel.md`
- `docs/phrases_tags_balance_unification.md`
- `docs/caption_requirements.md`
- `docs/train_execution_preflight.md`

## November 6 follow-up (historical checkpoint; Studio Review/Apply subsequently retired)

- **Verified against source:** Studio/Evaluation navigation labels; Project Overview/Scene units; explicit Read and receipts; advisory suggestions and captured values; full discussion handoff for Scene and Overview revisions; editable Review, selected-field conflict checks and atomic Scene-batch Apply; retained production shortcuts; local/remote runtime identity and current configuration defaults.
- **Corrected:** README's retired entry/exit and Overview/Focus instructions, implication that First Cut waits for chat-style Review, old 8K/4K runtime defaults, missing Studio Director/Blocks introduction, and conflicting legacy/current prompt-context descriptions in the Storyboard reference.
- **Evidence boundary:** this follow-up changes documentation only. It uses current code and the preceding real-model browser sanity check, not a new end-to-end test of every production, training or evaluation feature.

## October 30 audit record

- **Coverage:** inventoried 166 `docs/` files, checked local Markdown links in all 155 `.md` files, and compared priority active references against current source and tests. This was **not** a line-by-line semantic audit of every design/plan file.
- **Confirmed drift:** Deep QA's original fail-fast plan did not describe current per-item invalid-output deferral/retry; the H3 human reference blurred active Studio fields with legacy Story Guidelines/Entry/Exit state; the Studio expertise tracker still exposed already-resolved P0 items as fresh gaps. These references have dated corrections.
- **Links:** three bad relative paths in the archived `feature_spec.legacy-2026-05.md` were repaired; active Markdown links checked in this pass were valid.
- **Current-vs-history rule:** Plan, design, audit, and revamp documents are snapshots unless explicitly verified as present-tense contracts. Historical phase steps are preserved, not automatically converted into implementation requirements. A follow-up verified that legacy Storyboard prompt/context claims must not be read as current Studio instructions.
- **Training baseline:** model visibility, visible-media capture, per-run LR/rank/epochs/dropout overrides, fixed-reference repeat planning, logical-run ownership, lightweight Training History, and Resume/Test boundaries remain documented in their specialist references.

## Documentation maintenance notes

The README and this index describe navigation, not a guarantee that every specialist document has been audited recently. In particular, inspect queue persistence paths, output-root separation, UI labels, and implementation-status claims against current code before relying on older prose. Do not promote a proposal into shipped behavior merely because it appears in a design document.

When documents disagree, the current implementation and `AGENTS.md` constraints take precedence. Update any affected behavior reference alongside its code change.
