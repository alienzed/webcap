// Run with: node --test tests/studio_director_model_readiness.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../tool/js/director_chat.js'), 'utf8');
const shell = fs.readFileSync(path.join(__dirname, '../tool/js/workspace_shell.js'), 'utf8');
const common = fs.readFileSync(path.join(__dirname, '../tool/js/common.js'), 'utf8');
const workbench = fs.readFileSync(path.join(__dirname, '../tool/js/studio_director_workbench.js'), 'utf8');

function directorFixture() {
  const env = {
    window: {},
    localStorage: {getItem: () => null, setItem: () => {}},
    getDirectorModelPreference: () => '',
    document: {
      getElementById: () => ({}),
      createElement: () => ({})
    }
  };
  // Both immediate and DOMContentLoaded binding are valid bootstrap strategies.
  // Isolate the bridge without depending on which startup order Studio uses.
  const bootstrap = /  (?:bind\(\);|if \(document\.readyState === 'loading'\) document\.addEventListener\('DOMContentLoaded', bind\);\n  else bind\(\);)\n\}\)\(\);\s*$/;
  assert.match(source, bootstrap, 'expected Director bootstrap');
  const instrumented = source.replace(bootstrap, [
    '  syncControls = function () {};',
    '  window.__directorTest = { state: state, loadModels: loadModels };',
    '})();'
  ].join('\n'));
  vm.runInNewContext(instrumented, env, { filename: 'director_chat.js' });
  return { env, state: env.window.__directorTest.state, loadModels: env.window.__directorTest.loadModels,
    bridge: env.window.studioDirectorBridge };
}

test('a selected Director model is ready, without an extra manual choice', () => {
  const { state, bridge } = directorFixture();
  state.open = true;
  state.activeMode = 'storyboard';
  state.modelsLoaded = true;
  state.sessionReady = true;
  state.modelId = 'local::selected';
  assert.equal(bridge.isReady(), true);
  assert.equal(bridge.readinessMessage(), '');
  state.pending = true;
  assert.equal(bridge.isReady(), false);
  assert.match(bridge.readinessMessage(), /current Director request/);
  assert.doesNotMatch(bridge.readinessMessage(), /choose.*model/i);
});

test('a missing conversation or async model list is not misdiagnosed as a missing choice', () => {
  const { state, bridge } = directorFixture();
  state.open = true;
  state.activeMode = 'storyboard';
  state.sessionReady = false;
  state.modelId = 'local::selected';
  assert.match(bridge.readinessMessage(), /conversation is loading/);
  state.sessionReady = true;
  state.modelsLoaded = false;
  state.modelId = '';
  assert.match(bridge.readinessMessage(), /models are loading/);
  state.modelsLoaded = true;
  state.modelId = '';
  assert.match(bridge.readinessMessage(), /No Director model is available/);
  state.modelId = 'local::selected';
  state.attachmentPending = true;
  assert.match(bridge.readinessMessage(), /current Director request/);
  state.attachmentPending = false;
  state.open = false;
  assert.match(bridge.readinessMessage(), /Open Studio Director/);
});

function discoveryFixture(preference = '') {
  const {state, bridge, env, loadModels} = directorFixture();
  // Minimal native-select behavior: optgroups contain options and value selects by ID.
  function element(tag) {
    return {
      tag, value: '', disabled: false, children: [], dataset: {},
      appendChild(child) { child.parent = this; this.children.push(child); },
      remove() { this.parent.children = this.parent.children.filter(child => child !== this); },
      get options() { return this.children.flatMap(child => child.tag === 'optgroup' ? child.options : [child]); },
      set innerHTML(value) { this.children = []; this.value = ''; if (value) this.appendChild(element('option')); }
    };
  }
  const select = element('select');
  env.document.getElementById = id => id === 'director-chat-model' ? select : {};
  env.document.createElement = element;
  vm.runInNewContext(common.slice(common.indexOf('function formatDirectorModelLabel('),
    common.indexOf('window.renderDirectorModelOptions = renderDirectorModelOptions;')), env);
  const saved = [];
  const errors = [];
  env.window.reportConsoleError = (_source, err) => errors.push(err.message);
  env.getDirectorModelPreference = () => preference;
  env.setDirectorModelPreference = (_key, modelId) => { preference = modelId; saved.push(modelId); };
  state.open = true;
  state.activeMode = 'storyboard';
  state.sessionReady = true;
  const discover = async models => {
    env.fetch = async () => ({ok: true, json: async () => ({
      available: !!models.length, models, error: models.length ? '' : 'No models available'
    })});
    await loadModels();
  };
  return {state, bridge, env, select, saved, errors, discover, loadModels};
}

