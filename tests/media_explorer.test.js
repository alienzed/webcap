const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Minimal DOM fixture: exercise the actual classic script and its async requests.
function fixture(hash = '#/media') {
  const nodes = {}, pending = [], errors = [], closed = [], menus = [], clipCalls = [], cropCalls = [];
  let document, initialViews = true;
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attrs = {};
      this.listeners = {}; this.value = ''; this.textContent = ''; this.open = false; this.paused = false;
      this.scrollTop = 0; this.clientHeight = 800; this.scrollHeight = 1200;
      const classes = new Set();
      this.classList = { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x),
        toggle: (x, force = !classes.has(x)) => { force ? classes.add(x) : classes.delete(x); return force; } };
      Object.defineProperty(this, 'className', {set: value => { classes.clear(); value.split(' ').filter(Boolean).forEach(x => classes.add(x)); }});
      this.style = {setProperty() {}, getPropertyValue() {return '';}};
      Object.defineProperty(this, 'options', {get: () => this.children});
      Object.defineProperty(this, 'selectedIndex', {get: () => this.children.findIndex(option => option.value === this.value)});
      Object.defineProperty(this, 'parentElement', {get: () => this.parent});
    }
    setAttribute(k, v) { this.attrs[k] = v; }
    getAttribute(k) { return this.attrs[k]; }
    addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
    emit(k, event = {}) { for (const fn of this.listeners[k] || []) fn.call(this, {target:this, ...event}); }
    click(event = {}) { this.emit('click', event); if (this.onclick) this.onclick(event); }
    appendChild(node) { return this.insertBefore(node, null); }
    prepend(node) { return this.insertBefore(node, this.children[0] || null); }
    insertBefore(node, before) { node.remove(); node.parent = this; this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node); return node; }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    replaceChildren(...nodes) { for (const node of [...this.children]) node.remove(); nodes.forEach(node => this.appendChild(node)); }
    matches(selector) { return selector.split(',').some(s => {
      s = s.trim();
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      if (s.startsWith('#')) return this.id === s.slice(1);
      if (s.startsWith('option[value="') && s.endsWith('"]'))
        return this.tagName === 'OPTION' && this.value === s.slice('option[value="'.length, -2);
      return s.toUpperCase() === this.tagName;
    }); }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) || null; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    querySelectorAll(selector) { return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]); }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
    pause() { this.paused = true; }
    focus() { document.activeElement = this; }
    select() { this.selectedText = true; }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
    getBoundingClientRect() { return {left: 0, right: 1600, width: 1600}; }
  }
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  for (const [,id] of html.matchAll(/id="(media-explorer-[^"]+|app-frame)"/g)) {
    nodes[id] = new Element(); nodes[id].id = id;
  }
  for (const [,id,content] of html.matchAll(/<select[^>]*id="(media-explorer-[^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    for (const [,value,label] of content.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)) {
      const option = new Element('option'); option.value = value; option.textContent = label; nodes[id].appendChild(option);
    }
  }
  const buttons = [...html.matchAll(/class="media-explorer-source(?: active)?" data-media-(role|source)="([^"]*)"[^>]*>([^<]*)<\/button>/g)].map(([,kind,value,title]) => {
    const button = new Element('button'); button.dataset[kind === 'role' ? 'mediaRole' : 'mediaSource'] = value;
    button.setAttribute('data-media-' + kind, value);
    button.textContent = title;
    button.className = 'media-explorer-source'; return button;
  });
  const modeButtons = ['list', 'single', 'grid'].map(mode => {
    const button = new Element('button'); button.dataset.explorerMode = mode; return button;
  });
  const workspace = nodes['media-explorer-workspace'];
  const main = new Element('main'); main.className = 'media-explorer-main';
  const preview = new Element('section'); preview.className = 'media-explorer-preview';
  const sizeLabel = new Element('label'); sizeLabel.className = 'media-explorer-size-label';
  const fitControls = new Element('div'); fitControls.className = 'media-explorer-fit-controls';
  nodes['media-explorer-sort'].value = 'newest';
  nodes['media-explorer-inspector'].classList.add('hidden');
  workspace.appendChild(main);
  workspace.appendChild(sizeLabel); workspace.appendChild(fitControls);
  main.appendChild(nodes['media-explorer-gallery-area']);
  main.appendChild(preview);
  nodes['media-explorer-gallery-area'].appendChild(nodes['media-explorer-folder-rows']);
  nodes['media-explorer-gallery-area'].appendChild(nodes['media-explorer-side-list']);
  nodes['media-explorer-gallery-area'].appendChild(nodes['media-explorer-grid']);
  preview.appendChild(nodes['media-explorer-preview-stage']);
  workspace.appendChild(nodes['media-explorer-inspector']);
  nodes['media-explorer-inspector'].appendChild(nodes['media-explorer-inspector-body']);
  workspace.appendChild(nodes['media-explorer-loupe']); workspace.appendChild(nodes['media-explorer-compare-dialog']);
  nodes['media-explorer-compare-dialog'].appendChild(new Element('strong'));
  nodes['media-explorer-compare-dialog'].appendChild(nodes['media-explorer-compare-content']);
  document = { getElementById: id => nodes[id], createElement: tag => new Element(tag), listeners: {},
    body: new Element('body'),
    querySelector: selector => selector === '.media-explorer-main' ? main : workspace.querySelector(selector),
    addEventListener(k, fn) { this.listeners[k] = fn; },
    querySelectorAll: selector => selector.includes('[data-explorer-mode]') ? modeButtons :
      selector.includes('[data-media-role]') ? buttons.filter(b => 'mediaRole' in b.dataset) :
      selector.includes('[data-media-source]') ? buttons.filter(b => 'mediaSource' in b.dataset) : buttons };
  const stored = new Map();
  const window = { location: {hash}, prompt: () => 'child', confirm: () => true,
    localStorage:{getItem:key=>stored.get(key)||null,setItem:(key,value)=>stored.set(key,value)},
    reportConsoleError: (source, error) => errors.push(error), syncApplicationShellContext() {}, syncShellLocationRoute() {} };
  for (const owner of ['Generate', 'TestBench', 'Storyboard', 'Storage']) window['close' + owner + 'Activity'] = () => closed.push(owner);
  vm.runInNewContext(fs.readFileSync('tool/js/media_explorer.js', 'utf8'), {
    document, window, console, URLSearchParams, AbortController, Set, Map, setTimeout, clearTimeout,
    getComputedStyle: () => ({gridTemplateColumns:'240px 240px'}),
    showContextMenu: (x, y, actions) => menus.push(actions),
    openVideoClipModal: (...args) => clipCalls.push(args),
    openExternalImageCropModal: (...args) => cropCalls.push(args),
    fetch: (url, options) => {
      // Collections load once on Explorer entry; keep owner-media request ordering
      // explicit for existing navigation/refresh tests.
      if (url === '/fs/media_explorer/views' && initialViews) {
        initialViews = false;
        return Promise.resolve({ok:true, json:async () => ({ok:true, views:[]})});
      }
      return new Promise((resolve, reject) => pending.push({url, options, resolve, reject}));
    }
  });
  const settle = async (request, items, ok = true, extra = {}) => {
    request.resolve({ok, status:ok ? 200 : 500, json:async () => ({ok, items, total:items.length, complete:true, error:ok ? undefined : 'owner discovery failed', ...extra})});
    await new Promise(resolve => setImmediate(resolve));
  };
  const key = (target, key, extra = {}) => document.listeners.keydown({
    target, key, preventDefault() {}, stopPropagation() {}, ...extra
  });
  return {nodes, buttons, modeButtons, pending, errors, closed, menus, clipCalls, cropCalls, window, document, settle, key};
}
const media = (id, kind = 'image') => ({id, fileName:id + '.png', mediaKind:kind, mediaUrl:'/media/' + id, role:'generated', source:'generate', rating:null});

test('unavailable previews keep their card and expose decoder details in the Console', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [media('missing'), media('broken', 'video')]);
  f.modeButtons.find(button => button.dataset.explorerMode === 'grid').click();
  const [imageCard, videoCard] = f.nodes['media-explorer-grid'].children;
  imageCard.querySelector('img').emit('error');
  const video = videoCard.querySelector('video');
  video.error = {message: 'Unsupported video codec', code: 4};
  video.emit('error'); video.emit('error');
  assert.equal(f.nodes['media-explorer-grid'].children.length, 2);
  assert.match(imageCard.querySelector('.media-explorer-card-error').textContent, /Preview unavailable/);
  assert.equal(videoCard.querySelectorAll('.media-explorer-card-error').length, 1);
  assert.match(f.errors[0], /missing.png.*\/media\/missing/);
  assert.match(f.errors[1], /Unsupported video codec.*code 4/);
});

