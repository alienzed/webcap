// Run with: node --test tests/generations_take_actions.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Minimal DOM: exercises the real keyed pending-card renderer, not a replacement implementation.
class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.className = '';
    this.attributes = {};
    this.listeners = {};
    this.textContent = '';
    this.disabled = false;
    this.style = {};
    this.popoverOpen = false;
  }
  get parentElement() { return this.parent; }
  showPopover() { this.popoverOpen = true; }
  hidePopover() { this.popoverOpen = false; }
  focus() { this.focused = true; }
  getBoundingClientRect() { return {left: 550, top: 100, width: 200, height: 400}; }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() {
    if (!this.parent) return null;
    return this.parent.children[this.parent.children.indexOf(this) + 1] || null;
  }
  get classList() {
    return {
      contains: name => this.className.split(' ').includes(name),
      toggle: (name, active) => {
        const names = new Set(this.className.split(' ').filter(Boolean));
        if (active) names.add(name); else names.delete(name);
        this.className = [...names].join(' ');
      }
    };
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  closest(selector) {
    const cls = selector.match(/\.([a-zA-Z0-9_-]+)/);
    const attr = selector.match(/\[data-([a-zA-Z0-9_-]+)\]/);
    const key = attr ? attr[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) : '';
    for (let node = this; node; node = node.parent) {
      if ((!cls || node.classList.contains(cls[1])) && (!key || Object.hasOwn(node.dataset, key))) return node;
    }
    return null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name.startsWith('data-')) delete this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())];
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, before) {
    child.remove();
    child.parent = this;
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, child);
    return child;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
  }
  set innerHTML(value) { this.children = []; this.html = value; }
  get innerHTML() { return this.html || ''; }
  querySelectorAll(selector) {
    const cls = selector.match(/\.([a-zA-Z0-9_-]+)/);
    const attr = selector.match(/\[data-([a-zA-Z0-9_-]+)\]/);
    const dataName = attr ? attr[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()) : '';
    const tag = /^[a-zA-Z][a-zA-Z0-9-]*$/.test(selector) ? selector : '';
    const matches = node => (!tag || node.tagName === tag) && (!cls || node.classList.contains(cls[1])) &&
      (!attr || Object.hasOwn(node.dataset, dataName));
    const found = [];
    for (const child of this.children) {
      if (matches(child)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function setup() {
  const nodes = {}, calls = [], errors = [], copied = [];
  const env = {
    console,
    navigator: { clipboard: { writeText: async text => copied.push(text) } },
    Uint32Array,
    Date,
    document: {
      getElementById: id => nodes[id] || (nodes[id] = new Element()),
      createElement: tag => new Element(tag)
    },
    window: {
      APP_CONFIG: {},
      innerWidth: 1280,
      innerHeight: 800,
      reportConsoleError: (...args) => errors.push(args),
      refreshInferenceQueue: async () => {}
    },
    formatInferenceJobStatus: job => String(job.status || ''),
    fetch: async (url, options) => {
      const payload = JSON.parse(options.body);
      calls.push({ url, ...payload });
      return { ok: true, json: async () => ({
        job: { jobId: payload.jobId, modelId: 'h3',
          status: payload.operation === 'cancel' ? 'cancelled' : 'stopping' }
      }) };
    }
  };
  let source = fs.readFileSync(path.join(__dirname, '..', 'tool/js/generate.js'), 'utf8');
  assert.ok(source.includes('  bindUi();'), 'expected Generations entrypoint');
  source = source.replace('  bindUi();', `
    window.takeTestApi = {
      state: generateState,
      syncPreview: syncGenerationPreviewCard,
      requestAction: requestGenerationJobAction,
      handleAction: handleGenerationJobAction,
      buildTakeCard,
      buildTakeDetails,
      takeSummary,
      openTakeDetails,
      closeTakeDetails,
      renderTakes
    };
  `);
  // The standalone renderer fixture does not initialize the full form/dropzones.
  const startupCall = source.lastIndexOf('  resetGeneratePromptScratch();');
  assert.ok(startupCall > 0, 'expected Generations form initialization at startup');
  source = source.slice(0, startupCall) + source.slice(startupCall + '  resetGeneratePromptScratch();'.length);
  vm.createContext(env);
  vm.runInContext(source, env, { filename: 'generate.js' });
  return { env, nodes, calls, errors, copied, api: env.window.takeTestApi };
}

test('queued, backlogged and running Takes expose the correct independent actions', async () => {
  const { api, nodes, calls } = setup();
  api.syncPreview({ jobId: 'queued', modelId: 'h3', status: 'queued' }, true);
  const takes = nodes['generate-takes'];
  const queuedEntry = takes.querySelector('.generate-take-pending-entry[data-generation-job-id]');
  const queuedButton = queuedEntry.querySelector('[data-generate-job-action]');
  assert.equal(queuedButton.textContent, '×');
  assert.equal(queuedButton.getAttribute?.('aria-label') || queuedButton.attributes['aria-label'], 'Cancel this queued Take');
  assert.equal(queuedButton.dataset.generateJobAction, 'cancel');

  api.syncPreview({ jobId: 'backlog', modelId: 'h3', status: 'backlog' });
  const backlogEntry = takes.children[0];
  assert.equal(backlogEntry.querySelector('[data-generate-job-action]').textContent, '×');

  api.syncPreview({ jobId: 'running', modelId: 'h3', status: 'running' }, true);
  const runningEntry = takes.children[0];
  const runningButton = runningEntry.querySelector('[data-generate-job-action]');
  const stageButton = nodes['generate-active-preview'].querySelector('[data-generate-job-action]');
  assert.equal(runningButton.textContent, '■');
  assert.equal(stageButton.textContent, 'Stop');
  assert.equal(stageButton.dataset.jobId, 'running');
  assert.equal(runningEntry.children[0].tagName, 'button');
  assert.equal(runningEntry.children[1].tagName, 'button', 'action is a sibling, not nested inside the Take button');

  await api.requestAction('cancel', 'queued');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { url: '/fs/inference', operation: 'cancel', jobId: 'queued' });
  assert.equal(queuedEntry.parent, null, 'only the cancelled Take should disappear');
  assert.equal(runningEntry.parent, takes);
  assert.equal(backlogEntry.parent, takes);

  const stopRequest = api.requestAction('stop', 'running');
  assert.equal(runningButton.disabled, true, 'prevent duplicate stop requests');
  assert.equal(stageButton.disabled, true, 'preview reflects the same in-flight request');
  await stopRequest;
  assert.deepEqual(calls[1], { url: '/fs/inference', operation: 'stop', jobId: 'running' });
  assert.equal(takes.children[0], runningEntry, 'polling and status changes preserve the Take DOM');
  assert.equal(runningButton.textContent, '…');
  assert.equal(runningButton.disabled, true);
  assert.equal(stageButton.textContent, 'Stopping…');

  api.syncPreview({ jobId: 'running', modelId: 'h3', status: 'stopped' });
  assert.equal(runningEntry.parent, null);
  assert.equal(api.state.activePendingJobId, '');
  assert.equal(backlogEntry.parent, takes, 'stopping does not cancel the rest of the queue');
});

test('a failed stop remains visible and its controls recover', async () => {
  const { env, nodes, errors, api } = setup();
  api.syncPreview({ jobId: 'running', modelId: 'h3', status: 'running' }, true);
  const button = nodes['generate-active-preview'].querySelector('[data-generate-job-action]');
  env.fetch = async () => { throw new Error('provider temporarily unreachable'); };
  await api.requestAction('stop', 'running');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Stop');
  assert.equal(api.state.pendingJobsById.running.status, 'running');
  assert.ok(errors.some(args => String(args[1]).includes('provider temporarily unreachable')),
    'operational failure should reach the global console');
});

test('Queued and running Take actions share the completed Take delete corner', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'tool/css/generate.css'), 'utf8');
  const stage = css.match(/\.generate-stage-pending \.generate-stage-job-action\s*\{([^}]*)\}/);
  assert.ok(stage, 'preview action must have a placement rule');
  assert.match(stage[1], /position:\s*absolute/);
  assert.match(stage[1], /top:\s*12px/);
  assert.match(stage[1], /right:\s*12px/);
  const shared = css.match(/\.generate-take-delete,\s*\.generate-take-job-action\s*\{([^}]*)\}/);
  assert.ok(shared, 'pending and completed Take controls should share positioning');
  assert.match(shared[1], /top:\s*10px/);
  assert.match(shared[1], /right:\s*10px/);
  assert.match(shared[1], /width:\s*28px/);
  assert.match(shared[1], /height:\s*28px/);
  assert.doesNotMatch(css, /\.generate-take-pending-entry \.generate-take-copy\s*\{/);
  const generateSource = fs.readFileSync(path.join(__dirname, '..', 'tool/js/generate.js'), 'utf8');
  assert.match(generateSource, /action\.className = 'generate-take-job-action'/);
});


