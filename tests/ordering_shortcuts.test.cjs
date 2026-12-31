'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function read(name) {
  return fs.readFileSync(path.join(__dirname, '../tool/js', name), 'utf8');
}
function section(source, start, end) {
  const begin = source.indexOf(start);
  const finish = source.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin);
  return source.slice(begin, finish);
}

test('Inference arrow clicks send a single adjacent or boundary reorder; drag position remains supported', async () => {
  const source = read('inference_queue.js');
  const list = {};
  const payloads = [];
  const context = {
    list,
    postJson: async (url, payload) => {
      assert.equal(url, '/fs/inference');
      payloads.push(JSON.parse(JSON.stringify(payload)));
    },
    refresh: async () => {},
    window: { dispatchEvent() {}, reportConsoleError(_, err) { throw err; } },
    CustomEvent: class {},
  };
  vm.runInNewContext(
    section(source, '  function action(', '  function bind(') +
    section(source, '    list.onclick =', "    document.addEventListener('pointerdown'"),
    context,
  );
  for (const [operation, shiftKey] of [
    ['reorder_up', false], ['reorder_down', false],
    ['reorder_up', true], ['reorder_down', true], ['cancel', true],
  ]) {
    const button = { dataset: { inferenceQueueAction: operation, jobId: 'A' } };
    list.onclick({
      shiftKey,
      target: { closest: (selector) => selector === '[data-inference-queue-action]' ? button : null },
    });
  }
  await context.window.reorderInferenceQueueToPosition('A', 2);
  assert.deepEqual(payloads, [
    { operation: 'reorder', jobId: 'A', direction: 'up' },
    { operation: 'reorder', jobId: 'A', direction: 'down' },
    { operation: 'reorder', jobId: 'A', direction: 'top' },
    { operation: 'reorder', jobId: 'A', direction: 'bottom' },
    { operation: 'cancel', jobId: 'A' },
    { operation: 'reorder', jobId: 'A', position: 2 },
  ]);
});

function sceneFixture() {
  const source = read('storyboard.js');
  const handlers = {};
  const calls = [];
  const cards = ['A', 'B', 'C', 'D'].map(sceneId => ({
    dataset: { sceneId },
    removeAttribute(name) {
      if (name === 'data-scene-dragging') delete this.dataset.sceneDragging;
      if (name === 'data-scene-drop') delete this.dataset.sceneDrop;
    },
    closest(selector) { return selector === '.storyboard-scene-progress-card' ? this : null; },
  }));
  const storyState = { story: { id: 'project', sceneOrder: cards.map(card => card.dataset.sceneId) } };
  const context = {
    storyState,
    sceneProgression: {
      addEventListener(type, cb) { handlers[type] = cb; },
      querySelectorAll() { return cards.filter(card => card.dataset.sceneDrop); },
      contains() { return false; },
    },
    closeSceneActionMenus() {},
    setSaveState() {},
    flushPendingSaves: async () => { calls.push('flush'); },
    request: async payload => {
      calls.push(JSON.parse(JSON.stringify(payload)));
      return { story: { id: payload.storyId, sceneOrder: payload.sceneOrder } };
    },
    renderStory() {},
    reportError(error) { throw error; },
  };
  vm.runInNewContext(
    section(source, '  function reorderScene(', '  function insertDirectorSceneAfter(') +
    section(source, '    var sceneDrag = null;', "    sceneProgression.addEventListener('click'"),
    context,
  );
  function event(target) {
    return {
      target, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      dataTransfer: {
        setData(type) { assert.equal(type, 'application/x-webcap-scene'); },
      },
    };
  }
  function start(from) {
    const card = cards[from];
    const step = {
      dataset: { sceneProgress: card.dataset.sceneId },
      closest(selector) { return selector === '[data-scene-progress]' ? this : card.closest(selector); },
    };
    handlers.dragstart(event(step));
    assert.equal(card.dataset.sceneDragging, 'true');
  }
  async function drop(to) {
    const over = event(cards[to]);
    handlers.dragover(over);
    handlers.drop(event(cards[to]));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(cards.every(card => !card.dataset.sceneDragging && !card.dataset.sceneDrop));
    return over.defaultPrevented;
  }
  return { start, drop, handlers, calls, storyState, context };
}

for (const [from, to, expected] of [
  [0, 3, ['B', 'C', 'D', 'A']],
  [3, 0, ['D', 'A', 'B', 'C']],
  [1, 2, ['A', 'C', 'B', 'D']],
]) {
  test('Scene drag inserts at target position ' + from + ' → ' + to, async () => {
    const f = sceneFixture();
    f.start(from);
    assert.equal(await f.drop(to), true);
    assert.deepEqual(f.calls, ['flush', { operation: 'reorder_scenes', storyId: 'project', sceneOrder: expected }]);
    assert.deepEqual(Array.from(f.storyState.story.sceneOrder), expected);
  });
}

test('Scene drag cancellation, drop on itself and navigation to another project do not save', async () => {
  const f = sceneFixture();
  f.start(0);
  f.handlers.dragend();
  await f.drop(3);
  f.start(1);
  await f.drop(1);
  f.start(0);
  f.storyState.story = { id: 'another', sceneOrder: ['A', 'B', 'C', 'D'] };
  await f.drop(3);
  assert.deepEqual(f.calls, []);
});

test('Scene menu move remains a one-step reorder', async () => {
  const f = sceneFixture();
  await f.context.reorderScene('C', -1);
  assert.deepEqual(Array.from(f.storyState.story.sceneOrder), ['A', 'C', 'B', 'D']);
});