test('Explorer replaces activities, retains keyed media on refresh/reorder and ignores stale requests', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  assert.deepEqual(f.closed, ['Generate', 'TestBench', 'Storyboard', 'Storage']);
  await f.settle(f.pending[0], [media('a'), media('b')]);
  const first = f.nodes['media-explorer-grid'].children[0];
  f.nodes['media-explorer-refresh'].click();
  assert.equal(f.nodes['media-explorer-grid'].children[0], first, 'keep gallery while loading');
  await f.settle(f.pending[1], [media('b'), media('a')]);
  assert.equal(f.nodes['media-explorer-grid'].children[1], first, 'reorder without replacing media');
  first.click();
  assert.equal(f.nodes['media-explorer-inspector-body'].dataset.id, 'a', 'binding follows current keyed index');
  f.nodes['media-explorer-refresh'].click();
  f.nodes['media-explorer-refresh'].click();
  assert.equal(f.pending[2].options.signal.aborted, true);
  await f.settle(f.pending[3], [media('new')]);
  await f.settle(f.pending[2], [media('stale')]);
  assert.equal(f.nodes['media-explorer-grid'].children[0].dataset.id, 'new');
});

test('failed refresh retains cards and aborted filter refresh resumes on reentry', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [media('a')]);
  const card = f.nodes['media-explorer-grid'].children[0];
  f.nodes['media-explorer-refresh'].click();
  await f.settle(f.pending[1], [], false);
  assert.equal(f.nodes['media-explorer-grid'].children[0], card);
  assert.deepEqual(f.errors, ['owner discovery failed']);
  f.buttons.find(b => b.dataset.mediaSource === 'test').click();
  assert.match(f.pending[2].url, /source=test/);
  f.window.closeMediaExplorerActivity();
  assert.equal(f.pending[2].options.signal.aborted, true);
  f.window.openMediaExplorerActivity();
  assert.equal(f.pending.length, 4);
  await f.settle(f.pending[3], [media('b')]);
  f.window.closeMediaExplorerActivity(); f.window.openMediaExplorerActivity();
  assert.equal(f.pending.length, 4, 'successful gallery survives activity switches');
});

test('selection, grid keys, loupe return and native video cleanup', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [media('a'), media('b'), media('c', 'video')]);
  const [a,b,c] = f.nodes['media-explorer-grid'].children;
  a.click({ctrlKey:true}); b.click({shiftKey:true});
  assert.match(f.nodes['media-explorer-selected-count'].textContent, /^2 selected/);
  assert.equal(f.nodes['media-explorer-compare'].disabled, false);
  f.nodes['media-explorer-compare'].click();
  assert.equal(f.nodes['media-explorer-compare-dialog'].open, true);
  assert.match(f.nodes['media-explorer-compare-dialog'].querySelector('strong').textContent, /2 selected/);
  f.nodes['media-explorer-compare-close'].click();
  f.key(f.nodes['app-frame'], 'a', {ctrlKey:true});
  assert.match(f.nodes['media-explorer-selected-count'].textContent, /^2 selected/, 'outside keyboard focus is untouched');
  f.key(a, 'a', {ctrlKey:true});
  assert.match(f.nodes['media-explorer-selected-count'].textContent, /^3 selected/);
  f.key(a, 'Escape');
  assert.equal(f.nodes['media-explorer-selection'].classList.contains('hidden'), true);
  f.key(a, 'ArrowRight'); assert.equal(b.classList.contains('active'), true);
  f.key(b, 'Enter'); assert.equal(f.nodes['media-explorer-loupe'].open, true);
  f.nodes['media-explorer-close-loupe'].click();
  c.click(); const video = f.nodes['media-explorer-preview-stage'].querySelector('video');
  f.window.closeMediaExplorerActivity(); assert.equal(video.paused, true);
});

test('Explorer filters restore from and serialize into the shell route', async () => {
  const f = fixture('#/media?source=generate&kind=image&q=bird&sort=name&full=1');
  f.window.openMediaExplorerActivity();
  const query = new URL(f.pending[0].url, 'http://localhost').searchParams;
  assert.equal(query.get('source'), 'generate'); assert.equal(query.get('kind'), 'image');
  assert.equal(query.get('search'), 'bird'); assert.equal(query.get('sort'), 'name');
  const route = new URLSearchParams(); f.window.appendMediaExplorerRouteParams(route);
  assert.equal(route.get('q'), 'bird'); assert.equal(route.get('full'), '1');
  await f.settle(f.pending[0], []);
});

test('Prep mutation shortcuts cannot act on hidden working media in Explorer', () => {
  const main = fs.readFileSync('tool/js/main.js', 'utf8');
  const begin = main.indexOf("  document.addEventListener('keydown'", main.indexOf('handleEditorInputAutosave'));
  const end = main.indexOf('  if (ui.advancedFilterToggleBtn', begin);
  const handlers = []; let activity = 'media', renames = 0;
  const context = {
    document: {addEventListener: (key, fn) => handlers.push(fn), activeElement:{}},
    deriveShellNavigationState: () => ({activity}), ui: {editorEl:{}},
    state: {folder:'set', currentItem:{fileName:'working.png'}},
    promptRenameMedia: () => renames++,
    undoLastOperation: () => { throw new Error('must not undo hidden work'); },
    moveSelectedMediaByOffset: () => { throw new Error('must not move hidden selection'); },
    pruneMedia: () => { throw new Error('must not remove hidden media'); }
  };
  vm.runInNewContext(main.slice(begin, end), context);
  assert.equal(handlers.length, 5);
  for (const key of ['F2', 'Delete', 'ArrowDown', 'd', 'r', 'z']) {
    for (const handler of handlers) handler({key, ctrlKey:key === 'z', preventDefault() {}});
  }
  assert.equal(renames, 0);
  activity = 'prep'; handlers[1]({key:'F2', preventDefault() {}});
  assert.equal(renames, 1, 'Prep retains its rename shortcut');
});

test('Generate capability refresh retains the current model draft and settings', () => {
  const source = fs.readFileSync('tool/js/generate.js', 'utf8');
  const controls = Object.fromEntries(['model','prompt','aspect','dimensions','megapixels','duration','sampling-mode','seed'].map(id => ['generate-' + id, {value:'draft-' + id}]));
  controls['generate-model'].value = 'model-a';
  controls['app-header-generate-model'] = {value:'',innerHTML:''};
  const context = {
    el: id => controls[id],
    generateState: {models:[{id:'model-a',label:'A'}], modelId:'model-a', formInitialized:true, editorMode:'working'},
    getGenerateModelPreference: () => 'model-a', setGenerateModelPreference() {}, escapeHtml: value => value,
    renderModelForm: () => Object.entries(controls).filter(([id]) => id !== 'generate-model' && id !== 'app-header-generate-model').forEach(([,node]) => node.value = 'default'),
    syncGenerateBaseLoras() {}
  };
  vm.runInNewContext(source.slice(source.indexOf('  function syncGenerateHeaderModel()'), source.indexOf('  function fieldVisible(')), context);
  context.populateModelSelector();
  assert.equal(controls['app-header-generate-model'].value, 'model-a', 'header reflects active Generations model');
  assert.equal(controls['generate-prompt'].value, 'draft-prompt');
  assert.equal(controls['generate-seed'].value, 'draft-seed');
  assert.equal(controls['generate-sampling-mode'].value, 'draft-sampling-mode');
  context.generateState.models = [{id:'model-b',label:'B'}];
  context.populateModelSelector();
  assert.equal(controls['generate-prompt'].value, 'default', 'an explicit model change applies that model defaults');
});

test('Set filter routing is separate from the active working Set and framing is explicit', async () => {
  const f = fixture('#/media?folder=working-set&mediaSet=reference-set&kind=image');
  f.window.openMediaExplorerActivity();
  assert.equal(new URL(f.pending[0].url,'http://localhost').searchParams.get('folder'),'reference-set');
  const route = new URLSearchParams({folder:'working-set'});
  f.window.appendMediaExplorerRouteParams(route);
  assert.equal(route.get('folder'),'working-set');
  assert.equal(route.get('mediaSet'),'reference-set');
  await f.settle(f.pending[0],[media('a')]);
  f.nodes['media-explorer-fill'].click();
  assert.equal(f.nodes['media-explorer-grid'].classList.contains('fill'),true);
  f.nodes['media-explorer-fit'].click();
  assert.equal(f.nodes['media-explorer-grid'].classList.contains('fill'),false);
});

test('direct checkboxes, Space, range keys and mixed comparison work without touching active work', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[media('a'),media('b','video'),media('c')]);
  const [a,b,c] = f.nodes['media-explorer-grid'].children;
  a.querySelector('.media-explorer-card-check').click({stopPropagation() {}});
  assert.equal(a.querySelector('.media-explorer-card-check').checked,true);
  f.key(b,' ');
  assert.equal(f.nodes['media-explorer-compare'].disabled,false,'mixed images and videos use independent playback');
  f.key(b,'ArrowRight',{shiftKey:true});
  assert.match(f.nodes['media-explorer-selected-count'].textContent,/^3 selected/);
  f.nodes['media-explorer-compare'].click();
  assert.equal(f.nodes['media-explorer-compare-content'].classList.contains('survey'),true);
  assert.match(f.nodes['media-explorer-compare-dialog'].querySelector('strong').textContent,/Survey · 3 selected/);
});

