# Studio – Multimodal Storytelling

Status: Working notes / exploratory design

## Creative objectives

Bridge the gap between text-only fiction and fully generated cinematic video. Enable meaningful narrative progression, dramatic performance and emotional engagement without requiring every action to be rendered as video. Reduce authoring, review and regeneration overhead. Improve continuity relative to current H3 workflows; perfection is not a prerequisite for useful improvement.

## Supported media

Explore audio-only storytelling, narrated still images, and cinematic audiovisual scenes within a single project. Choose the medium according to narrative purpose. Retain the existing H3 video workflow and explore existing still-image workflows such as Krea 2 RAW. Lip synchronization is not an initial priority.

## Voice management

Treat recurring voices as reusable cast assets. Design a voice from a natural-language description and sample dialogue, generate candidates, audition them, select one, and persist its reference audio and transcript. Reuse the original reference or its extracted representation across independent generations. Avoid chaining generated references. Speaker identity across scenes and emotional performances is a core quality requirement; assess improvement relative to H3 rather than demanding perfection.

## Generation infrastructure

WebCap orchestrates generation through existing ComfyUI API workflow patterns. ComfyUI handles inference. Initial candidate: Qwen3-TTS 1.7B VoiceDesign and Base, with design, voice extraction/persistence and speech generation workflows. VibeVoice 7B is an alternative, particularly for long-form multi-speaker audio. See [Qwen3-TTS](https://github.com/QwenLM/Qwen3-TTS), [ComfyUI integration candidate](https://github.com/deepglugs/comfyui-qwen3-tts), and [VibeVoice](https://github.com/microsoft/VibeVoice). Exact workflow contracts remain to be confirmed. Target hardware: RTX 5090 (32 GB VRAM), 64 GB system RAM. Aim for minutes of usable audio per generation rather than H3's 15-second limit; ten minutes is a useful aspirational duration, not a hard requirement.

## Studio evolution

Keep the interface focused and avoid unnecessary new controls. Explore how projects and scenes can accommodate different media, how the Director can assist with voice descriptions and narrative authoring, and how users can audition and select reusable voices. Preserve explicit user-controlled authoring and generation. Determine whether voice assets should be project-scoped or reusable across projects, and how media types affect scene prompts, duration, preview and assembly. No schema or UI layout decisions have been made.

## Next discussion

Define the high-level creative workflow and minimum Studio changes before committing to implementation details. Existing ComfyUI workflows can be validated and exported in API format for integration; this is not a prerequisite for continuing design discussion.


## MVP implementation plan (feature/studio-multimodal)

Scope: global reusable voice casting and standalone speech generation; no Scene schema, Director prompt, or assembly changes.

1. **Dependencies and capability:** Qwen3-TTS 1.7B VoiceDesign and Base, plus tokenizer. Candidate upstream repositories: https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign, https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base, https://huggingface.co/Qwen/Qwen3-TTS-Tokenizer-12Hz. Proposed local layout is ComfyUI/models/Qwen3-TTS/<repository-name>; exact loader directory and tokenizer handling must be confirmed against the selected custom-node version before downloading. Do not assume node identifiers or automatic downloads. Validate design and clone independently, export API JSON, record node version, input mapping, audio output shape and tested duration.
2. **Persistence foundation:** use config.output_root() for durable media-bearing voice assets and performances, with owner-local manifests; app_state_root() only for small host-local convenience state. Preserve reference WAV and exact transcript. Store generated speech as AAC/M4A after successful conversion, retain source if conversion fails. Atomic manifest writes; explicit deletion; no new FS_ROOT hidden roots.
3. **Vocal Blocks UI:** follow tool/js/studio_blocks.js and tool/tool.html interaction patterns, but own separate DOM and state. Add a Studio entry, searchable voice library, name/description/sample text editor, candidate auditioning and explicit selection. Open on demand; no hidden polling. Save drafts independently of inference. Separate speech editor and results playback. No slash insertion or hidden Director context.
4. **Inference integration:** extend tool/server/inference_runner.py as a domain client of the existing inference lane, using immutable payload snapshots, stable provider identity, existing transport and cancellation. Inspect inference_runtime.py and inference_models before choosing the smallest adapter. Do not modify GPU arbitration or queue semantics. Workflow templates under tool/templates/comfyui only after actual exports; missing templates fail explicitly before enqueue. Voice design request: description, exact sample transcript, seed. Performance request: selected immutable reference audio and transcript, target text, seed where supported. Finalize actual audio results before terminal success; preserve partial usable outputs. Do not add fake node mappings or fake success.
5. **Media ingestion:** inspect existing generate_store.py and media serving conventions; add audio-specific handling only where needed. Use existing ffmpeg facilities if available. Persist provenance (model, workflow, job, reference identity, text, format); do not chain generated references. Clean temporary media after durable ingest.
6. **Validation:** focused persistence, routes, browser lifecycle, queue cancellation/restart, missing workflow, output ingestion and regression tests. Live acceptance: design two candidates, audition and save one, generate two independent lines from it, reload and replay, compare identity by listening. Record actual duration/VRAM and compression size. No claim of live success until tested on training machine.

### Deferred external inputs
- Selected custom-node package/version and confirmed model directory.
- Two real ComfyUI API workflow exports and representative history/output responses.
- Live inference and listening tests on the target machine.

### Status
Plan only; implementation and live validation pending. Existing main remains unchanged.
