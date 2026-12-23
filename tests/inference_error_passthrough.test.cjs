const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');

const source = fs.readFileSync('tool/js/inference_queue.js', 'utf8');
const begin = source.indexOf('  function reportExecutionFailure(queue) {');
const end = source.indexOf('  function renderToggle(jobs) {', begin);
assert.ok(begin > 0 && end > begin, 'Production inference queue error passthrough exists');

function makeReporter() {
  const reported = [];
  const sandbox = {
    state: {reportedExecutionFailure: ''},
    window: {reportConsoleError(source, error) {reported.push({source, message: error.message});}}
  };
  vm.runInNewContext(source.slice(begin, end) + '\nthis.report = reportExecutionFailure;', sandbox);
  return {check: sandbox.report, reported, state: sandbox.state};
}

test('ComfyUI execution error passes through unmodified and exactly once while paused', () => {
  const reporter = makeReporter();
  const detail = 'Inference paused after an execution error: ComfyUI request failed (HTTP 400): ' +
    '{"error":{"type":"prompt_outputs_failed_validation"},"node_errors":{"42":{"errors":[{"message":"Missing model checkpoint.safetensors"}]}}}';
  const queue = {paused: true, pauseReason: detail};
  reporter.check(queue);
  reporter.check(queue);
  assert.equal(reporter.reported.length, 1);
  assert.equal(reporter.reported[0].source, 'Inference Queue');
  assert.equal(reporter.reported[0].message, detail);
});

test('completed ComfyUI job with WebCap filesystem failure reaches the Console verbatim', () => {
  const reporter = makeReporter();
  const detail = 'Inference paused after an execution error: Could not move saved ComfyUI Test output\n\n' +
    'Last recorded ComfyUI status: completed\n\nWebCap traceback:\n' +
    '  File "epoch_test_bench.py", line 344, in _move_saved_output\n' +
    'PermissionError: [Errno 13] Permission denied: source.mp4\n' +
    'Source: source.mp4\nDestination: result.mp4';
  reporter.check({paused: true, pauseReason: detail});
  assert.equal(reporter.reported.length, 1);
  assert.equal(reporter.reported[0].source, 'Inference Queue');
  assert.equal(reporter.reported[0].message, detail);
});

test('manual pause and ordinary scheduling waits are not logged as failures', () => {
  const reporter = makeReporter();
  reporter.check({paused: true, pauseReason: 'Queue paused by the user.'});
  reporter.check({paused: false, waitReason: 'Waiting for GPU'});
  reporter.check({paused: true, pauseReason: ''});
  assert.equal(reporter.reported.length, 0);
});

test('new error is logged, and resuming re-arms reporting for subsequent failures', () => {
  const reporter = makeReporter();
  const first = 'Inference paused after an execution error: missing node';
  const second = 'Inference paused after an execution error: missing checkpoint';
  reporter.check({paused: true, pauseReason: first});
  reporter.check({paused: true, pauseReason: second});
  reporter.check({paused: false});
  reporter.check({paused: true, pauseReason: second});
  assert.deepEqual(reporter.reported.map(x => x.message), [first, second, second]);
});