test('historical Generate source navigation chooses the newest request and rejects late responses', async () => {
  const source = fs.readFileSync('tool/js/generate.js','utf8');
  const requests=[]; let shown='';
  const node={classList:{add() {},remove() {}}};
  const context={
    window:{closeMediaExplorerActivity() {},syncApplicationShellContext() {},syncShellLocationRoute() {}},
    generateState:{open:false,navigationVersion:0,director:{},viewMode:'create'},
    el:()=>node,getDirectorModelPreference:()=>'',trackGenerateJob() {},setGenerateViewMode() {},setTakesCollapsed() {},syncCancelQueuedButton() {},
    refreshCapabilities:()=>Promise.resolve(),refreshDirector:()=>Promise.resolve(),refreshTrackedGenerateJobs:()=>Promise.resolve(),refreshResults:()=>Promise.resolve(),
    requestJson:url=>new Promise(resolve=>requests.push({url,resolve})),
    selectGenerationResult:result=>shown=result.storageId,
    reportError:error=>assert.fail(String(error))
  };
  vm.runInNewContext(source.slice(source.indexOf('  function openGenerateActivity('),source.indexOf('  function bindUi()')),context);
  const first=context.openGenerateActivity({storageId:'day/a'});
  await new Promise(resolve=>setImmediate(resolve));
  const second=context.openGenerateActivity({storageId:'day/b'});
  await new Promise(resolve=>setImmediate(resolve));
  requests[1].resolve({result:{storageId:'day/b'}}); await second;
  requests[0].resolve({result:{storageId:'day/a'}}); await first;
  assert.equal(shown,'day/b');
  const third=context.openGenerateActivity({storageId:'day/c'});
  await new Promise(resolve=>setImmediate(resolve));
  context.closeGenerateActivity();
  requests[2].resolve({result:{storageId:'day/c'}}); await third;
  assert.equal(shown,'day/b','leaving the activity cancels late preview navigation');
});

test('source-to-Explorer navigation opens the exact artifact without a filename search', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity(); await f.settle(f.pending[0],[media('unrelated')]);
  const id='generate:generations/day/old/result.jpg';
  f.window.openMediaExplorerActivity({source:'generate',id});
  const query=new URL(f.pending[1].url,'http://localhost').searchParams;
  assert.equal(query.get('artifact'),id); assert.equal(query.get('full'),'1');
  await f.settle(f.pending[1],[{...media(id),source:'generate',role:'reference',storageId:'day/old'}]);
  assert.equal(f.nodes['media-explorer-inspector-body'].dataset.id,id);
  assert.equal(f.nodes['media-explorer-inspector'].classList.contains('hidden'),false);
  f.nodes['media-explorer-filter-chips'].children[0].click();
  assert.equal(new URL(f.pending[2].url,'http://localhost').searchParams.get('artifact'),'');
});


test('Explorer deletion targets only owner-backed generated artifacts', () => {
  const source = fs.readFileSync('tool/js/media_explorer.js', 'utf8');
  assert.match(source, /item\.source === 'generate' && item\.role === 'generated'/);
  assert.match(source, /operation: 'test_delete_session'/);
  assert.match(source, /operation: 'delete'/);
  assert.match(source, /window\.confirm\(/);
  assert.doesNotMatch(source, /source === 'set'.*Delete/);
});


test('Generate trash operates on the owning result, not a saved reference', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [
    {...media('generated'), storageId:'2026-11-15/job-a'},
    {...media('reference'), role:'reference', storageId:'2026-11-15/job-a'}
  ]);
  const generated = f.nodes['media-explorer-grid'].children[0];
  const reference = f.nodes['media-explorer-grid'].children[1];
  generated.querySelector('.media-explorer-item-menu').click({preventDefault(){},stopPropagation(){}});
  const trash = f.menus.at(-1).find(action => action.label === 'Move to Trash');
  assert.ok(trash);
  reference.querySelector('.media-explorer-item-menu').click({preventDefault(){},stopPropagation(){}});
  assert.equal(f.menus.at(-1).some(action => action.label === 'Move to Trash'),false);
  trash.run();
  await new Promise(resolve => setImmediate(resolve));
  const req = f.pending.at(-1);
  assert.equal(req.url, '/fs/generate/result/trash');
  assert.deepEqual(JSON.parse(req.options.body), {storageId:'2026-11-15/job-a'});
  await f.settle(req, [], true, {storageId:'2026-11-15/job-a'});
  assert.equal(f.errors.length, 0);
  assert.ok(f.pending.some(request => request.url.startsWith('/fs/media_explorer?') && request !== f.pending[0]),
    'refresh owner-backed results after moving the generation');
});


test('Storyboard provenance preserves exact take identity for owner handoff', () => {
  const backend = fs.readFileSync('tool/server/media_explorer.py', 'utf8');
  const explorer = fs.readFileSync('tool/js/media_explorer.js', 'utf8');
  const storyboard = fs.readFileSync('tool/js/storyboard.js', 'utf8');
  assert.match(backend, /use\["takeId"\] = label/);
  assert.match(explorer, /takeId:\\s*use\\.takeId \\|\\| ''/);
  assert.match(storyboard, /Storyboard Take no longer exists in scene/);
  assert.match(storyboard, /\.storyboard-take\[data-take-id\]/);
});


test('External browsing is folder-first, keeps media list in Grid and never auto-writes metadata', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(b => b.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/other-drive';
  f.nodes['media-explorer-open-path'].click();
  const request = f.pending.at(-1);
  const params = new URL(request.url, 'http://localhost').searchParams;
  assert.equal(params.get('directory'), '');
  assert.equal(params.get('recursive'), '0');
  const files = [
    {...media('a'), id:'external:a', fileName:'a.jpg', source:'external', relativePath:'a.jpg'},
    {...media('b'), id:'external:b', fileName:'b.jpg', source:'external', relativePath:'b.jpg'}
  ];
  await f.settle(request, files, true, {folders:['child']});
  assert.equal(f.nodes['media-explorer-folder-rows'].children.length, 1);
  assert.equal(f.nodes['media-explorer-grid'].children.length, 2);
  assert.equal(f.pending.filter(entry => entry.url.includes('/external/metadata')).length, 0,
    'Browsing must not start a writing metadata operation');
  f.modeButtons.find(b => b.dataset.explorerMode === 'grid').click();
  assert.equal(f.nodes['media-explorer-side-list'].children.length, 2,
    'Grid mode retains the selectable left media list');
  assert.equal(f.nodes['media-explorer-grid'].parent, f.nodes['media-explorer-preview-stage'],
    'Grid belongs in the large central pane');
  const row = f.nodes['media-explorer-side-list'].children[1];
  row.querySelector('button').click();
  assert.equal(f.nodes['media-explorer-inspector-body'].dataset.id, 'external:b');
  f.nodes['media-explorer-folder-rows'].children[0].querySelector('button').click();
  const folderRequest = f.pending.at(-1);
  assert.equal(new URL(folderRequest.url,'http://localhost').searchParams.get('directory'), 'child');
  await f.settle(folderRequest, [], true, {folders:[]});
  assert.equal(f.nodes['media-explorer-side-list'].children.length, 0);
});

test('External item actions expose Rename, Move and Edit consistently in Grid and List', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/external';
  f.nodes['media-explorer-open-path'].click();
  const image = {...media('image'),id:'external:image',source:'external',
    role:'source',fileName:'image.jpg',relativePath:'image.jpg',mediaUrl:'/external/image.jpg'};
  await f.settle(f.pending.at(-1), [image]);

  for (const mode of ['grid','list']) {
    f.modeButtons.find(button => button.dataset.explorerMode === mode).click();
    const item = f.nodes['media-explorer-grid'].children[0];
    item.querySelector('.media-explorer-item-menu').click({
      preventDefault() {}, stopPropagation() {}
    });
    const actions = f.menus.at(-1);
    assert.ok(actions.some(action => action.label === 'Rename…'), mode);
    assert.ok(actions.some(action => action.label === 'Move to folder…'), mode);
    const editing=actions.find(action => action.label === 'Edit media');
    assert.ok(editing && editing.children.some(action => action.label === 'Crop image…'), mode);
    assert.ok(editing.children.some(action => action.label === 'Rotate left 90°'), mode);
    editing.children.find(action => action.label === 'Crop image…').run();
    assert.equal(f.cropCalls.at(-1)[1].file, 'image.jpg');
  }

  const rename = f.menus.at(-1).find(action => action.label === 'Rename…');
  rename.run();
  const dialog=f.document.body.children.at(-1);
  const form=dialog.children[0];
  const input=form.querySelector('input');
  input.value='renamed.jpg';
  form.emit('submit',{preventDefault(){}});
  const req=f.pending.at(-1);
  assert.equal(req.url, '/fs/media_explorer/external/rename');
  assert.deepEqual(JSON.parse(req.options.body), {
    path:'/tmp/external',file:'image.jpg',newName:'renamed.jpg'
  });
  req.resolve({ok:true,json:async()=>({ok:true,newPath:'renamed.jpg'})});
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.pending.at(-1).url, /\/fs\/media_explorer\/external\?/);

  const rotate = f.menus.at(-1).find(action => action.label === 'Edit media')
    .children.find(action => action.label === 'Rotate left 90°');
  rotate.run();
  assert.equal(f.pending.at(-1).url, '/fs/media_explorer/external/image-edit');
  assert.equal(JSON.parse(f.pending.at(-1).options.body).operation, 'rotate_left_90');
});