test('Director model discovery picks the available model automatically only without a preference', async () => {
  const {state, bridge, select, saved, discover} = discoveryFixture();
  await discover([]);
  assert.equal(state.modelId, '');
  assert.deepEqual(saved, []);
  await discover([{id: 'local::one'}, {id: 'remote::two'}]);
  assert.equal(state.modelId, 'local::one');
  assert.equal(select.value, state.modelId);
  assert.deepEqual(saved, ['local::one']);
  await discover([{id: 'local::one'}, {id: 'remote::two'}]);
  assert.deepEqual(saved, ['local::one']);
  assert.equal(bridge.isReady(), true);
});

test('Director discovery preserves an unavailable saved model through partial, empty, and failed catalogs', async () => {
  const {state, bridge, select, saved, errors, discover, env, loadModels} = discoveryFixture('remote::Qwen4');
  const other = {id: 'local::Qwen3.5'};
  const chosen = {id: 'remote::Qwen4'};
  await discover([other, chosen]);
  // Crash: HTTP succeeds but discovery reports no models. Recovery returns
  // the full catalog, where a different model is still first.
  await discover([]);
  assert.equal(state.modelId, chosen.id);
  assert.equal(select.value, chosen.id);
  assert.match(select.options.find(option => option.value === chosen.id).textContent, /unavailable/);
  await discover([other, chosen]);
  assert.equal(state.modelId, chosen.id);
  assert.equal(select.value, chosen.id);
  assert.deepEqual(saved, []);
  // A partially recovered catalog must not overwrite the preference either.
  await discover([other]);
  assert.equal(state.modelId, chosen.id);
  assert.equal(select.value, chosen.id);
  assert.match(select.options.find(option => option.value === chosen.id).textContent, /unavailable/);
  assert.equal(select.options.find(option => option.value === other.id).disabled, false);
  await discover([]);
  assert.equal(state.modelId, chosen.id);
  assert.equal(select.value, chosen.id);
  env.fetch = async () => { throw new Error('Connection lost'); };
  await loadModels();
  assert.equal(state.modelId, chosen.id);
  assert.equal(select.value, chosen.id);
  assert.ok(errors.some(message => message.includes('Connection lost')));
  assert.equal(bridge.isReady(), true); // A retry still targets the original model.
  await discover([other, chosen]);
  assert.equal(select.value, chosen.id);
  assert.doesNotMatch(select.options.find(option => option.value === chosen.id).textContent, /unavailable/);
  assert.deepEqual(saved, []);
});

test('synchronizing an explicit choice outside the local catalog shows that choice, not the old model', () => {
  const {env, select} = discoveryFixture();
  env.renderDirectorModelOptions(select, [{id: 'old'}], 'old', true);
  env.selectDirectorModelOption(select, 'new');
  assert.equal(select.value, 'new');
  assert.match(select.options.find(option => option.value === 'new').textContent, /unavailable/);
  env.selectDirectorModelOption(select, 'old');
  assert.equal(select.value, 'old');
  assert.equal(select.options.some(option => option.value === 'new'), false);
});

test('header refresh never saves a fallback over an existing preference', async () => {
  const {env, select, saved, errors} = discoveryFixture('remote::Qwen4');
  env.document.getElementById = id => id === 'app-header-director-model' ? select : {};
  vm.runInNewContext(shell.slice(shell.indexOf('function refreshApplicationDirectorModels()'),
    shell.indexOf('function refreshApplicationHeaderModels()')), env);
  env.fetch = async () => ({ok: true, json: async () => ({
    available: true, models: [{id: 'local::Qwen3.5'}]
  })});
  await env.refreshApplicationDirectorModels();
  assert.equal(select.value, 'remote::Qwen4');
  assert.match(select.options.find(option => option.value === select.value).textContent, /unavailable/);
  assert.equal(select.disabled, false);
  env.fetch = async () => { throw new Error('Offline'); };
  await env.refreshApplicationDirectorModels();
  assert.equal(select.value, 'remote::Qwen4');
  assert.equal(select.disabled, true);
  assert.deepEqual(saved, []);
  assert.ok(errors.includes('Offline'));
});

test('existing Vision selector fallback behavior is unchanged', () => {
  const {env, select} = discoveryFixture();
  assert.equal(env.renderDirectorModelOptions(select, [{id: 'other'}], 'missing'), 'other');
});

test('workbench uses the actual bridge readiness reason, not a guessed model prompt', () => {
  assert.doesNotMatch(workbench, /Choose a Director model first/);
  assert.doesNotMatch(workbench, /Open Director and choose a model first/);
  assert.match(workbench, /bridge\.readinessMessage\(\)/);
  assert.match(workbench, /window\.studioDirectorBridge\.readinessMessage\(\)/);
});
