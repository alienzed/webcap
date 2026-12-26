'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture() {
  function element(tag) {
    return {
      tag, value: '', children: [], style: {}, listeners: {},
      get options() { return this.children; },
      append(...nodes) {
        this.children.push(...nodes);
        if (tag === 'select' && !this.value) this.value = this.children[0].value;
      },
      replaceChildren() { this.children = []; if (tag === 'select') this.value = ''; },
      setAttribute() {},
      focus() {},
      contains(element) { return this === element || this.children.some(child => child.contains(element)); },
      addEventListener(name, handler) { this.listeners[name] = handler; },
      querySelectorAll(tagName) {
        return this.children.flatMap(node => [
          ...(tagName.split(', ').includes(node.tag) ? [node] : []),
          ...node.querySelectorAll(tagName)
        ]);
      },
    };
  }
  const nodes = {};
  const byId = id => nodes[id] ||= element(id.endsWith('-select') ? 'select' : 'div');
  const field = { id:'127.unet_name', group:'Model assets', label:'Diffusion model', kind:'text',
    value:'stock.safetensors', choices:['UNETLoader','unet_name'] };
  const json = JSON.stringify({model:'stock.safetensors', untouched:42});
  const factory = { id:'classic.json', path:'/state/classic.json', override:false, revision:'stock', json, fields:[field] };
  let current = factory, confirm = true, failChoices = false;
  const requests = [], reports = [];
  const response = (callback, body, code = 200) => callback(code, JSON.stringify(body));
  const context = {
    document:{getElementById:byId,createElement:element},
    window:{confirm:()=>confirm,reportConsoleError:(_, err)=>reports.push(err.message)},
    getErrorMessage:(body,fallback)=>JSON.parse(body).error || fallback,
    HttpModule:{
      get(url, callback) {
        requests.push(url);
        if (url === '/app/workflows') return response(callback, {workflows:[{id:'classic.json', label:'Classic'}]});
        if (url.includes('?node=')) return failChoices ?
          response(callback, {error:'ComfyUI unavailable'}, 500) :
          response(callback, {choices:['new.safetensors', 'old.safetensors']});
        response(callback,current);
      },
      postJson(url, data, callback) {
        requests.push(JSON.parse(JSON.stringify(data)));
        if (data.action === 'reset') current = factory;
        else {
          let graph;
          try { graph = JSON.parse(data.json); }
          catch { return response(callback,{error:'Malformed JSON'},400); }
          graph.model = data.changes[field.id] ?? graph.model;
          const draft = {json:JSON.stringify(graph),fields:[{...field,value:graph.model}]};
          if (data.action === 'preview') return response(callback,draft);
          current = {...factory,...draft,override:true,revision:'edited'};
        }
        response(callback, current);
      }
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('tool/js/workflow_defaults.js','utf8'),context);
  const input = () => byId('workflow-defaults-fields').querySelectorAll('input')[0];
  const save = byId('workflow-defaults-save');
  const reset = byId('workflow-defaults-reset');
  const source = byId('workflow-defaults-source');
  const fields = () => byId('workflow-defaults-fields');
  return {context, input, save, reset, source, requests, reports, json,
    browse:()=>fields().querySelectorAll('button')[0],
    list:()=>fields().querySelectorAll('select')[0],
    search:()=>fields().querySelectorAll('input')[1],
    jsonTab:byId('workflow-defaults-json-tab'), formTab:byId('workflow-defaults-form-tab'),
    editor:byId('workflow-defaults-json'),
    failChoices() {failChoices = true;},
    setConfirm(value) {confirm=value;}, setCurrent(value) {current=value;}};
}