test('External subfolder checkbox broadens scope only when selected', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(b => b.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/other-drive';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1), [], true, {folders:['child']});
  f.nodes['media-explorer-recursive'].checked = true;
  f.nodes['media-explorer-recursive'].emit('change');
  assert.equal(new URL(f.pending.at(-1).url,'http://localhost').searchParams.get('recursive'), '1');
});


test('Explorer workspace toolbar spans the list and preview without relocating owned controls', () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  const css = fs.readFileSync('tool/css/media_explorer.css', 'utf8');
  const main = html.slice(html.indexOf('<main class="media-explorer-main"'), html.indexOf('</main>', html.indexOf('<main class="media-explorer-main"')));
  const toolbarStart = main.indexOf('<div class="media-explorer-toolbar">');
  const toolbarEnd = main.indexOf('<aside class="media-explorer-browser"');
  const listStart = main.indexOf('<div id="media-explorer-gallery-area"');
  const separatorStart = main.indexOf('<div id="media-explorer-resizer"');
  const previewStart = main.indexOf('<section class="media-explorer-preview"');
  assert.ok(toolbarStart > 0 && toolbarStart < toolbarEnd, 'toolbar is the first layout row');
  assert.ok(toolbarEnd < listStart && listStart < separatorStart && separatorStart < previewStart, 'file list and preview remain separate resizable panes');
  for (const id of ['media-explorer-heading', 'media-explorer-search', 'media-explorer-sort', 'media-explorer-kind',
    'media-explorer-model', 'media-explorer-folder', 'media-explorer-date', 'media-explorer-rating',
    'media-explorer-filter-chips', 'media-explorer-count', 'media-explorer-selection']) {
    assert.ok(main.indexOf('id="' + id + '"') > toolbarStart && main.indexOf('id="' + id + '"') < toolbarEnd,
      id + ' stays in the shared toolbar');
  }
  assert.match(css, /\.media-explorer-workspace \.media-explorer-toolbar\s*\{\s*grid-column:\s*1\s*\/\s*-1;/);
  assert.match(css, /\.media-explorer-workspace \.media-explorer-browser\s*\{\s*grid-column:\s*1;\s*grid-row:\s*2;/);
  assert.match(css, /\.media-explorer-workspace \.media-explorer-resizer\s*\{\s*grid-column:\s*2;\s*grid-row:\s*2;/);
  assert.match(css, /\.media-explorer-workspace \.media-explorer-preview\s*\{\s*grid-column:\s*3;\s*grid-row:\s*2;/);
});


test('Explorer IA keeps full-size viewer an action and recent discovery in the header', () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  const mainStart = html.indexOf('<main class="media-explorer-main"');
  const mainEnd = html.indexOf('</main>', mainStart);
  const main = html.slice(mainStart, mainEnd);
  const toolbarEnd = main.indexOf('<aside class="media-explorer-browser"');
  assert.ok(main.indexOf('id="media-explorer-scope"') > 0 && main.indexOf('id="media-explorer-scope"') < toolbarEnd,
    'partial history is explained by the result count, not as a row inside the media list');
  assert.match(main, /role="group" aria-label="Media list or grid view"/);
  assert.match(main, /class="media-explorer-viewer-action" data-explorer-mode="single"/);
  const modeGroup = main.slice(main.indexOf('aria-label="Media list or grid view"'), main.indexOf('</div>', main.indexOf('aria-label="Media list or grid view"')));
  assert.ok(!modeGroup.includes('data-explorer-mode="single"'), 'full-size viewer must not masquerade as a persisted view mode');
  const css = fs.readFileSync('tool/css/media_explorer.css', 'utf8');
  assert.match(css, /\.media-explorer-workspace \.media-explorer-toolbar\s*\{\s*max-height:/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /\.media-explorer-workspace \.media-explorer-resizer\s*\{\s*display: none;/);
});

test('Explorer keeps advanced facets collapsed until requested and shows active filter count', async () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  const toolbar = html.slice(html.indexOf('<div class="media-explorer-toolbar">'), html.indexOf('<aside class="media-explorer-browser"'));
  const panel = toolbar.slice(toolbar.indexOf('id="media-explorer-filter-panel"'), toolbar.indexOf('id="media-explorer-filter-chips"'));
  assert.match(toolbar, /<details id="media-explorer-filter-panel"/);
  assert.match(panel, /id="media-explorer-filter-count"/);
  for (const id of ['media-explorer-kind', 'media-explorer-model', 'media-explorer-folder',
    'media-explorer-date', 'media-explorer-rating', 'media-explorer-min-side']) {
    assert.ok(panel.includes('id="' + id + '"'), id + ' remains available inside the filter disclosure');
  }
  assert.match(panel, /id="media-explorer-external-filters" class="media-explorer-technical-filters hidden"/);
  const source = fs.readFileSync('tool/js/media_explorer.js', 'utf8');
  assert.match(source, /var filterCount = chips\.children\.length;/);
  assert.match(source, /countNode\.textContent = filterCount \? String\(filterCount\) : '';/);
});

test('Explorer file lists expose media type without loading thumbnails in List mode', () => {
  const source = fs.readFileSync('tool/js/media_explorer.js', 'utf8');
  assert.match(source, /row\.dataset\.mediaKind = item\.mediaKind/);
  assert.match(source, /card\.dataset\.mediaKind = item\.mediaKind/);
  assert.match(source, /if \(next === 'list' && media\) media\.remove\(\)/);
});

test('full-size viewer action is disabled without a file and enabled after discovery', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  assert.equal(f.nodes['media-explorer-view-full-size'].disabled, true);
  f.nodes['media-explorer-refresh'].click();
  await f.settle(f.pending[1], [media('ready')]);
  assert.equal(f.nodes['media-explorer-view-full-size'].disabled, false);
});

test('partial generated discovery notice does not leak into external-folder navigation', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [media('recent')], true, {complete:false, total:150});
  assert.equal(f.nodes['media-explorer-scope'].classList.contains('hidden'), false);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  assert.equal(f.nodes['media-explorer-scope'].classList.contains('hidden'), true);
  assert.equal(f.nodes['media-explorer-view-full-size'].disabled, true);
});


test('external folder navigation stays with the file pane and recent count is not duplicated', async () => {
  const html = fs.readFileSync('tool/tool.html', 'utf8');
  const source = fs.readFileSync('tool/js/media_explorer.js', 'utf8');
  const css = fs.readFileSync('tool/css/media_explorer.css', 'utf8');
  const main = html.slice(html.indexOf('<main class="media-explorer-main"'), html.indexOf('</main>', html.indexOf('<main class="media-explorer-main"')));
  const toolbarEnd = main.indexOf('<aside class="media-explorer-browser"');
  const navIndex = main.indexOf('id="media-explorer-external-navigation"');
  const listIndex = main.indexOf('id="media-explorer-gallery-area"');
  assert.ok(navIndex > toolbarEnd && navIndex < listIndex, 'folder navigation is immediately above the file list, outside search toolbar');
  assert.match(css, /\.media-explorer-browser > \.media-explorer-external-navigation/);
  assert.match(css, /--explorer-list-width: 292px;/);
  assert.match(source, /setProperty\('--explorer-list-width', '292px'\)/);
  assert.match(source, /el\('media-explorer-directory-label'\)\.title = '\/' \+ externalDirectory;/);
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], [media('recent')], true, {total:150, complete:false});
  assert.doesNotMatch(f.nodes['media-explorer-count'].textContent, /recent/i, 'scope label carries recent status instead of repeating it in count');
  assert.equal(f.nodes['media-explorer-scope'].classList.contains('hidden'), false);
});


test('External media context menu exposes safe file actions without the inspector', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/photos';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1), [
    {...media('image'), source:'external', relativePath:'image.png', role:'source'}
  ], true, {folders:['child']});
  const card = f.nodes['media-explorer-grid'].children[0];
  assert.equal(card.querySelector('.media-explorer-item-menu').tagName, 'BUTTON');
  card.querySelector('.media-explorer-item-menu').click({preventDefault(){}, stopPropagation(){}});
  const actions = f.menus.at(-1);
  const labels = actions.filter(action => action.label).map(action => action.label);
  assert.ok(labels.includes('View full size'));
  assert.ok(labels.includes('Show details'));
  assert.ok(labels.includes('Show in file browser'));
  assert.ok(labels.includes('Copy to Set…'));
  assert.ok(labels.includes('Edit tags…'));
  assert.ok(labels.includes('Rename…'));
  assert.ok(labels.includes('Move to folder…'));
  assert.ok(labels.includes('Edit media'));
  assert.ok(labels.includes('Rate'));
  assert.ok(labels.includes('Move to Trash'));
  assert.equal(f.nodes['media-explorer-inspector'].classList.contains('hidden'), true);
  actions.find(action => action.label === 'Show in file browser').run();
  const reveal = f.pending.at(-1);
  assert.equal(reveal.url, '/fs/media_explorer/external/reveal');
  assert.equal(JSON.parse(reveal.options.body).file, 'image.png');
  await f.settle(reveal, []);
  actions.find(action => action.label === 'Move to folder…').run();
  const picker = f.pending.at(-1);
  assert.match(picker.url, /external\\?/);
  await f.settle(picker, [], true, {folders:['child']});
  const dialog=f.document.body.children.at(-1);
  assert.equal(dialog.open, true);
  const form=dialog.children[0];
  const input=form.querySelector('input');
  input.value='child';
  form.emit('submit',{preventDefault(){}});
  const move=f.pending.at(-1);
  assert.equal(move.url,'/fs/media_explorer/external/move');
  assert.equal(JSON.parse(move.options.body).destination,'child');
  await f.settle(move, [], true, {moved:['image.png']});
  assert.ok(f.pending.at(-1).url.includes('/external?'), 'mutation requests authoritative refresh');
});


