# Editable executable workflow defaults

This is the first, deliberately narrow implementation of
[workflow-first inference](inference_workflow_direction.md).

## Audit and scope

Generate, Studio and Test Generations now share the H3 workflow files and task
binding logic. Test retains its session planning, wildcard freeze, candidate
selection and strength sweep behavior. The queue/runtime is shared, and a
queued job keeps its frozen API graph. H3's sample counts, acceleration
filenames, strengths and sampling policy live in the API graphs. Krea2 already
shares one graph across its generation and Test surfaces, with separate
bindings for its built-in candidate node.

**MVP:** a mode is an ordinary ComfyUI API graph plus a small editable
binding document. The graph owns all rendering defaults; the binding document
names the mode, its model family, the node IDs WebCap needs for task inputs,
and optional controls for existing native graph inputs. It is not a second
recipe format, generic graph interpreter, or custom ComfyUI node.

### Using modes

Open **App Settings → Workflows**. Fields exposes native model assets,
fixed LoRAs, sampling and explicitly declared controls. Browse uses existing
ComfyUI object-info choices (manual input remains available offline).
**Workflow JSON** exposes the complete executable graph; **Bindings JSON**
exposes its task mapping. Switching views applies pending edits to the same
unsaved draft and reports validation warnings without preventing navigation.
Both raw documents remain editable even when their bindings disagree.

- Factory modes are immutable. Edit and **Save as new mode** (or **Duplicate**)
  to create a named custom mode. Custom modes appear with a pencil marker in
  the generation mode dropdowns. Save edits to a custom mode in place or
  Duplicate to retain both variants. Delete removes only that mode's files.
- Manual file changes are discovered on the next capabilities/prepare request;
  changes made in Settings refresh the existing Generate, Studio and Test
  mode selectors without rewriting prompts or other task fields.
- Revisions include both graph and bindings. A stale editor cannot overwrite
  externally changed files. New pairs are published together; editing a pair
  uses the shared reader lock and rolls back a failed replacement.
- A syntactically valid JSON-object pair with valid mode identity can be saved
  even if its task bindings are broken. Repair it in Settings; structurally
  invalid modes are not offered for new renders. Malformed JSON text remains
  an unsaved draft. Recipe-value warnings do not replace provider validation.

### Add a mode without changing application code

Under `<WebCap app-data>/state/inference-workflows/`, create a directory
named with a unique lowercase ID, containing exactly the two required files:

```
inference-workflows/
  classic-attention/
    workflow.json
    bindings.json
```

1. Export the **API-format** graph from ComfyUI as `workflow.json`. Keep
   the original editable canvas separately; WebCap does not convert canvas
   graphs or preserve layout through API JSON.
2. Copy the corresponding factory `*.bindings.json` from
   `tool/templates/comfyui/` to `bindings.json`. Set a unique `id` matching
   the folder, a display `label`, and the existing `modelId`. Remove
   `default`, `retired`, and `order`. Map each role in `nodes` to the
   actual API node ID in the graph. Node IDs may be entirely different;
   keep the supported task-node types, inputs and downstream connections.
3. Reopen the generation workspace or refresh its capabilities. Invalid
   custom modes are identified in Settings and not offered for new requests.
   An explicitly requested invalid mode errors rather than falling back.

Existing flat local copies of factory graphs are retained as separate
`<mode>-local` modes. They no longer silently replace shipped modes;
explicitly choose your local entry to keep using its recipe. Historical
Test-only overrides are left untouched and are not automatically activated.
Queued jobs already frozen retain their prior execution data.

### Optional attention example

Copy `tool/templates/comfyui/examples/classic-attention/` into the
inference-workflows directory above. Its only recipe changes from factory
Classic are the added Spark and SoL patch nodes and execution-time
ImpactSwitch between the diffusion model and fixed acceleration LoRA.
Sage (choice 2) is the initial graph value. The supplied binding document
declares the field:

```json
{
  "controls": [
    {
      "node": "164",
      "input": "select",
      "label": "Attention",
      "options": [
        {"value": 1, "label": "Unpatched"},
        {"value": 2, "label": "Sage"},
        {"value": 3, "label": "Spark (SM120)"},
        {"value": 4, "label": "SoL (SM120)"}
      ]
    }
  ]
}
```

This edits the literal switch input in the graph. No attention node or
algorithm is injected by WebCap. The switch is the graph's authority; the
option labels identify its connected inputs. This example needs the actual
Impact Pack and both dedicated SM120 node implementations installed. Test
the exported graph on the render GPU first; the WebCap automated tests
check graph and selection semantics, not GPU execution or image quality.
Do not enable the optional example as a factory default.

| Mode ID | Generate, Studio and Test Generations |
| --- | --- |
| classic (default) | minimax_h3_inference_classic_api.json |
| turbo (retired PDMD; existing jobs/scenes only) | minimax_h3_inference_single_api.json |
| lightx2v | minimax_h3_inference_lightx2v_api.json |
| quality | minimax_h3_inference_no_turbo_api.json |
| pika (Pika HD) | minimax_h3_inference_pika_api.json |
| pika_flex (Pika Flex) | minimax_h3_inference_pika_flex_api.json |
| krea2 | krea2_test_api.json |

