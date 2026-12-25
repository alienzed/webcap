# Editable executable workflow defaults

This is the first, deliberately narrow implementation of
[workflow-first inference](inference_workflow_direction.md).

## Audit and scope

Generate and Studio share the inference adapters. Test Generations uses the same
queue/runtime, but retains separate adapters and freezes its API graph at
Session creation. H3's exact sample counts, acceleration filenames, strengths
and sampler checks previously duplicated the values already present in the API
graphs. Krea2 has one graph shared by Generate and Test, and the built-in
candidate node is bypassed for Generate.

**MVP:** the executable ComfyUI graph itself is the editable default. Keep the
same task fields and existing workflow IDs, including legacy aliases. Do not
add a second recipe format, universal graph interpreter or custom ComfyUI node.
Use the existing object-info asset lookup and normal ComfyUI submission for
validation. The settings form edits selected native inputs, and the JSON view edits the complete API graph directly.

### Using the defaults

Open **App Settings → Workflows** and select a registered workflow. The form
reads the effective graph, showing its diffusion model, text encoder, VAEs,
existing fixed LoRA names/strengths, and applicable sampler, schedule, steps,
denoise or explicit sigmas. **Browse…** opens a searchable list from the
node’s ComfyUI object-info metadata (including V1 and V3 combo inputs);
manual entry remains available offline. **JSON** exposes the complete API-format
workflow as editable text. Switching between Fields and JSON applies pending
edits to the same draft without saving, and malformed JSON stays editable until
corrected. The JSON editor checks API format and existing WebCap bindings;
ComfyUI still validates the executable graph when submitted.
Content/candidate LoRA inputs are excluded from the Fields view and populated at generation time. The fixed LoRA enable
toggle is available only for slots that already support it.

**Save workflow** creates or updates the complete local API JSON only if
something changed. **Reset to factory** deletes that workflow's local copy
(including any manual edits); it also works if the copy has malformed JSON.
Reload reads the current file, and neither view can overwrite a newer manual edit with a stale revision. These actions are separate from the main app-config save and
apply to newly queued requests without rebooting. Field edits validate
literal types/numeric values; ComfyUI still validates asset availability and
model/node compatibility on submission.

The same files can be edited manually:

1. Find the shipped graph in `tool/templates/comfyui/`.
2. Copy the complete API-format JSON, with its existing filename, into
   `<WebCap app-data>/state/inference-workflows/` (create the directory if
   necessary). The app-data root is described in
   [filesystem state](filesystem_state_contract.md), including the optional
   `filesystem.app_data_root` override.
3. Edit the model, encoder, VAE, workflow-owned LoRA names/strengths, sampler,
   scheduler/sigmas and other existing node values in that copy. Keep the
   task bindings below intact. Select that workflow in WebCap as usual.
4. The next newly queued request reads the local graph. No restart or code
   change is needed. To restore factory defaults, remove the local copy.
   Invalid API JSON or absent binding inputs fail; WebCap does not silently
   use the factory graph instead.

The local file is a complete API graph, not a set of overrides merged into the
built-in file. It survives app updates; after updates, verify the binding
contract and required custom nodes. Keep a native ComfyUI canvas workflow
separately if editing/exporting from ComfyUI. WebCap does not yet import the
canvas format or convert back to it.

| Mode ID | Generate and Studio | Test Generations |
| --- | --- | --- |
| classic (default) | minimax_h3_inference_classic_api.json | minimax_h3_test_classic_api.json |
| turbo (retired PDMD; existing jobs/scenes only) | minimax_h3_inference_single_api.json | minimax_h3_test_single_api.json |
| lightx2v | minimax_h3_inference_lightx2v_api.json | minimax_h3_test_lightx2v_api.json |
| quality | minimax_h3_inference_no_turbo_api.json | minimax_h3_test_no_turbo_api.json |
| pika (Pika HD) | minimax_h3_inference_pika_api.json | minimax_h3_test_pika_api.json |
| Krea2 | krea2_test_api.json | krea2_test_api.json |

Why two H3 graphs per mode? The existing accelerated Test recipes put a
candidate at node 148 **before** the fixed acceleration entry in the power
loader, while Generate/Studio apply content LoRAs **after** the standalone
acceleration node. Pika HD follows the same insertion points as Classic on
each surface. Its only inference-specific changes from Classic are the
full eight-step FL2VA Pika HD adapter, the simple scheduler and native H3
sigma shifts (video 6, audio 3). It keeps Classic's pruned FL2VA INT8 ConvRot,
32B INT8 ConvRot text encoder, FP16 video VAE, FP32 audio VAE, Sage auto and
Euler at eight steps with full denoise. Existing task inputs remain unchanged;
the personal content LoRA stack in a reference ComfyUI graph is not a factory
default. Existing local overrides remain authoritative; reset a Pika override
to factory to adopt the HD recipe.