test('External Clip to Set opens the shared clip editor without using the basic export dialog', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/videos';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1), [
    {...media('clip', 'video'), fileName:'source.mp4', source:'external',
      relativePath:'nested/source.mp4', role:'source',
      mediaUrl:'/fs/media_explorer/external/media?path=videos&file=nested%2Fsource.mp4'}
  ]);
  const card = f.nodes['media-explorer-grid'].children[0];
  card.querySelector('.media-explorer-item-menu').click({preventDefault(){}, stopPropagation(){}});
  const before = f.pending.length;
  f.menus.at(-1).find(action => action.label === 'Edit media')
    .children.find(action => action.label === 'Clip video to Set…').run();
  assert.equal(f.clipCalls.length, 1);
  assert.equal(f.clipCalls[0][0].fileName, 'source.mp4');
  assert.equal(f.clipCalls[0][1], null);
  assert.equal(f.clipCalls[0][2].path, '/tmp/videos');
  assert.equal(f.clipCalls[0][2].file, 'nested/source.mp4');
  assert.match(f.clipCalls[0][2].mediaUrl, /external\/media/);
  assert.equal(f.nodes['media-explorer-export-dialog'].open, false);
  assert.equal(f.pending.length, before, 'editor handoff makes no export request');
});

test('External Move to Trash only targets the selected clicked item', async () => {
  const f = fixture(); f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/photos';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1), [
    {...media('a'), source:'external', relativePath:'a.png', role:'source'},
    {...media('b'), source:'external', relativePath:'b.png', role:'source'}
  ]);
  const card = f.nodes['media-explorer-grid'].children[1];
  card.querySelector('.media-explorer-item-menu').click({preventDefault(){}, stopPropagation(){}});
  const beforeListings = f.pending.filter(request => request.url.startsWith('/fs/media_explorer/external?')).length;
  f.menus.at(-1).find(action => action.label === 'Move to Trash').run();
  const req = f.pending.at(-1);
  assert.equal(req.url, '/fs/media_explorer/external/trash');
  assert.deepEqual(JSON.parse(req.options.body).files, ['b.png']);
  await f.settle(req, [], true, {trashed:['b.png'], revision:3});
  assert.equal(f.errors.length, 0);
  assert.equal(f.nodes['media-explorer-grid'].children.length, 1, 'remove only trashed card');
  assert.equal(f.nodes['media-explorer-grid'].children[0].dataset.id, 'a');
  assert.equal(f.pending.filter(request => request.url.startsWith('/fs/media_explorer/external?')).length,
    beforeListings, 'trash does not trigger a new gallery request');
});


test('shared technical filters reach generated media and recent folders require successful browsing', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.nodes['media-explorer-min-mp'].value = '1.5';
  f.nodes['media-explorer-min-mp'].emit('change');
  const generated = new URL(f.pending.at(-1).url, 'http://localhost');
  assert.equal(generated.searchParams.get('min_mp'), '1.5');
  assert.equal(generated.searchParams.get('direction'), 'desc');
  await f.settle(f.pending.at(-1), []);

  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/tmp/photos';
  f.nodes['media-explorer-open-path'].click();
  const browse = f.pending.at(-1);
  assert.match(browse.url, /\/fs\/media_explorer\/external\?/);
  assert.equal(f.pending.filter(entry =>
    entry.url === '/fs/media_explorer/external/folders' && entry.options?.method === 'POST').length, 0);
  await f.settle(browse, []);
  const saves = f.pending.filter(entry =>
    entry.url === '/fs/media_explorer/external/folders' && entry.options?.method === 'POST');
  assert.equal(saves.length, 1);
  assert.equal(JSON.parse(saves[0].options.body).path, '/tmp/photos');
});

test('shared technical filters remain part of Media Explorer deep links', async () => {
  const f = fixture('#/media?source=generate&min-mp=0.8&sort=megapixels');
  f.window.openMediaExplorerActivity();
  assert.equal(f.nodes['media-explorer-min-mp'].value, '0.8');
  const params = new URLSearchParams();
  f.window.appendMediaExplorerRouteParams(params);
  assert.equal(params.get('min-mp'), '0.8');
  assert.equal(params.get('sort'), 'megapixels');
});


test('saved external folders populate the chooser without launching discovery', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  const history = f.pending.find(request => request.url === '/fs/media_explorer/external/folders');
  assert.ok(history);
  await f.settle(history, [], true, {folders:['/tmp/recent', '/tmp/older']});
  assert.equal(f.nodes['media-explorer-external-path'].value, '/tmp/recent');
  assert.equal(f.nodes['media-explorer-saved-folders'].value, '/tmp/recent');
  assert.equal(f.pending.filter(request => request.url.startsWith('/fs/media_explorer/external?')).length, 0);
  assert.equal(f.nodes['media-explorer-status'].textContent.includes('Choose a recent folder'), true);
  assert.equal(f.nodes['media-explorer-empty-title'].textContent, 'Choose an external folder');
  assert.equal(f.nodes['media-explorer-heading'].textContent, 'External folders');
  const params = new URLSearchParams();
  f.window.appendMediaExplorerRouteParams(params);
  assert.equal(params.get('source'), 'external');
  f.nodes['media-explorer-saved-folders'].value = '/tmp/older';
  f.nodes['media-explorer-saved-folders'].emit('change');
  const browse = f.pending.filter(request => request.url.startsWith('/fs/media_explorer/external?')).at(-1);
  assert.equal(new URL(browse.url, 'http://localhost').searchParams.get('path'), '/tmp/older');
  await f.settle(browse, [], true, {folders:[]});
  const save = f.pending.filter(request => request.url === '/fs/media_explorer/external/folders' && request.options?.method === 'POST');
  assert.equal(save.length, 1);
  await f.settle(save[0], [], true, {folders:['/tmp/older', '/tmp/recent']});
  assert.equal(f.nodes['media-explorer-saved-folders'].value, '/tmp/older');
  f.nodes['media-explorer-forget-folder'].click();
  const forget = f.pending.find(request => request.url === '/fs/media_explorer/external/folders' && request.options?.method === 'DELETE');
  assert.ok(forget);
  assert.equal(JSON.parse(forget.options.body).path, '/tmp/older');
  await f.settle(forget, [], true, {folders:['/tmp/recent']});
  assert.equal(f.nodes['media-explorer-saved-folders'].value, '');
});

test('reverse sort restores from Explorer route and Clear filters resets it', async () => {
  const f = fixture('#/media?source=generate&sort=megapixels&direction=asc');
  f.window.openMediaExplorerActivity();
  const qs = new URL(f.pending[0].url, 'http://localhost').searchParams;
  assert.equal(qs.get('sort'), 'megapixels');
  assert.equal(qs.get('direction'), 'asc');
  const route = new URLSearchParams();
  f.window.appendMediaExplorerRouteParams(route);
  assert.equal(route.get('direction'), 'asc');
  await f.settle(f.pending[0], []);
  f.nodes['media-explorer-clear-filters'].click();
  const next = new URL(f.pending.at(-1).url, 'http://localhost').searchParams;
  assert.equal(next.get('direction'), 'desc');
});


test('tag filters preserve deep links and reach owner-backed discovery', async () => {
  const f=fixture('#/media?source=generate&tag=keeper');
  f.window.openMediaExplorerActivity();
  assert.equal(f.nodes['media-explorer-tag'].value,'keeper');
  const request=new URL(f.pending[0].url,'http://localhost');
  assert.equal(request.searchParams.get('tag'),'keeper');
  const route=new URLSearchParams();
  f.window.appendMediaExplorerRouteParams(route);
  assert.equal(route.get('tag'),'keeper');
  await f.settle(f.pending[0],[]);
});


test('saved views restore tag, rating, source and sort in one action', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.nodes['media-explorer-view-select'].emit('focus');
  const savedRequest=f.pending.at(-1);
  assert.equal(savedRequest.url,'/fs/media_explorer/views');
  await f.settle(savedRequest,[],true,{views:[{
    name:'Favorites',filters:{source:'generate',search:'portrait',
      tag:'keeper',rating:'4',sort:'rating',direction:'desc',full:true}
  }]});
  f.nodes['media-explorer-view-select'].value='Favorites';
  f.nodes['media-explorer-view-select'].emit('change');
  const listing=new URL(f.pending.at(-1).url,'http://localhost');
  assert.equal(listing.searchParams.get('search'),'portrait');
  assert.equal(listing.searchParams.get('tag'),'keeper');
  assert.equal(listing.searchParams.get('rating'),'4');
  assert.equal(listing.searchParams.get('sort'),'rating');
});