test('workflow editor reads defaults, browses and filters actual choices, saves edits and resets', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  assert.equal(f.input().value, 'stock.safetensors');
  assert.equal(f.requests.length, 2);
  assert.ok(f.save.disabled && f.reset.disabled);
  f.browse().onclick();
  assert.match(f.requests[2], /\?node=UNETLoader&input=unet_name/);
  f.search().value = 'new';
  f.search().oninput();
  assert.deepEqual(f.list().children.map(option=>option.value), ['new.safetensors']);
  f.list().value = 'new.safetensors';
  f.list().onchange();
  assert.equal(f.input().value,'new.safetensors');
  assert.equal(f.save.disabled, false);
  f.save.onclick();
  assert.deepEqual(f.requests[3], {action:'save', revision:'stock', json:f.json, changes:{'127.unet_name':'new.safetensors'}});
  assert.match(f.source.textContent, /^Local override/);
  assert.equal(f.reset.disabled, false);
  assert.ok(f.save.disabled);
  f.reset.onclick();
  assert.deepEqual(f.requests[4], {action:'reset'});
  assert.match(f.source.textContent, /^Factory defaults/);
  assert.equal(f.input().value,'stock.safetensors');
  assert.ok(f.reset.disabled);
});

test('workflow editor protects unsaved changes and can reset a broken override', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.input().value = 'draft';
  f.input().listeners.input();
  f.setConfirm(false);
  assert.equal(f.context.workflowDefaultsClose(),false);
  f.setConfirm(true);
  assert.equal(f.context.workflowDefaultsClose(),true);
  f.setCurrent({id:'classic.json', path:'/state/classic.json', override:true, error:'Malformed JSON', fields:[]});
  f.context.workflowDefaultsOpen();
  assert.ok(f.save.disabled);
  assert.equal(f.reset.disabled,false);
  assert.deepEqual(f.reports,['Malformed JSON']);
  f.reset.onclick();
  assert.equal(f.input().value,'stock.safetensors');
});

test('switching views preserves unsaved form and JSON edits; only Save persists', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.input().value = 'form.safetensors';
  f.input().listeners.input();
  f.jsonTab.onclick();
  assert.equal(f.requests[2].action,'preview');
  assert.equal(JSON.parse(f.editor.value).model,'form.safetensors');
  f.editor.value = JSON.stringify({model:'raw.safetensors', untouched:99});
  f.editor.oninput();
  f.formTab.onclick();
  assert.equal(f.requests[3].action,'preview');
  assert.equal(f.input().value,'raw.safetensors');
  f.input().value = 'last.safetensors';
  f.input().listeners.input();
  f.save.onclick();
  assert.deepEqual(f.requests[4], {action:'save',revision:'stock',
    json:JSON.stringify({model:'raw.safetensors', untouched:99}),
    changes:{'127.unet_name':'last.safetensors'}});
  assert.match(f.source.textContent,/^Local override/);
  assert.ok(f.save.disabled);
});

test('malformed JSON stays editable, and unsaved raw changes require discard confirmation', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.jsonTab.onclick();
  f.editor.value = '{';
  f.editor.oninput();
  f.formTab.onclick();
  assert.equal(f.editor.value,'{');
  assert.equal(f.editor.hidden,false);
  assert.deepEqual(f.reports,['Malformed JSON']);
  f.save.onclick();
  assert.equal(f.editor.value,'{');
  assert.equal(f.save.disabled,false);
  f.setConfirm(false);
  assert.equal(f.context.workflowDefaultsClose(),false);
});

test('metadata failure leaves manual input usable', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.failChoices();
  f.browse().onclick();
  assert.deepEqual(f.reports,['ComfyUI unavailable']);
  f.input().value = 'manual.safetensors';
  f.input().listeners.input();
  f.save.onclick();
  assert.match(f.source.textContent,/^Local override/);
});


test('workflow editor identifies a previous Test-only override without using it', () => {
  const f = fixture();
  f.setCurrent({id:'classic.json', path:'/state/classic.json', override:false, revision:'stock',
    json:f.json, fields:[], previousTestOverride:'/state/test-classic.json'});
  f.context.workflowDefaultsOpen();
  assert.match(f.source.textContent, /Previous Test-only override retained, no longer active: \/state\/test-classic.json/);
});