test('queue visibly displays original pause reason and exposes it on the toggle tooltip', () => {
  assert.match(source, /summary\.textContent = state\.queue\.paused/);
  assert.match(source, /summary\.classList\.toggle\('inference-queue-failure'/);
  assert.match(source, /title \+= '\\n' \+ state\.queue\.pauseReason/);
  assert.match(source, /reportExecutionFailure\(state\.queue\)/);
});

test('failure panel formats first line while retaining complete technical traceback', () => {
  const begin = source.indexOf('  function formatExecutionFailure(reason) {');
  const end = source.indexOf('  function renderFailureDetails() {', begin);
  assert.ok(begin > 0 && end > begin);
  const sandbox = {};
  vm.runInNewContext(source.slice(begin, end) + '\nthis.format = formatExecutionFailure;', sandbox);
  const detail = "Inference paused after an execution error: ModuleNotFoundError: No module named 'triton' (128 / PatchSageAttention)\n\nTraceback:\n  import triton";
  const result = sandbox.format(detail);
  assert.equal(result.summary, "ModuleNotFoundError: No module named 'triton' (128 / PatchSageAttention)");
  assert.equal(result.full, detail);
  assert.match(result.detail, /import triton/);
});

test('queue error panel is wired without replacing existing scheduling or refresh', () => {
  assert.match(source, /renderFailureDetails\(\);/);
  assert.match(source, /navigator\.clipboard\.writeText\(failure\.full\)/);
  assert.match(source, /toggle\.classList\.toggle\('inference-has-error'/);
});

test('Inference error heading retains room for title beside compact Copy Error control', () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  const css = fs.readFileSync('tool/css/workspace_shell.css', 'utf8');
  assert.match(html, /class="inference-queue-error-heading"><strong>Inference execution failed<\/strong><button id="inference-queue-error-copy"/);
  const heading = css.match(/\.inference-queue-error-heading strong\s*\{([^}]+)\}/);
  const button = css.match(/\.inference-queue-error-heading \.review-captions-btn\s*\{([^}]+)\}/);
  assert.ok(heading && button, 'error heading and button have dedicated scoped layout rules');
  assert.match(heading[1], /flex:\s*1 1 auto/);
  assert.match(heading[1], /min-width:\s*0/);
  assert.match(button[1], /flex:\s*0 0 auto/);
  assert.match(button[1], /width:\s*auto/);
  assert.match(button[1], /white-space:\s*nowrap/);
});


test('failed inference banner links only the recorded failed job, not a guessed first queued job', () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  assert.match(html, /id="inference-queue-error-source"/);
  const widgets = {};
  for (const id of ['inference-queue-error', 'inference-queue-error-message',
    'inference-queue-error-traceback', 'inference-queue-error-source']) {
    const hidden = new Set(['hidden']);
    widgets[id] = {
      classList: {
        toggle(name, yes) { if (yes) hidden.add(name); else hidden.delete(name); },
        contains(name) { return hidden.has(name); }
      },
      dataset: {},
      textContent: ''
    };
  }
  const state = {queue: {
    paused: true,
    pauseReason: 'Inference paused after an execution error: no lora found',
    failedJobId: 'specific-job',
    jobs: [
      {jobId: 'other-job', client: 'generate'},
      {jobId: 'specific-job', client: 'storyboard', sceneId: 'scene-3'}
    ]
  }};
  const first = source.indexOf('  function jobClientLabel(job) {');
  const firstEnd = source.indexOf('  function testCandidateTitle(job)', first);
  const begin = source.indexOf('  function formatExecutionFailure(reason) {');
  const end = source.indexOf('  function renderToggle(jobs) {', begin);
  assert.ok(first >= 0 && firstEnd > first && begin > firstEnd && end > begin);
  const sandbox = {state, el(id) { return widgets[id]; }};
  vm.runInNewContext(source.slice(first, firstEnd) + source.slice(begin, end) +
    '\nthis.render = renderFailureDetails;', sandbox);
  sandbox.render();
  assert.equal(widgets['inference-queue-error-source'].dataset.jobId, 'specific-job');
  assert.equal(widgets['inference-queue-error-source'].textContent, 'Open Storyboard source');
  assert.equal(widgets['inference-queue-error-source'].classList.contains('hidden'), false);
  assert.equal(widgets['inference-queue-error-message'].textContent, 'no lora found');

  state.queue.failedJobId = 'unknown-job';
  sandbox.render();
  assert.equal(widgets['inference-queue-error-source'].classList.contains('hidden'), true);
  assert.equal(widgets['inference-queue-error-source'].dataset.jobId, '');

  state.queue.failedJobId = 'specific-job';
  state.queue.paused = false;
  sandbox.render();
  assert.equal(widgets['inference-queue-error-source'].classList.contains('hidden'), true);
  assert.equal(widgets['inference-queue-error'].classList.contains('hidden'), true);
});