test('changing a saved view clears its active label and disables deletion', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.nodes['media-explorer-view-select'].emit('focus');
  await f.settle(f.pending.at(-1),[],true,{views:[{
    name:'Favorites',filters:{source:'generate',tag:'keeper',rating:'4',sort:'rating'}
  }]});
  f.nodes['media-explorer-view-select'].value='Favorites';
  f.nodes['media-explorer-view-select'].emit('change');
  assert.equal(f.nodes['media-explorer-view-select'].value,'Favorites');
  assert.equal(f.nodes['media-explorer-delete-view'].disabled,false);
  f.nodes['media-explorer-rating'].value='5';
  f.nodes['media-explorer-rating'].emit('change');
  assert.equal(f.nodes['media-explorer-view-select'].value,'');
  assert.equal(f.nodes['media-explorer-delete-view'].disabled,true);
});

test('keyboard context-menu shortcut exposes selected card actions', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[media('keyboard')]);
  const button=f.nodes['media-explorer-grid'].children[0].querySelector('.media-explorer-card-open');
  f.key(button,'F10',{shiftKey:true});
  assert.ok(f.menus.at(-1).some(action=>action.label==='Show details'));
});

test('bulk Remove from collection only appears for shared memberships', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  const first={...media('one'),storageId:'one',tags:['Collection · Keepers']};
  const second={...media('two'),storageId:'two',tags:['Collection · Keepers']};
  await f.settle(f.pending[0],[first,second]);
  f.nodes['media-explorer-grid'].children[0].querySelector('.media-explorer-card-check').click({stopPropagation(){}});
  f.nodes['media-explorer-grid'].children[1].querySelector('.media-explorer-card-check').click({stopPropagation(){}});
  const toolbar=f.nodes['media-explorer-selection'];
  const remove=toolbar.children.find(child=>child.textContent==='Remove from collection…');
  assert.ok(remove);
  assert.equal(remove.classList.contains('hidden'),false);
  remove.click({stopPropagation(){}});
  assert.ok(f.menus.at(-1).some(action=>action.label==='Keepers'));
});


test('folder context menu offers reversible folder trash', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.buttons.find(button=>button.dataset.mediaSource==='external').click();
  f.nodes['media-explorer-external-path'].value='/tmp/media';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1),[],true,{folders:['curated']});
  const folder=f.nodes['media-explorer-folder-rows'].children[0];
  const open=folder.children[0];
  open.emit('contextmenu',{preventDefault(){},stopPropagation(){},clientX:0,clientY:0});
  assert.ok(f.menus.at(-1).some(action=>action.label==='Move folder to Trash'));
});

test('Inspector provides owned media Copy to Set and tag actions', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  const item={...media('test'),source:'test',role:'test',ownerFolder:'set',
    storageId:'session-1',tags:[]};
  await f.settle(f.pending[0],[item]);
  f.nodes['media-explorer-grid'].children[0].click({stopPropagation(){}});
  const labels=f.nodes['media-explorer-inspector-body'].querySelectorAll('button')
    .map(button=>button.textContent);
  assert.ok(labels.includes('Copy to Set'));
  assert.ok(labels.includes('Edit tags…'));
  assert.ok(labels.includes('Add to collection…'));
});

test('Inspector groups provenance, utilities, management, content and technical data for an exact Storyboard Take', async () => {
  const f = fixture();
  const calls = [];
  f.window.openStoryboardActivity = target => calls.push(JSON.parse(JSON.stringify(target)));
  f.window.openMediaExplorerActivity();
  const item = {...media('take','video'),source:'storyboard',storageId:'story-a',
    fileName:'take.mp4',contextLabel:'Story / Scene A',selectedTake:true,
    uses:[{source:'storyboard',storageId:'scene-a',takeId:'take-a',role:'take-a',label:'Scene A'}],
    prompt:'A prompt',workflow:'h3',seed:123,loras:[{name:'lora-a',strength:0.9}],
    resolution:'736 × 1120',duration:15,fileSize:6291456,tags:['keeper']};
  await f.settle(f.pending[0],[item]);
  f.nodes['media-explorer-grid'].children[0].click();
  const host=f.nodes['media-explorer-inspector-body'];
  const provenance=host.querySelector('.media-explorer-provenance');
  const management=host.querySelector('.media-explorer-inspector-management');
  const utilities=host.querySelector('.media-explorer-inspector-utilities');
  const technical=host.querySelector('.media-explorer-technical');
  const facts=host.querySelector('.media-explorer-facts');
  const labels=element=>element.querySelectorAll('button').map(button=>button.textContent);
  assert.deepEqual(labels(provenance),['Manage in Storyboard','Show media from this Storyboard']);
  provenance.querySelector('button').click();
  assert.deepEqual(calls,[{storyId:'story-a',sceneId:'scene-a',takeId:'take-a'}]);
  assert.deepEqual(labels(management),['Copy to Set','Edit tags…','Add to collection…']);
  assert.deepEqual(labels(utilities),['View full size']);
  assert.equal(utilities.querySelector('a').download,'take.mp4');
  assert.equal(technical.open,false);
  assert.ok(technical.querySelectorAll('dd').some(node=>node.textContent==='lora-a × 0.9'));
  assert.ok(facts.querySelectorAll('dd').some(node=>node.textContent==='736 × 1120 · 0:15 · 6.0 MB'));
  assert.deepEqual(labels(host.querySelector('.media-explorer-content-tags')),['keeper']);
  assert.equal(host.querySelector('.media-explorer-inspector-content').querySelector('details').open,true);
  assert.ok(host.children.indexOf(provenance)<host.children.indexOf(management));
  assert.ok(host.children.indexOf(management)<host.children.indexOf(technical));
  technical.open=true;
  f.nodes['media-explorer-grid'].children[0].click();
  assert.equal(host.querySelector('.media-explorer-technical'),technical);
  assert.equal(technical.open,true);
  assert.equal(host.querySelector('.media-explorer-provenance'),provenance);
  const firstLink=provenance.querySelector('button');
  f.nodes['media-explorer-refresh'].click();
  await f.settle(f.pending.at(-1),[{...item}]);
  assert.equal(provenance.querySelector('button'),firstLink,'unchanged provenance keeps its DOM identity');
  const addedUse={source:'storyboard',storageId:'scene-b',takeId:'take-b',role:'take-b',label:'Scene B'};
  f.nodes['media-explorer-refresh'].click();
  await f.settle(f.pending.at(-1),[{...item,uses:[...item.uses,addedUse]}]);
  assert.equal(host.querySelector('.media-explorer-provenance'),provenance);
  assert.equal(host.querySelector('.media-explorer-technical'),technical);
  assert.equal(technical.open,true);
  assert.deepEqual(labels(provenance),['Scene A · take-a','Scene B · take-b','Show media from this Storyboard']);
  provenance.querySelectorAll('button')[1].click();
  assert.deepEqual(calls.at(-1),{storyId:'story-a',sceneId:'scene-b',takeId:'take-b'});
});

test('Inspector keeps all exact owner links for shared Storyboard media', async () => {
  const f=fixture(), calls=[];
  f.window.openStoryboardActivity=target=>calls.push(JSON.parse(JSON.stringify(target)));
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[{...media('shared'),source:'storyboard',storageId:'story',
    uses:[{source:'storyboard',storageId:'one',takeId:'take-one',role:'take-one',label:'Scene One'},
      {source:'storyboard',storageId:'two',takeId:'take-two',role:'take-two',label:'Scene Two'},
      {source:'storyboard',storageId:'one',takeId:'take-one',role:'take-one',label:'Scene One'}]}]);
  f.nodes['media-explorer-grid'].children[0].click();
  const p=f.nodes['media-explorer-inspector-body'].querySelector('.media-explorer-provenance');
  const links=p.querySelectorAll('button');
  assert.equal(p.querySelector('.media-explorer-provenance-label').textContent,'Choose owning scene · 2');
  assert.deepEqual(links.map(b=>b.textContent),['Scene One · take-one','Scene Two · take-two','Show media from this Storyboard']);
  links[0].click(); links[1].click();
  assert.deepEqual(calls,[{storyId:'story',sceneId:'one',takeId:'take-one'},{storyId:'story',sceneId:'two',takeId:'take-two'}]);
});

