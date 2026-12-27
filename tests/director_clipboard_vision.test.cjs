'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('tool/js/director_chat.js','utf8');
const start = source.indexOf('  function clipboardVisionKey(');
const end = source.indexOf('  function sendMessage()',start);
assert.ok(start > 0 && end > start);

function harness(mode = 'chat', model = 'vision') {
  const requests = [], statuses = [], errors = [], events = [];
  const dom = new Map();
  function node() {
    return {value:'',children:[],hidden:false,classList:{toggle(_name,on){this.owner.hidden=on;}},
      replaceChildren(){this.children=[];},append(...children){this.children.push(...children);},
      appendChild(child){this.children.push(child);},setAttribute(){},focus(){},
      dispatchEvent(event){events.push(event.type);}};
  }
  function el(id) {
    if (!dom.has(id)) {const n=node();n.classList.owner=n;dom.set(id,n);}
    return dom.get(id);
  }
  let response = () => Promise.resolve({job:{jobId:'job',status:'completed',result:{text:'Visible hardware: two rivets.'}}});
  const state = {activeMode:mode,open:true,sessionReady:true,pending:false,sessionByMode:{chat:{id:'chat'},storyboard:{id:'studio'}}};
  const context = vm.createContext({
    state, clipboardVisionDrafts:new Map(), clipboardVisionPending:false, clipboardVisionRender:'',
    persistentMode:mode=>['chat','storyboard'].includes(mode), studioRevisionActive:()=>false,
    el, document:{createElement:node}, getCaptionVisionModelId:()=>model,
    loadCaptionVisionCapabilities:()=>Promise.resolve(),
    setStatus:status=>statuses.push(status), reportConsoleError:(_label,error)=>errors.push(error.message),
    syncControls:()=>context.renderClipboardVision(),
    FileReader:class {readAsDataURL(file){this.result=file.url;queueMicrotask(()=>this.onload());}},
    Event:class {constructor(type){this.type=type;}},
    requestJson:(url,options)=>{requests.push([url,JSON.parse(options.body)]);return response();},
    startProgress(){},renderProgress(){},finishProgress(){},trackTransientLlmJob(){},
    waitForJob:async job=>job
  });
  vm.runInContext(source.slice(start,end),context);
  function paste(...urls) {
    const event = {prevented:false,preventDefault(){this.prevented=true;},clipboardData:{
      items:urls.map(url=>({kind:'file',type:'image/png',getAsFile:()=>({type:'image/png',url})}))
    }};
    return Promise.resolve(context.pasteClipboardVision(event)).then(()=>event.prevented);
  }
  return {context,state,el,requests,statuses,errors,events,paste,responseWith(fn){response=fn;}};
}

for (const mode of ['chat','storyboard']) {
  test(mode+' sends ordered screenshots to Ask VL; response remains an editable draft', async()=>{
    const h=harness(mode);
    const input=h.el('director-chat-input');
    input.value='Compare the hardware';
    assert.equal(await h.paste('data:image/png;base64,one'),true);
    await h.paste('data:image/png;base64,two');
    const draft=h.context.clipboardVisionDraft(false);
    assert.equal(draft.images.length,2);
    await h.context.askClipboardVision(draft,input.value);
    assert.deepEqual(h.requests,[['/caption/vision-question',{model:'vision',question:'Compare the hardware',
      images:['data:image/png;base64,one','data:image/png;base64,two']}]]);
    assert.match(input.value,/Question: Compare the hardware\nAnswer: Visible hardware: two rivets/);
    assert.doesNotMatch(input.value,/data:image/);
    assert.equal(h.context.renderClipboardVision(),null);
    assert.equal(h.context.clipboardVisionDraft(false).images.length,0);
    assert.match(h.el('director-chat-vision-paste-status').textContent,/Vision answer ready.*Send/);
    assert.equal(h.el('director-chat-vision-paste').hidden,false);
    assert.deepEqual(h.events,['input']);
    assert.equal(h.state.pending,false);
  });
}

test('no Vision model: screenshot is not accepted; normal text paste is not intercepted',async()=>{
  const h=harness('chat','');
  assert.equal(await h.paste(),false);
  await h.paste('data:image/png;base64,one');
  assert.equal(h.context.renderClipboardVision(),null);
  assert.equal(h.context.clipboardVisionDraft(false).images.length,0);
  assert.match(h.el('director-chat-vision-paste-status').textContent,/Screenshot not attached/);
  assert.equal(h.el('director-chat-vision-paste').hidden,false);
  assert.match(h.statuses.at(-1),/No Vision model available/);
  assert.equal(h.errors.length,0);
  assert.equal(h.requests.length,0);
});

test('failed Ask VL preserves images, question, and retry path',async()=>{
  const h=harness();
  await h.paste('data:image/png;base64,one');
  const draft=h.context.clipboardVisionDraft(false);
  h.el('director-chat-input').value='What is visible?';
  h.responseWith(()=>Promise.reject(new Error('Runtime unavailable')));
  await h.context.askClipboardVision(draft,'What is visible?');
  assert.equal(h.context.clipboardVisionDraft(false),draft);
  assert.equal(h.el('director-chat-input').value,'What is visible?');
  assert.equal(h.state.pending,false);
  assert.equal(h.errors.at(-1),'Runtime unavailable');
});

test('screenshots are scoped to their own conversation, including first autosave',async()=>{
  const h=harness();
  h.state.sessionByMode.chat=null;
  await h.paste('data:image/png;base64,one');
  const original=h.context.clipboardVisionDraft(false);
  h.context.moveUnsavedClipboardVision('chat',{id:'new'});
  h.state.sessionByMode.chat={id:'new'};
  assert.equal(h.context.clipboardVisionDraft(false),original);
  h.state.activeMode='storyboard';
  assert.equal(h.context.clipboardVisionDraft(false),null);
  h.state.activeMode='chat';
  h.state.sessionByMode.chat={id:'another'};
  assert.equal(h.context.clipboardVisionDraft(false),null);
  h.state.sessionByMode.chat={id:'new'};
  assert.equal(h.context.clipboardVisionDraft(false),original);
});

test('changes typed while waiting are retained with the answer',async()=>{
  const h=harness();
  await h.paste('data:image/png;base64,one');
  h.el('director-chat-input').value='Compare';
  let resolve;
  h.responseWith(()=>new Promise(r=>resolve=r));
  const pending=h.context.askClipboardVision(h.context.clipboardVisionDraft(false),'Compare');
  h.el('director-chat-input').value='Additional question';
  resolve({job:{jobId:'job',status:'completed',result:{text:'Two rivets'}}});
  await pending;
  assert.match(h.el('director-chat-input').value,/^Additional question\n\nVisual evidence/);
});
