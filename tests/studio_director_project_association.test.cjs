'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../tool/js/director_chat.js'),'utf8');
const html = fs.readFileSync(path.join(__dirname,'../tool/tool.html'),'utf8');
function section(start,end) {
  const a=source.indexOf(start), b=source.indexOf(end,a+start.length);
  assert.ok(a>=0&&b>a);
  return source.slice(a,b);
}
function element(tag='div') {
  const classes=new Set(), attrs={};
  return {tag,children:[],attrs,textContent:'',value:'',
    classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c)},
    append(...nodes){this.children.push(...nodes);},
    appendChild(node){this.children.push(node);},
    replaceChildren(...nodes){this.children=nodes;},
    setAttribute(k,v){attrs[k]=v;},
    querySelector(){return this.children.find(node=>!node.disabled);},
    focus(){this.focused=true;}
  };
}
function fixture() {
  const state={activeMode:'storyboard',sessionReady:true,pending:false,attachmentPending:false,
    sessionByMode:{storyboard:{id:'chat-a'}},sessionDirty:{storyboard:false},studioStoryAccess:null,
    studioAccessIndex:[{id:'old-scene'}],sceneRead:{projectId:'open-project',sceneId:'open-scene'},
    modeMessages:{storyboard:[{role:'user',content:'Explicitly read historical context'}]},
    storyboardAttachments:{legacy:{content:'Original reference'}},
    studioWorkingDraft:{projects:{A:{concept:'Uncommitted draft'}}},
    sessionList:[]};
  const saved=[],nodes=new Map(),requests=[];
  const el=id=>{
    if(!nodes.has(id))nodes.set(id,element());
    return nodes.get(id);
  };
  const document={createElement:element};
  el('director-studio-project-menu').classList.add('hidden');
  const api=new Function('state','el','document','requestJson','syncModeUi','persistSession','window',
    section('  function setStudioProjectAssociation(', '  function grantStudioStoryAccess(')+
    section('  function historyDisplayTitle(', '  function showSessionFailure(')+
    'return {associateStudioProjectForAction,changeStudioProjectAssociation,openStudioProjectMenu,upsertSessionSummary,renderSessionHistory};'
  )(state,el,document,async url=>{
    requests.push(url);
    return {stories:[{id:'A',title:'Project A'},{id:'B',title:'Project B'}]};
  },()=>{},async mode=>{saved.push({mode,association:structuredClone(state.studioStoryAccess)});},
  {reportConsoleError:(_where,error)=>{throw error;}});
  return {state,api,saved,el,requests};
}
test('first action establishes the association; subsequent cross-Project actions preserve it',()=>{
  const {state,api}=fixture();
  assert.equal(api.associateStudioProjectForAction('A','Project A'),true);
  assert.deepEqual(state.studioStoryAccess,{storyId:'A',label:'Project A'});
  assert.equal(api.associateStudioProjectForAction('B','Project B'),false);
  assert.deepEqual(state.studioStoryAccess,{storyId:'A',label:'Project A'});
  assert.equal(api.associateStudioProjectForAction('A','Renamed A'),true);
  assert.deepEqual(state.studioStoryAccess,{storyId:'A',label:'Renamed A'});
  assert.equal(state.sessionDirty.storyboard,true);
});
test('header dropdown lists saved Projects and changes or clears only conversation association',async()=>{
  const {state,api,saved,el,requests}=fixture();
  api.associateStudioProjectForAction('A','Project A');
  const untouched=structuredClone({sceneRead:state.sceneRead,messages:state.modeMessages,
    attachments:state.storyboardAttachments,workingDraft:state.studioWorkingDraft});
  await api.openStudioProjectMenu();
  assert.deepEqual(requests,['/fs/storyboard']);
  const menu=el('director-studio-project-menu');
  assert.deepEqual(menu.children.map(node=>node.textContent),['No associated Project','Project A','Project B']);
  assert.equal(menu.children[1].attrs['aria-pressed'],'true');
  menu.children[2].onclick();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1),{mode:'storyboard',association:{storyId:'B',label:'Project B'}});
  assert.equal(menu.classList.contains('hidden'),true);
  await api.openStudioProjectMenu();
  menu.children[0].onclick();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1),{mode:'storyboard',association:null});
  assert.deepEqual({sceneRead:state.sceneRead,messages:state.modeMessages,
    attachments:state.storyboardAttachments,workingDraft:state.studioWorkingDraft},untouched);
  assert.equal(api.associateStudioProjectForAction('A','Project A'),true);
});
test('History emphasizes the associated Project, retains the conversation title and filters by both',()=>{
  const {state,api,el}=fixture();
  api.upsertSessionSummary({id:'chat-a',mode:'storyboard',title:'The final shot',storyAccess:{storyId:'A',label:'Project A'},
    createdAt:'2026-12-31T00:00:00Z',updatedAt:'2026-12-31T00:00:00Z',revision:1});
  const list=el('director-chat-history-list');
  const card=list.children[0].children[0];
  assert.equal(card.children[0].tag,'strong');
  assert.equal(card.children[0].textContent,'Project A');
  assert.equal(card.children[1].textContent,'The final shot');
  for(const query of ['project a','final shot']){
    el('director-chat-history-search').value=query;
    api.renderSessionHistory();
    assert.equal(list.children[0].children[0].children[0].textContent,'Project A');
  }
  assert.match(html,/id="director-studio-project-toggle"[^>]*aria-controls="director-studio-project-menu"/);
  assert.equal(state.sessionList[0].title,'The final shot');
});

test('the Project-specific discussion entry links without appending or reading context',async()=>{
  const {state}=fixture();
  state.open=true;
  state.sessionLoadPromise=Promise.resolve();
  const messages=structuredClone(state.modeMessages.storyboard);
  const saves=[];
  const window={getStudioDirectorNavigation:()=>({projectId:'A',projectTitle:'Project A'})};
  new Function('window','state','el','setOpen','syncModeUi','persistSession',
    'var studioComposerMode;'+
    section('  function setStudioProjectAssociation(', '  function closeStudioProjectMenu(')+
    section('  window.openStoryboardAssistant = function', '  window.openStudioDirectorRevision = function')
  )(window,state,()=>({classList:{add(){}}}),async()=>{},()=>{},async mode=>saves.push(mode));
  await window.openStoryboardAssistant();
  assert.deepEqual(state.studioStoryAccess,{storyId:'A',label:'Project A'});
  assert.deepEqual(saves,['storyboard']);
  assert.deepEqual(state.modeMessages.storyboard,messages);
  window.getStudioDirectorNavigation=()=>({projectId:'B',projectTitle:'Project B'});
  await window.openStoryboardAssistant();
  assert.equal(state.studioStoryAccess.storyId,'A');
  assert.equal(saves.length,1);
});
