'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('tool/js/set_scan.js', 'utf8');

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, 'Missing Set Intelligence code section: ' + start);
  return source.slice(from, to);
}

test('Live preview follows saved Sight while invalid attempts remain inspectable', () => {
  const state = {running: true, previewFileName: '', rawResponses: [], currentRawResponse: null};
  const context = vm.createContext({setScanState: state});
  const update = vm.runInContext(section('  function setCachedReportResponses(payload)',
    '  function requestCachedIntelligenceReport(') + '\nsetCachedReportResponses', context);
  const first = {file:'first.jpg', structured:true, sightUpdatedAt:1, sight:{description:'First saved observation.'}};
  const second = {file:'second.jpg', structured:false, issue:'Parse error', attempt:{text:'Invalid response'}};
  const third = {file:'third.jpg', structured:true, sightUpdatedAt:3, sight:{description:'Third saved observation.'}};
  update({open:{items:[]}});
  assert.equal(state.previewFileName, '');
  update({open:{items:[first]}});
  assert.equal(state.previewFileName, 'first.jpg');
  update({open:{items:[first,second]}});
  assert.equal(state.previewFileName, 'first.jpg');
  assert.equal(state.rawResponses[1].text, 'Invalid response');
  update({open:{items:[first,second,third]}});
  assert.equal(state.previewFileName, 'third.jpg');
  assert.equal(state.currentRawResponse.description, 'Third saved observation.');
});

test('A late report from a closed or different Set cannot update the new Set', async () => {
  const state = {open:true, scopeRequestToken:1};
  const appState = {folder:'set-a'};
  let finish;
  let applied=0;
  const context = vm.createContext({
    setScanState:state, state:appState, clearSightReportTimer(){},
    requestCachedIntelligenceReport:()=>new Promise(resolve=>{finish=resolve;}),
    applySightReport(){applied++;},
    window:{setTimeout(){throw Error('Closed view must not schedule a poll');}}
  });
  const refresh=vm.runInContext(
    section('  function currentSightView(', '  function restoreCachedIntelligence(')+
    section('  function refreshSightView(', '  function applySightReport(')+'\nrefreshSightView',context);
  const pending=refresh('set-a',['a.jpg'],'vision',1);
  appState.folder='set-b';state.scopeRequestToken=2;
  finish({sightJobs:[]});
  assert.equal(await pending,null);
  assert.equal(applied,0);
});

test('Inspection UI waits for the first completion and displays matching media plus description', () => {
  const block = section('    var responses = Array.isArray(setScanState.rawResponses)',
    '  function updateSightPreviewMedia(image, video, folder, file) {').replace(/\n  }\s*$/, '');
  const nodes = {};
  function node() {
    return {
      textContent: '', disabled: false, value: '', children: [], innerHTML: '',
      classList: { toggle() {} },
      appendChild(child) { this.children.push(child); }
    };
  }
  const ids = [
    'set-scan-preview-name', 'set-scan-preview-review', 'set-scan-preview-image',
    'set-scan-preview-video', 'set-scan-preview-text'
  ];
  ids.forEach(id => { nodes[id] = node(); });
  const files = [];
  const setScanState = {
    running: true,
    folder: '/sample',
    previewFileName: '',
    rawResponses: [],
    rawResponseIndex: -1,
    inspectionMissingFile: ''
  };
  const context = vm.createContext({
    setScanState, el: id => nodes[id],
    document: { createElement: () => node() },
    inspection: { open: true },
    details: node(), reportCount: node(), responseSelect: node(), output: node(),
    updateSightPreviewMedia(_image, _video, _folder, file) { files.push(file); }
  });
  const renderPreview = vm.runInContext('(function (itemSelect, items) {\n' + block + '\n})', context);
  const itemSelect = { value: 'first.jpg' };
  const items = [{ file: 'first.jpg', sight: { description: 'Cached first observation' } }];

  renderPreview(itemSelect, items);
  assert.equal(nodes['set-scan-preview-name'].textContent, 'Waiting for completed Sight');
  assert.equal(nodes['set-scan-preview-review'].disabled, true);
  assert.match(nodes['set-scan-preview-text'].textContent, /first completed Sight/);
  assert.equal(files.at(-1), '', 'Do not preview pending media');

  setScanState.previewFileName = 'first.jpg';
  setScanState.rawResponses.push({
    media: 'first.jpg', file: 'first.jpg · Sight', description: 'First finished caption.', text: 'raw first'
  });
  setScanState.rawResponseIndex = 0;
  renderPreview(itemSelect, items);
  assert.equal(files.at(-1), 'first.jpg');
  assert.equal(nodes['set-scan-preview-text'].textContent, 'First finished caption.');
  assert.equal(nodes['set-scan-preview-review'].disabled, false);

  // A newer raw attempt can be logged without hijacking the completed preview.
  setScanState.rawResponses.push({ media: 'second.jpg', file: 'second.jpg · invalid', text: 'bad result' });
  setScanState.rawResponseIndex = 1;
  renderPreview(itemSelect, items);
  assert.equal(files.at(-1), 'first.jpg');
  assert.equal(nodes['set-scan-preview-text'].textContent, 'First finished caption.');

  setScanState.running = false;
  setScanState.previewFileName = '';
  renderPreview(itemSelect, items);
  assert.equal(files.at(-1), 'first.jpg', 'Non-running manual selection still works');
  assert.equal(nodes['set-scan-preview-text'].textContent, 'First finished caption.');

  // Collapsed inspection does not fetch/refresh preview media in the background.
  const count = files.length;
  context.inspection.open = false;
  renderPreview(itemSelect, items);
  assert.equal(files.length, count, 'Collapsed Sight inspection does not load hidden media');
});

test('Queue admission and cancellation use captured folder and scope, while closing only stops polling', () => {
  const submit=section('  function runSetIntelligence(', '  function stopSetIntelligence(');
  const close=section('  function closeSetIntelligence(', '  function continueToVocabulary(');
  assert.match(submit, /operation: 'queue_sight', folder: folder, visionModel: model/);
  assert.doesNotMatch(submit, /scanNext|waitForCaptionAssistJob/);
  assert.match(close, /clearSightReportTimer\(\)/);
  assert.doesNotMatch(close, /cancelCaptionAssistJob|stop_queued_sight|stop_sight/);
});
