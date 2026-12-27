# Workflow-first inference direction

**Design direction (2026-12-23), not current behavior.** This builds on the shared inference queue described in [the generic inference plan](generic_inference_generate_plan.md). It applies to Generate, Studio Takes and Test Generations equally.

## Goal

WebCap should understand and execute ComfyUI workflows, not independently implement how each model renders. Integrating a new base model or generation mode should generally be a workflow integration task, not an application development task. Do not replace today's black-box workflows with another layer of black-box configuration, a second workflow editor, or overlapping default settings.

## Ownership

- **ComfyUI owns rendering:** checkpoints, encoders, model-specific conditioning, fixed/distillation LoRAs, sampling, schedules, steps, attention, acceleration, decoding, and the workflow's defaults. Changing these should normally be a workflow edit.
- **WebCap owns the user's task:** selecting a workflow, supplying explicit generation inputs, queueing and observing execution, retrieving outputs, and preserving feature-specific context and provenance. Generate, Studio and Test must use the same execution and binding path; their distinct product behaviors remain their own.
- A mode is a named runnable workflow, not a second set of sampler/optimization policies in WebCap. Do not silently override a workflow to correct a bad default, substitute nodes or weights, or trade quality for speed. Correct the workflow itself.
- Keep existing GPU/runtime ownership, queue semantics and recovery invariants unchanged.

## Common workflow interface

Standardize the meaning of task inputs, not the internal node layout. Use a small shared vocabulary, exposing only fields the selected workflow actually supports:

| Common field | Meaning |
| --- | --- |
| Prompt | User-authored generation prompt; retain the resolved prompt when wildcard processing is used. |
| Seed | Explicit or resolved random seed, captured for reproducibility. |
| LoRAs | User-selected compatible LoRAs and strengths, including the candidate under evaluation; not the fixed acceleration LoRAs owned by the workflow. |
| Dimensions | Requested generation size or aspect; the workflow owns model-specific conversion and valid sizes. |

Capabilities such as duration, first/last frames, reference images or reference video are additional inputs only where meaningful. Identify the generated output(s) and media kind explicitly. A workflow without support for a field must not pretend to accept it.

Use **ComfyUI's native subgraphs and reusable blueprints** where they simplify authoring: prompt/wildcard processing, seed inputs, compatible LoRA loaders and reference preparation are candidates for shared components. H3 variants may share more than H3 and Krea2. Model-specific subgraphs may expose the same common inputs while keeping their own internal graph. Refer to [ComfyUI subgraphs](https://docs.comfy.org/interface/features/subgraph) and [blueprint publishing](https://blog.comfy.org/p/comfyui-0363-subgraph-publishing).

Native subgraphs are expanded when ComfyUI produces its executable API graph; a displayed subgraph port or widget name is not by itself proof of a stable API binding. Confirm the smallest explicit binding mechanism against actual H3 and Krea2 exports before implementing it. Prefer existing ComfyUI interfaces and workflow data over a custom node, registry, or translation layer unless demonstrated necessary.

## Portability and validation

- Import and export ordinary, editable ComfyUI workflows where available; preserve the native graph and layout rather than relying on reconstructing them from API JSON. Keep the corresponding executable graph for submission.
- WebCap should change only explicitly bound task inputs. With identical effective inputs and dependencies, a supported runnable workflow should execute in both applications. Let ComfyUI validate its own node wiring and execution requirements; surface broken required bindings or provider errors loudly with actionable detail instead of guessing, repairing or silently falling back.
- Capture the effective executable workflow and resolved inputs used for each queued job and resulting Generation, Take or Test rendition, along with the native editable workflow where available. Export should reproduce that specific graph, not today's default. Preserve the distinction between editable work and historical snapshots.
- New community workflows can be adapted in ComfyUI (with AI assistance if useful) to expose the common fields. Verify them directly in ComfyUI, then in WebCap with the same inputs. Only extend WebCap when an actual new capability requires application behavior, not merely different node wiring.

## First implementation boundary

Start with the existing H3 and Krea2 workflows and existing common inference runner. Demonstrate that their task inputs and outputs can be bound without model-specific rendering policy in WebCap, and that native and executable workflow round trips work. Preserve the known-good H3 Classic behavior during migration. Remove redundant adapters and hardcoded sampling settings as they become unnecessary. Do not add a generic workflow builder or new settings hierarchy preemptively.

A successful migration reduces WebCap-owned rendering code and makes workflow iteration possible without redeveloping the app. This document records direction, not a new mandatory implementation schema or a claim that migration is complete.

The first file-based defaults MVP and its current binding/validation limits are
documented in [Portable workflow modes and editable bindings](workflow_defaults_mvp.md).