test('Inspector uses the same provenance location for Generate, Test, Campaign and external media', async () => {
  const f=fixture(), calls=[];
  f.window.openGenerateActivity=target=>calls.push(JSON.parse(JSON.stringify(target)));
  f.window.openTestBenchActivity=target=>calls.push(JSON.parse(JSON.stringify(target)));
  f.window.openMediaExplorerActivity();
  const items=[
    {...media('gen'),storageId:'generation',rating:3,tags:[]},
    {...media('test'),source:'test',ownerFolder:'sets/a',storageId:'session',model:'h3',uses:[{source:'test',storageId:'session',role:'test result'}],rating:2},
    {...media('epoch'),source:'epoch',ownerFolder:'sets/a',storageId:'campaign',model:'h3',uses:[{source:'epoch',storageId:'campaign',role:'Campaign'}]},
    {...media('ref'),role:'reference',storageId:'generation',uses:[{source:'generate',storageId:'generation',role:'image'}]},
    {...media('file'),source:'external',relativePath:'folder/file.png'}
  ];
  await f.settle(f.pending[0],items);
  const host=f.nodes['media-explorer-inspector-body'];
  const expected=['Open in Generate','Open Test session','Open Campaign','generation · image','Show in file browser'];
  items.forEach((item,index)=>{
    f.nodes['media-explorer-grid'].children[index].click();
    const p=host.querySelector('.media-explorer-provenance');
    assert.equal(p.querySelector('button').textContent,expected[index]);
    if (index<4) p.querySelector('button').click();
    if(index<3) assert.equal(p.querySelectorAll('button').length,2);
    if(index===0) {
      assert.ok(host.querySelector('.media-explorer-rating'));
      assert.deepEqual(host.querySelector('.media-explorer-danger-actions').querySelectorAll('button').map(b=>b.textContent),['Move to Trash','Delete generation']);
    }
    if(index===1) assert.ok(host.querySelector('.media-explorer-rating'));
  });
  assert.deepEqual(calls,[{storageId:'generation'},{folder:'sets/a',sessionId:'session',modelId:'h3'},{folder:'sets/a',campaignId:'campaign',modelId:'h3'},{storageId:'generation'}]);
});

test('collection choice reuses existing view tag instead of creating another view', async () => {
  const f=fixture();
  f.window.openMediaExplorerActivity();
  const item={...media('a'),storageId:'abc',tags:[]};
  await f.settle(f.pending[0],[item]);
  f.nodes['media-explorer-grid'].children[0].querySelector('.media-explorer-item-menu')
    .click({preventDefault(){},stopPropagation(){}});
  f.menus.at(-1).find(action=>action.label==='Add to collection…').run();
  const load=f.pending.at(-1);
  assert.equal(load.url,'/fs/media_explorer/views');
  await f.settle(load,[],true,{views:[{name:'Collection: Favorites',
    filters:{tag:'Collection · Favorites',source:''}}]});
  assert.ok(f.menus.at(-1).some(action=>action.label==='Favorites'));
  f.menus.at(-1).find(action=>action.label==='Favorites').run();
  const curate=f.pending.at(-1);
  assert.equal(curate.url,'/fs/generate/result/tags');
  assert.deepEqual(JSON.parse(curate.options.body).tags,['Collection · Favorites']);
  await f.settle(curate,[],true,{tags:['Collection · Favorites']});
  assert.ok(!f.pending.some(request=>request.url==='/fs/media_explorer/views' &&
    request.options?.method==='POST'));
});


test('External Explorer has one Analyze action for technical metadata and detail', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  const path = f.nodes['media-explorer-external-path'];
  path.value = '/sample-library';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending[f.pending.length - 1], [], true, {folders:[], discovered:0, analyzed:0, revision:1});
  const before = f.pending.length;
  assert.equal(f.nodes['media-explorer-generate-metadata'], undefined);
  assert.equal(f.nodes['media-explorer-analyze-quality'], undefined);
  f.nodes['media-explorer-analyze'].click();
  assert.equal(f.pending.length, before + 1);
  assert.ok(f.pending.at(-1).url.includes('/external/metadata'));
  assert.equal(JSON.parse(f.pending.at(-1).options.body).mode, 'quality');
  assert.equal(JSON.parse(f.pending.at(-1).options.body).scope, 'filtered');
  await f.settle(f.pending.at(-1), [], true, {running:false, total:0, discoveryComplete:true});
  assert.match(f.nodes['media-explorer-metadata-progress'].textContent, /No matching media needs analysis/);
});

test('External measured detail filter and sorting use existing controls and persisted views', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  f.nodes['media-explorer-external-path'].value = '/sample-library';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1), [], true, {folders:[], discovered:0, analyzed:0, revision:1});
  f.nodes['media-explorer-quality'].value = 'measured';
  f.nodes['media-explorer-quality'].emit('change');
  assert.equal(new URL(f.pending.at(-1).url, 'http://localhost').searchParams.get('quality'), 'measured');
  await f.settle(f.pending.at(-1), []);
  f.nodes['media-explorer-sort'].value = 'detail';
  f.nodes['media-explorer-sort'].emit('change');
  assert.equal(new URL(f.pending.at(-1).url, 'http://localhost').searchParams.get('sort'), 'detail');
});


test('Unsorted Generations filters unorganized renders without moving or deleting them', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.nodes['media-explorer-unsorted'].click();
  const request = f.pending.at(-1);
  const filters = new URL(request.url, 'http://localhost').searchParams;
  assert.equal(filters.get('source'), 'generate');
  assert.equal(filters.get('curation'), 'unsorted');
  assert.equal(f.nodes['media-explorer-unsorted'].getAttribute('aria-pressed'), 'true');
  await f.settle(request, [{...media('candidate'), storageId:'day/candidate', rating:0, tags:[]}]);
  const menu = f.nodes['media-explorer-grid'].children[0].querySelector('.media-explorer-item-menu');
  menu.click({preventDefault(){},stopPropagation(){}});
  const ratings = f.menus.at(-1).find(action => action.label === 'Rate').children;
  ratings.find(entry => entry.label.includes('(4/5)')).run();
  const rating = f.pending.at(-1);
  assert.equal(rating.url, '/fs/generate/result/rating');
  await f.settle(rating, [], true, {rating:4});
  assert.equal(new URL(f.pending.at(-1).url,'http://localhost').searchParams.get('curation'), 'unsorted',
    'a rated item is removed by a refreshed unsorted listing');
  f.nodes['media-explorer-unsorted'].click();
  assert.equal(new URL(f.pending.at(-1).url,'http://localhost').searchParams.get('curation'), '');
  assert.equal(f.nodes['media-explorer-unsorted'].getAttribute('aria-pressed'), 'false');
});

test('Saved collections appear directly in Explorer navigation and use existing saved views', async () => {
  const f = fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0], []);
  f.nodes['media-explorer-view-select'].emit('focus');
  const catalog = f.pending.at(-1);
  assert.equal(catalog.url, '/fs/media_explorer/views');
  await f.settle(catalog, [], true, {views:[
    {name:'Collection: Keepers', filters:{source:'',role:'',tag:'Collection · Keepers',sort:'newest',full:true}},
    {name:'Custom search', filters:{search:'other'}}
  ]});
  const section = f.nodes['media-explorer-collections-section'];
  const buttons = f.nodes['media-explorer-collections'].children;
  assert.equal(section.classList.contains('hidden'), false);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].textContent, 'Keepers');
  buttons[0].click();
  assert.equal(f.nodes['media-explorer-view-select'].value, 'Collection: Keepers');
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(new URL(f.pending.at(-1).url,'http://localhost').searchParams.get('tag'), 'Collection · Keepers');
  f.buttons.find(button => button.dataset.mediaSource === 'external').click();
  assert.equal(section.classList.contains('hidden'), true);
});

test('Organize handoff text and preserved owner routing are visible in Generations', () => {
  const generate = fs.readFileSync('tool/js/generate.js', 'utf8');
  assert.match(generate, /exploreButton\.textContent = 'Organize'/);
  assert.match(generate, /window\.openMediaExplorerActivity\(\{source: 'generate', id: 'generate:' \+ explore\.dataset\.generateExplorePath\}\)/);
});


test('Saved Unsorted view restores the optional triage filter without changing owner state', async () => {
  const f = fixture('#/media?source=generate&curation=unsorted');
  f.window.openMediaExplorerActivity();
  const first = new URL(f.pending[0].url,'http://localhost').searchParams;
  assert.equal(first.get('curation'), 'unsorted', 'deep links retain the triage view');
  await f.settle(f.pending[0], []);
  f.nodes['media-explorer-view-select'].emit('focus');
  const catalog = f.pending.at(-1);
  await f.settle(catalog, [], true, {views:[{
    name:'To sort', filters:{source:'generate',curation:'unsorted',sort:'newest',full:true}
  }]});
  f.nodes['media-explorer-view-select'].value = 'To sort';
  f.nodes['media-explorer-view-select'].emit('change');
  const restored = new URL(f.pending.at(-1).url,'http://localhost').searchParams;
  assert.equal(restored.get('source'), 'generate');
  assert.equal(restored.get('curation'), 'unsorted');
  assert.equal(restored.get('full'), '1');
});



const sortingMappings=(entries)=>({
  s:{key:'s',label:'Save',folder:entries.s||''},
  a:{key:'a',label:'Archive',folder:entries.a||''},
  f:{key:'f',label:'Favorite',folder:entries.f||''}
});
function configureSorting(f,scope,mappings) {
  const config=sortingMappings(mappings);
  f.window.localStorage.setItem('webcap.mediaExplorer.sortingShortcuts.v2',
    JSON.stringify({[scope]:Object.values(config)}));
}

