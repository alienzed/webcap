'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync('tool/js/review_output.js','utf8');
const code = src.slice(src.indexOf('function renderCaptionSheet('),src.indexOf('function showCaptionSheet('));
test('Copy Captions copies exactly the currently displayed scope; empty scope clears stale copy', () => {
  const field = {value:''}, status = {textContent:''}, copy = {disabled:true}, summary = {};
  let clipboard, finish;
  const context = vm.createContext({
    ui:{captionSheetTextEl:field,captionSheetSummaryEl:summary},
    document:{getElementById:id=>id === 'caption-sheet-copy' ? copy : status},
    buildCombinedCaptionsText:items=>items.map(item=>item.fileName+':\n'+item.caption).join('\n\n'),
    copyTextToClipboard:(value, ok)=>{clipboard=value;finish=ok;},
    reportConsoleError:()=>{}
  });
  vm.runInContext(code,context);
  context.renderCaptionSheet([{fileName:'a.png',caption:'Buttons'}]);
  assert.equal(copy.disabled,false);
  context.copyCaptionSheet();
  assert.equal(clipboard,'a.png:\nButtons');
  context.renderCaptionSheet([{fileName:'b.png',caption:'Seam'}]);
  finish();
  assert.equal(status.textContent,'');
  context.copyCaptionSheet();
  finish();
  assert.equal(clipboard,'b.png:\nSeam');
  assert.equal(status.textContent,'Copied');
  context.renderCaptionSheet([{fileName:'b.png',caption:'Seam'}]);
  assert.equal(status.textContent,'Copied');
  context.renderCaptionSheet([]);
  assert.equal(copy.disabled,true);
  assert.equal(field.value,'');
  assert.equal(status.textContent,'');
});