test('completed Take summary puts recorded elapsed time and effective mode first', () => {
  const { api } = setup();
  const result = {jobId: 'take', mediaKind: 'video', modelId: 'minimax_h3',
    elapsedMs: 73500, settings: {aspectRatio: '16:9', duration: 8, samplingMode: 'turbo'},
    submittedSampling: {mode: 'lightx2v', steps: 8}, seed: 123};
  const entry = api.buildTakeCard(result);
  const card = entry.querySelector('.generate-take-card');
  assert.equal(card.querySelector('.generate-take-copy').children[1].textContent, '1m 14s elapsed · LightX2V v1.2');
  assert.equal(card.title, 'Load Take');
  const details = entry.querySelector('[data-generate-take-details]');
  assert.equal(details.dataset.generateTakeDetails, 'take');
  assert.equal(details.parent, entry, 'opening details must be independent of restoring the Take');
  assert.equal(api.takeSummary({elapsedMs: null, settings: {samplingMode: 'turbo'}}), 'Time not recorded · Turbo');
  assert.equal(api.takeSummary({elapsedMs: 13000, submittedSampling: {mode: 'turbo', steps: 4}}), '13s elapsed · PDMD');
  assert.equal(api.takeSummary({elapsedMs: 13000, submittedSampling: {mode: 'classic', steps: 8}}), '13s elapsed · Classic');
  assert.equal(api.takeSummary({elapsedMs: 13000, effectiveWorkflow: {}, submittedSampling: {mode: 'turbo', steps: 4}}), '13s elapsed · Turbo');
});

