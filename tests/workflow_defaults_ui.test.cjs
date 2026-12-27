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
  const bindings = JSON.stringify({id:'classic'});
  const factory = { id:'classic', label:'Classic', path:'/state/classic.json', kind:'factory', revision:'stock', json, bindings, fields:[field] };
  let current = factory, confirm = true, failChoices = false;
  const requests = [], reports = [];
  const response = (callback, body, code = 200) => callback(code, JSON.stringify(body));
  const context = {
    document:{getElementById:byId,createElement:element},
    window:{confirm:()=>confirm,prompt:()=> 'My Classic',updateGenerateWorkflowModes(){},updateTestWorkflowModes(){},updateStoryboardWorkflowModes(){},reportConsoleError:(_, err)=>reports.push(err.message)},
    getErrorMessage:(body,fallback)=>JSON.parse(body).error || fallback,
    HttpModule:{
      get(url, callback) {
        requests.push(url);
        if (url === '/app/workflows') return response(callback, {workflows:current.id === 'classic' ? [factory] : [factory,current]});
        if (url.includes('?node=')) return failChoices ?
          response(callback, {error:'ComfyUI unavailable'}, 500) :
          response(callback, {choices:['new.safetensors', 'old.safetensors']});
        response(callback,url.endsWith('/classic') ? (current.id === 'classic' ? current : factory) : current);
      },
      postJson(url, data, callback) {
        requests.push(JSON.parse(JSON.stringify(data)));
        if (data.action === 'delete') { current = factory; return response(callback,{deleted:'my-classic'}); }
        else {
          let graph;
          try { graph = JSON.parse(data.json); }
          catch { return data.action === 'preview' ? response(callback,{json:data.json, bindings:data.bindings, error:'Malformed JSON', fields:[]}) : response(callback,{error:'Malformed JSON'},400); }
          graph.model = data.changes[field.id] ?? graph.model;
          const draft = {json:JSON.stringify(graph),bindings:data.bindings,fields:[{...field,value:graph.model}]};
          if (data.action === 'preview') return response(callback,draft);
          current = {...factory,...draft,id:'my-classic',label:'My Classic',kind:'custom',revision:'edited'};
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
  return {context, input, save, reset, source, requests, reports, json, bindings,
    browse:()=>fields().querySelectorAll('button')[0],
    list:()=>fields().querySelectorAll('select')[0],
    search:()=>fields().querySelectorAll('input')[1],
    jsonTab:byId('workflow-defaults-json-tab'), formTab:byId('workflow-defaults-form-tab'),
    editor:byId('workflow-defaults-json'),
    failChoices() {failChoices = true;},
    setConfirm(value) {confirm=value;}, setCurrent(value) {current=value;}};
}

test('workflow editor reads defaults, browses and filters actual choices, creates and deletes a custom mode', () => {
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
  assert.deepEqual(f.requests[3], {action:'save', revision:'stock', json:f.json, bindings:f.bindings, changes:{'127.unet_name':'new.safetensors'}, name:'My Classic', duplicate:false});
  assert.match(f.source.textContent, /^Custom mode/);
  assert.equal(f.reset.disabled, false);
  assert.ok(f.save.disabled);
  f.reset.onclick();
  assert.deepEqual(f.requests.find(r=>r.action==='delete'), {action:'delete'});
  assert.match(f.source.textContent, /^Factory/);
  assert.equal(f.input().value,'stock.safetensors');
  assert.ok(f.reset.disabled);
});

test('workflow editor protects unsaved changes and can delete a broken custom mode', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.input().value = 'draft';
  f.input().listeners.input();
  f.setConfirm(false);
  assert.equal(f.context.workflowDefaultsClose(),false);
  f.setConfirm(true);
  assert.equal(f.context.workflowDefaultsClose(),true);
  f.setCurrent({id:'classic', path:'/state/classic.json', kind:'custom', revision:'broken', json:'{', bindings:f.bindings, error:'Malformed JSON', fields:[]});
  f.context.workflowDefaultsOpen();
  assert.ok(f.save.disabled);
  assert.equal(f.reset.disabled,false);
  assert.deepEqual(f.reports,[]);
  assert.equal(f.editor.value,'{');
  assert.equal(f.editor.disabled,false);
  f.reset.onclick();
  f.formTab.onclick();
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
    json:JSON.stringify({model:'raw.safetensors', untouched:99}), bindings:f.bindings,
    changes:{'127.unet_name':'last.safetensors'},name:'My Classic',duplicate:false});
  assert.match(f.source.textContent,/^Custom mode/);
  assert.ok(f.save.disabled);
});

test('malformed JSON stays editable, and unsaved raw changes require discard confirmation', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.jsonTab.onclick();
  f.editor.value = '{';
  f.editor.oninput();
  f.context.document.getElementById('workflow-defaults-bindings-tab').onclick();
  assert.equal(f.editor.value,f.bindings);
  f.editor.value = JSON.stringify({id:'classic', controls:[]});
  f.editor.oninput();
  f.jsonTab.onclick();
  assert.equal(f.editor.value,'{');
  assert.equal(f.editor.hidden,false);
  assert.deepEqual(f.reports,[]);
  f.save.onclick();
  assert.equal(f.editor.value,'{');
  assert.equal(f.save.disabled,false);
  f.setConfirm(false);
  assert.equal(f.context.workflowDefaultsClose(),false);
  f.editor.value = f.json;
  f.editor.oninput();
  f.formTab.onclick();
  assert.equal(f.input().value,'stock.safetensors');
  f.save.onclick();
  assert.match(f.source.textContent,/^Custom mode/);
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
  assert.match(f.source.textContent,/^Custom mode/);
});


test('bindings tab shares the unsaved workflow draft', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  f.input().value = 'draft.safetensors';
  f.input().listeners.input();
  f.context.document.getElementById('workflow-defaults-bindings-tab').onclick();
  assert.equal(f.editor.value, f.bindings);
  f.editor.value = JSON.stringify({id:'classic',controls:[]});
  f.editor.oninput();
  f.formTab.onclick();
  assert.equal(f.requests.at(-1).bindings, JSON.stringify({id:'classic',controls:[]}));
  assert.equal(f.input().value, 'draft.safetensors');
  assert.ok(!f.save.disabled);
});

test('shared selector preserves an unavailable mode instead of falling back', () => {
  const f = fixture();
  const html = f.context.workflowModeOptions([{id:'classic',label:'Classic'}], 'deleted-mode', String);
  assert.match(html, /value="deleted-mode" selected disabled/);
  assert.match(html, /Unavailable · deleted-mode/);
});
