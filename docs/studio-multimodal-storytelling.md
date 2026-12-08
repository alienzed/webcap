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