test('Take details expose full source and resolved prompts and recorded generation parameters without restoring', async () => {
  const { api, copied } = setup();
  const sourcePrompt = 'A {wildcard} prompt.' + ' Source segment.'.repeat(100);
  const resolvedPrompt = 'A resolved prompt.' + ' Result segment.'.repeat(100);
  const result = {jobId: 'take', modelId: 'minimax_h3', mediaPath: 'output/result.mp4',
    elapsedMs: 14000, sourcePrompt, resolvedPrompt, resolvedPromptCaptured: true,
    settings: {aspectRatio: '16:9', duration: 8}, seed: 0,
    submittedSampling: {mode: 'turbo', steps: 4, sampler: 'euler', scheduler: 'simple',
      loras: [{name: 'effective.safetensors', strength: 1}]}};
  api.state.activeResultKey = 'different-take';
  api.state.editorMode = 'working';
  const panel = api.buildTakeDetails(result);
  const prompt = panel.querySelector('[data-generate-prompt-text]');
  assert.equal(prompt.textContent, resolvedPrompt);
  const metadata = panel.querySelector('.generate-take-details-meta').children;
  const details = Object.fromEntries(metadata.filter((_, index) => index % 2 === 0)
    .map((term, index) => [term.textContent, metadata[index * 2 + 1].textContent]));
  assert.equal(details['Generation time'], '14s');
  assert.equal(details.Mode, 'PDMD');
  assert.equal(details.Steps, '4');
  assert.equal(details.Sampler, 'euler');
  assert.equal(details.Seed, '0');
  assert.equal(details.LoRAs, 'effective.safetensors · 1');
  const copy = panel.children[1].children[1];
  await copy.listeners.click();
  assert.equal(copied[0], resolvedPrompt);
  const viewer = panel.querySelector('.generate-prompt-viewer');
  const source = viewer.querySelectorAll('[data-generate-prompt-mode]')[1];
  viewer.listeners.click({target: source});
  assert.equal(prompt.textContent, sourcePrompt);
  await copy.listeners.click();
  assert.equal(copied[1], sourcePrompt);
  assert.equal(api.state.activeResultKey, 'different-take');
  assert.equal(api.state.editorMode, 'working');
  assert.equal(panel.querySelector('[data-generate-take-organize-path]').dataset.generateTakeOrganizePath, result.mediaPath);
});


test('Take details open independently, preserve the keyed card, and close on dismissal or removal', () => {
  const {api, nodes} = setup();
  const result = {jobId:'one', modelId:'minimax_h3', mediaPath:'result.mp4', sourcePrompt:'A prompt'};
  api.state.activeResultKey = 'other';
  api.renderTakes([result]);
  const host = nodes['generate-takes'];
  const entry = host.children[0];
  const button = entry.querySelector('[data-generate-take-details]');
  api.openTakeDetails(button, result);
  const panel = entry.querySelector('.generate-take-details-popover');
  assert.equal(panel.popoverOpen, true);
  assert.equal(button.attributes['aria-expanded'], 'true');
  assert.equal(api.state.activeResultKey, 'other');
  api.renderTakes([result]);
  assert.equal(host.children[0], entry);
  assert.equal(entry.querySelector('.generate-take-details-popover'), panel);
  panel.listeners.toggle({newState:'closed'});
  assert.equal(button.attributes['aria-expanded'], 'false');
  assert.equal(panel.parent, null);
  api.openTakeDetails(button, result);
  api.renderTakes([]);
  assert.equal(button.attributes['aria-expanded'], 'false');
  assert.equal(entry.parent, null);
});
