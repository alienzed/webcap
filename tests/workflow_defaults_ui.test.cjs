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
      addEventListener(name, handler) { this.listeners[name] = handler; },
      querySelectorAll(tagName) {
        return this.children.flatMap(node => [
          ...(node.tag === tagName ? [node] : []),
          ...node.querySelectorAll(tagName)
        ]);
      },
    };
  }
  const nodes = {};
  const byId = id => nodes[id] ||= element(id.endsWith('-select') ? 'select' : 'div');
  const field = { id:'127.unet_name', group:'Model assets', label:'Diffusion model', kind:'text',
    value:'stock.safetensors', choices:['UNETLoader','unet_name'] };
  const factory = { id:'classic.json', path:'/state/classic.json', override:false, revision:'stock', fields:[field] };
  let current = factory, confirm = true;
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
        if (url.includes('?field=')) return response(callback, {choices:['new.safetensors']});
        response(callback,current);
      },
      postJson(url, data, callback) {
        requests.push(JSON.parse(JSON.stringify(data)));
        if (data.action === 'reset') current = factory;
        else current = {...factory, override:true, revision:'edited', fields:[{...field, value:data.changes[field.id]}]};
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
  return {context, input, save, reset, source, requests, reports,
    setConfirm(value) {confirm=value;}, setCurrent(value) {current=value;}};
}

test('workflow editor reads actual defaults, lazily suggests names, saves only edits and resets', () => {
  const f = fixture();
  f.context.workflowDefaultsOpen();
  assert.equal(f.input().value, 'stock.safetensors');
  assert.equal(f.requests.length, 2);
  assert.ok(f.save.disabled && f.reset.disabled);
  f.input().listeners.focus();
  assert.match(f.requests[2], /\?field=127.unet_name/);
  f.input().value = 'new.safetensors';
  f.input().listeners.input();
  assert.equal(f.save.disabled, false);
  f.save.onclick();
  assert.deepEqual(f.requests[3], {action:'save', revision:'stock', changes:{'127.unet_name':'new.safetensors'}});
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