test('Sorting settings use S/A/F and folder picker, not a Delete path',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.nodes['media-explorer-shortcuts-open'].click();
  const rows=f.nodes['media-explorer-shortcuts-rows'].children;
  assert.deepEqual(rows.map(row=>row.children[0].textContent),['S','A','F']);
  assert.deepEqual(rows.map(row=>row.children[1].textContent),['Save','Archive','Favorite']);
  assert.match(f.nodes['media-explorer-shortcuts-scope'].textContent,/WebCap media/);
  const destination=rows[0].children[2];
  assert.equal(destination.children[0].readOnly,true);
  destination.children[1].click();
  const browse=f.pending.at(-1);
  assert.match(browse.url,/external\/destinations/);
  await f.settle(browse,[],true,{folders:['Keepers']});
  const picker=rows[0].querySelector('.media-explorer-shortcut-picker');
  picker.children.find(child=>child.textContent==='📁 Keepers').click();
  await f.settle(f.pending.at(-1),[],true,{folders:[]});
  rows[0].querySelector('.media-explorer-shortcut-picker').children.find(
    child=>child.textContent==='Use this folder').click();
  assert.equal(destination.children[0].value,'Keepers');
  f.nodes['media-explorer-shortcuts-form'].emit('submit',{preventDefault(){}});
  await f.settle(f.pending.at(-1),[],true,{folders:[]});
  assert.equal(f.nodes['media-explorer-shortcuts-dialog'].open,false);
  const saved=JSON.parse(f.window.localStorage.getItem('webcap.mediaExplorer.sortingShortcuts.v2'));
  assert.equal(saved.managed[0].folder,'Keepers');
  assert.equal(saved.managed.length,3);
});

test('Sorting settings identify external root and browse its real folders',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.buttons.find(button=>button.dataset.mediaSource==='external').click();
  f.nodes['media-explorer-external-path'].value='/sample-library';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1),[],true,{folders:['Keepers'],revision:1});
  f.nodes['media-explorer-shortcuts-open'].click();
  assert.match(f.nodes['media-explorer-shortcuts-scope'].textContent,/\/sample-library/);
  f.nodes['media-explorer-shortcuts-rows'].children[0].children[2].children[1].click();
  assert.match(f.pending.at(-1).url,/external\?/);
});

test('S saves and A archives external media without changing rating keys',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.buttons.find(button=>button.dataset.mediaSource==='external').click();
  f.nodes['media-explorer-external-path'].value='/sample-library';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1),[{
    id:'external:one',source:'external',relativePath:'one.mp4',fileName:'one.mp4',
    mediaKind:'video',rating:null,tags:[]
  }],true,{folders:[],revision:1});
  configureSorting(f,'external:/sample-library',{s:'Keepers',a:'Archive',f:'Favorites'});
  const card=f.nodes['media-explorer-grid'].children[0];
  f.key(card.querySelector('.media-explorer-card-open'),'s');
  const move=f.pending.at(-1);
  assert.equal(move.url,'/fs/media_explorer/external/move');
  assert.equal(JSON.parse(move.options.body).destination,'Keepers');
  await f.settle(move,[],true);
  assert.ok(f.pending.at(-1).url.startsWith('/fs/media_explorer/external?'));
});

test('D deletes supported external items using existing Trash confirmation',async()=>{
  const f=fixture();
  let confirms=0;
  f.window.confirm=()=>{confirms++;return true;};
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[]);
  f.buttons.find(button=>button.dataset.mediaSource==='external').click();
  f.nodes['media-explorer-external-path'].value='/sample-library';
  f.nodes['media-explorer-open-path'].click();
  await f.settle(f.pending.at(-1),[{
    id:'external:one',source:'external',relativePath:'one.mp4',fileName:'one.mp4',
    mediaKind:'video',rating:null,tags:[]
  }],true,{folders:[],revision:1});
  const card=f.nodes['media-explorer-grid'].children[0];
  f.key(card.querySelector('.media-explorer-card-open'),'d');
  assert.equal(f.pending.at(-1).url,'/fs/media_explorer/external/trash');
  assert.equal(confirms,1);
});

test('D never deletes a Test result or Storyboard Take',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[{
    id:'test:one',source:'test',mediaKind:'video',fileName:'one.mp4',
    storageId:'session',ownerFolder:'set',role:'generated',rating:null,tags:[]
  }]);
  const card=f.nodes['media-explorer-grid'].children[0];
  const n=f.pending.length;
  f.key(card.querySelector('.media-explorer-card-open'),'d');
  assert.equal(f.pending.length,n);
});

test('Save moves Generations but copies Test results using existing owner contracts',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[{...media('render'),storageId:'2026/render'}]);
  configureSorting(f,'managed',{s:'Keepers'});
  let card=f.nodes['media-explorer-grid'].children[0];
  f.key(card.querySelector('.media-explorer-card-open'),'s');
  assert.equal(f.pending.at(-1).url,'/fs/generate/result/move');
  assert.deepEqual(JSON.parse(f.pending.at(-1).options.body),{
    storageIds:['2026/render'],destination:'Keepers'
  });
});
test('Selected Storyboard Take is visibly distinguished without changing ratings or shortcuts',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[
    {id:'story:take-one',source:'storyboard',mediaKind:'video',fileName:'one.mp4',
      role:'generated',storageId:'story-a',selectedTake:true,rating:null,tags:[],
      contextLabel:'Story / Scene'},
    {id:'story:take-two',source:'storyboard',mediaKind:'video',fileName:'two.mp4',
      role:'generated',storageId:'story-a',selectedTake:false,rating:null,tags:[],
      contextLabel:'Story / Scene'}
  ]);
  const cards=f.nodes['media-explorer-grid'].children;
  assert.match(cards[0].textContent+' '+cards[0].querySelector('.media-explorer-card-sub').textContent,/Selected Take/);
  assert.doesNotMatch(cards[1].querySelector('.media-explorer-card-sub').textContent,/Selected Take/);
  cards[0].click();
  assert.ok(f.nodes['media-explorer-inspector-body'].querySelectorAll('dd').some(node=>node.textContent==='Selected Take'));
});

test('Fullscreen keyboard sorting advances to next unsorted Generation without closing viewer', async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  const first={...media('render-a'),storageId:'2026/render-a'};
  const next={...media('render-b'),storageId:'2026/render-b'};
  await f.settle(f.pending[0],[first,next]);
  configureSorting(f,'managed',{s:'Keepers'});
  f.nodes['media-explorer-grid'].children[0].emit('dblclick');
  assert.equal(f.nodes['media-explorer-loupe'].open,true);
  f.key(f.nodes['media-explorer-loupe'],'s');
  const request=f.pending.at(-1);
  assert.equal(request.url,'/fs/generate/result/move');
  await f.settle(request,[],true,{moved:1});
  const refreshed=f.pending.at(-1);
  assert.match(refreshed.url,/^\/fs\/media_explorer\?/);
  await f.settle(refreshed,[next]);
  assert.equal(f.nodes['media-explorer-loupe'].open,true);
  assert.match(f.nodes['media-explorer-loupe-name'].textContent,/render-b/);
});

test('Prompt-derived tag suggestions are optional and preserve existing saved tags', async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  const item={...media('yoga-render'),storageId:'2026/yoga',tags:['keeper'],
    prompt:'A woman in jeans lays a yoga mat on the studio floor while a dog watches'};
  await f.settle(f.pending[0],[item]);
  const card=f.nodes['media-explorer-grid'].children[0];
  card.querySelector('.media-explorer-item-menu').click({preventDefault(){},stopPropagation(){}});
  f.menus.at(-1).find(action=>action.label==='Edit tags…').run();
  const dlg=f.document.body.children.at(-1);
  const input=dlg.querySelector('input');
  const area=dlg.querySelector('.media-explorer-tag-suggestions');
  assert.ok(area);
  const labels=area.querySelectorAll('button').map(button=>button.textContent);
  assert.ok(labels.includes('+ yoga mat'));
  assert.ok(labels.includes('+ jeans'));
  assert.ok(labels.includes('+ studio'));
  assert.ok(labels.includes('+ dog'));
  assert.ok(!labels.includes('+ yoga'),'specific phrase preferred over generic word');
  assert.equal(input.value,'keeper','suggestions never automatically enter the tag field');
  assert.equal(f.pending.length,1,'suggestions require no model or network requests');
  area.querySelectorAll('button').find(button=>button.textContent==='+ yoga mat').click();
  assert.equal(input.value,'keeper, yoga mat');
  assert.equal(f.pending.length,1,'accepting suggestion still does not write until Save');
  dlg.children[0].emit('submit',{preventDefault(){}});
  const post=f.pending.at(-1);
  assert.equal(post.url,'/fs/generate/result/tags');
  assert.deepEqual(JSON.parse(post.options.body),{storageId:'2026/yoga',tags:['keeper','yoga mat']});
});

test('Prompt tag suggestions are not falsely applied to external files or media with no prompt',async()=>{
  const f=fixture();
  f.window.openMediaExplorerActivity();
  await f.settle(f.pending[0],[{...media('unknown'),storageId:'2026/unknown',tags:[]}]);
  const card=f.nodes['media-explorer-grid'].children[0];
  card.querySelector('.media-explorer-item-menu').click({preventDefault(){},stopPropagation(){}});
  f.menus.at(-1).find(action=>action.label==='Edit tags…').run();
  const dlg=f.document.body.children.at(-1);
  assert.equal(dlg.querySelector('.media-explorer-tag-suggestions'),undefined);
});