New selections do not offer PDMD; existing saved jobs and scenes retain their
recipe until a new mode is chosen.
Changing the order or moving a fixed LoRA between different loaders can change
the result. Keep the corresponding local H3 graphs separately editable until
an intentional, GPU-validated migration to the same graph. Krea2 already has a
single default file. A Test session still evaluates one candidate per
rendition; Generate/Studio retain multiple selected LoRAs.

### Existing insertion points

The following explicit API-node contract applies to these existing workflows.
A new family or deliberately reorganized node layout still needs a small
adapter/binding change; this MVP does not claim arbitrary imports work.

| Task input | H3 API node | Krea2 API node |
| --- | --- | --- |
| Prompt/wildcards | 146: wildcard_text, populated_text, seed | 332: wildcard_text, populated_text (Test expands beforehand) |
| Render seed | 129: noise_seed | 276: seed |
| Size | 115: aspect_ratio, megapixels | 328: dimensions |
| Duration | 133: value | Not supported |
| Selected content LoRAs | 138: append non-conflicting power-loader slots | 315: append non-conflicting power-loader slots |
| Test candidate | 148: LoraLoader candidate or bypass using its actual incoming links | 334: LoraLoader candidate or bypass using its actual incoming links |
| References | 131: first_frame / last_frame; reserved LoadImage IDs 190 / 191 | Not supported |
| Output prefix | 141: filename_prefix | 213: filename_prefix |

In Krea2, Generate bypasses the candidate node using its own source links.
Preserve the installed task nodes, input names and paths to the selected
output. Other node values are workflow rendering policy. Fixed acceleration
LoRAs (e.g. H3 production 148 or 164, H3 Test 138/164) must remain in the
workflow rather than selected as content. Explicit LoRA slots in the frozen
graph determine workflow ownership; filenames are not recipe requirements.
The legacy H3 acceleration-name filter still excludes known acceleration
families from the content selector.

### Validation and provenance

- Load the selected graph before normalizing its task defaults; reject malformed
  graph formats and missing required binding fields. H3 checks the prompt,
  content-model, noise and sampler chain; exact sampler names, sampling
  schedules, steps, and acceleration weights are not imposed by Python.
- Resolve workflow assets via ComfyUI's existing `/object_info` choices and
  exact/unique portable names. A missing/ambiguous workflow asset is an error.
  Test's staged-candidate lookup is separate from fixed workflow assets.
- The existing provider `/prompt` call validates the submitted graph with actual
  node implementations. There is no separate WebCap renderer or new validator
  that tries to determine GPU/model compatibility.
- Freeze new Generate and Studio templates when preparing the job, as Test
  already does. Older queued jobs without a snapshot use the packaged recipe.
  Store the effective executable graph and existing fingerprint in new result
  metadata. Take regeneration uses its recorded template, not the edited local
  workflow. Older Takes without a snapshot can only use the packaged recipe.
  The graph records actual provider paths; references may need to be uploaded
  again to replay it, and physical model files still need to be available.
  Loading a Generate result into the Working editor continues to be an edit
  operation, not a promise of exact historical replay.

## ComfyUI interfaces and next step

The local [server routes](https://docs.comfy.org/development/comfyui-server/comms_routes)
already expose object information and validate an executable prompt on
submission. WebCap uses those endpoints today. No SDK or new service is needed
for this phase. [Subgraphs](https://docs.comfy.org/custom-nodes/js/subgraphs)
can help authors reuse native nodes, but native local, execution and locator
IDs differ. A stable binding mechanism must be verified on actual API exports
before adopting them; never infer a binding from display labels alone.

Safe implementation sequence:

1. Share workflow loading and fixed-asset resolution; preserve the stock files,
   task forms, queue, and candidate ordering.
2. Replace hardcoded H3 rendering-policy validation with submitted-graph facts
   and checks of the actual insertion boundaries. Freeze and record the graph.
3. Validate stock submitted graphs against the previous implementation, and
   exercise customized graphs and visible failures through the three surfaces.
   Test real render equivalence and variant LoRA ordering on the training GPU.
4. Only after the GPU check, consolidate Test/production recipes where the
   ordering is intentionally agreed. The settings editor exposes selected
   native loader/sampling inputs with on-demand object-info pickers and a raw
   JSON editor; both save the actual API graph, not a parallel settings database. A native
   canvas import/export and portable binding discovery are follow-up proofs,
   not part of this MVP.