H3 now shares one recipe and task binding path per mode. The canonical files
are the unchanged Generate/Studio recipes, so their named custom derivatives are available to all three surfaces. Test expands its wildcard prompt once
for the comparison and supplies zero or one content LoRA to the same power
loader used by Generate and Studio. The fixed acceleration LoRA is never
replaced by the candidate. The default Test candidate strength remains 0.9;
new evaluations use the selected strength for both model and CLIP, just like
production (the previous Test path always used CLIP strength 1). The native
rgthree loader can represent separate model/CLIP strengths when explicitly
requested. Already queued Test requests keep their original frozen graph,
LoRA ordering, and strength semantics.

Former Test-only override files are **not deleted or merged automatically**.
Review any intended Test-only recipe differences and apply them explicitly to
a new custom graph; deleting that custom mode does not delete the former Test file.

Pika HD keeps Classic's pruned FL2VA INT8 ConvRot, 32B INT8 ConvRot text encoder,
FP16 video VAE, FP32 audio VAE, Sage auto and Euler at eight steps with full
denoise. Its recipe differences are the full eight-step FL2VA Pika HD adapter,
the simple scheduler and native H3 sigma shifts (video 6, audio 3).

Pika Flex restores the corrected original graph from PR #1189, separately from
Pika HD. It uses pruned FL2VA INT8 ConvRot, the INT8 ConvRot text encoder and
video VAE, FP32 audio VAE, no attention or sigma-shift patch, and the original
model-only BF16 Flex FL2VA adapter at 1.0 **after** the content LoRA loader.
LCM uses six steps with manual sigmas `1.0, 0.972973, 0.923077, 0.8, 0.571429,
0.333333, 0.0`. Existing `pika` selections still choose Pika HD; the new mode
uses `pika_flex` and has its own independent recipe.

New selections do not offer PDMD; existing saved jobs and scenes retain their
recipe until a new mode is chosen.

### Existing insertion points

The following explicit API-node contract applies to these existing workflows.
These are stock IDs for reference only. Custom graphs can replace all IDs
through their binding file. A new model family, alternate task-node types,
or a different task operation still requires adapter support.

| Task input | H3 API node | Krea2 API node |
| --- | --- | --- |
| Prompt/wildcards | 146: wildcard_text, populated_text, seed | 332: wildcard_text, populated_text (Test expands beforehand) |
| Render seed | 129: noise_seed | 276: seed |
| Size | 115: aspect_ratio, megapixels | 328: dimensions |
| Duration | 133: value | Not supported |
| Selected content LoRAs | 138: append non-conflicting power-loader slots | 315: append non-conflicting power-loader slots |
| Test candidate | 138: same content LoRA binding (zero or one) | 334: LoraLoader candidate or bypass using its actual incoming links |
| References | 131: first_frame / last_frame; reserved LoadImage IDs 190 / 191 | Not supported |
| Output prefix | 141: filename_prefix | 213: filename_prefix |

In Krea2, Generate bypasses the candidate node using its own source links.
Preserve the installed task nodes, input names and paths to the selected
output. Other node values are workflow rendering policy. Fixed acceleration
LoRAs (e.g. H3 node 148 or other fixed loader entries) must remain in the
workflow rather than selected as content. Explicit LoRA slots in the frozen
graph determine workflow ownership; filenames are not recipe requirements.
The legacy H3 acceleration-name filter still excludes known acceleration
families from the content selector.

### Validation and provenance

- Load the selected graph before normalizing its task defaults; reject malformed
  graph formats and missing required binding fields. H3 checks that bound task
  nodes are structurally upstream of the declared output, not the internal
  sampler or model-chain wiring. Rendering metadata bindings are optional;
  linked or unrecorded settings are not guessed.
- Discover modes independently of factory asset installation. Resolve literal
  workflow assets through ComfyUI's existing `/object_info` choices and
  exact/unique portable names. Preserve unresolved literals for provider
  validation rather than rejecting possibly inactive branches. Explicit user
  LoRAs and staged Test candidates still require resolution.
- Retrieve results only from the declared output node; do not substitute
  previews or outputs from unrelated nodes. Sampling receipts describe the
  submitted graph configuration, not which dynamic branches actually ran.
- The existing provider `/prompt` call validates the submitted graph with actual
  node implementations. There is no separate WebCap renderer or new validator
  that tries to determine GPU/model compatibility.
- Freeze the graph, binding document, label and binding fingerprint together
  when preparing Generate, Studio and Test jobs. Older queued jobs without a snapshot use the packaged recipe.
  Store the effective executable graph and binding metadata in new results. Take regeneration uses its recorded template, not the edited local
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

The portable-mode MVP retains the existing model-family adapters,
fixed-asset resolution, output retrieval and queue. It does not introduce a
new plugin runtime, a ComfyUI node, per-render attention policy, or automatic
mapping of arbitrary node types. New H3 and Krea2 variants with the same task
contract are data-only additions. Real GPU validation is still required for
any new graph or optimization.
