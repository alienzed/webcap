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

test('Discuss Project resumes the selected Project, fills missing summaries and saves context outside messages',async()=>{
  const {state}=fixture();
  state.open=true;
  state.modelId='director-model';
  state.sessionLoadPromise=Promise.resolve();
  state.studioStoryAccess={storyId:'A',label:'Project A'};
  const messages=[{role:'user',content:'Existing Project B conversation'},{role:'assistant',content:'Earlier answer'}];
  const calls=[], saves=[], errors=[], status=[];
  const context={project:{title:'Project B',concept:'Concept',style:'Style',invariants:[]},savedAt:'t1',
    scenes:[{id:'cached',number:1,title:'Cached',durationSeconds:12,hasPrompt:true,summary:'A cached summary'},
      {id:'missing',number:2,title:'Missing',durationSeconds:10,hasPrompt:true,summary:null},
      {id:'failed',number:3,title:'Failed',durationSeconds:8,hasPrompt:true,summary:null},
      {id:'blank',number:4,title:'Blank',durationSeconds:6,hasPrompt:false,summary:null}]};
  const window={getStudioDirectorNavigation:()=>({projectId:'B',projectTitle:'Project B'}),
    flushStudioDirectorStoryEdits:async id=>calls.push(['flush',id]),
    reportConsoleError:(where,error)=>errors.push([where,error.message])};
  const requestJson=async (url,options)=>{
    calls.push([url,options && JSON.parse(options.body)]);
    if(url==='/fs/director/chats') return {chat:{id:'chat-b',messages,storyAccess:{storyId:'B',label:'Project B'}}};
    if(url==='/fs/storyboard/discussion?storyId=B') return structuredClone(context);
    const {sceneId}=JSON.parse(options.body);
    if(sceneId==='failed') return {job:{jobId:'failed-job'}};
    assert.equal(sceneId,'missing');
    return {job:{jobId:'summary-job'}};
  };
  const restoreSession=chat=>{
    state.sessionByMode.storyboard=chat;
    state.modeMessages.storyboard=structuredClone(chat.messages);
    state.studioStoryAccess=chat.storyAccess;
    state.storyboardAttachments={legacy:{content:'Old reference'},'discuss-project:B':{content:'Old snapshot'}};
  };
  const waitForJob=async job=>{
    if(job.jobId==='failed-job')throw new Error('Model failed');
    context.scenes[1].summary='New concise summary';
  };
  new Function('window','state','el','setOpen','syncModeUi','persistSession','syncControls','studioActionStatus',
    'flushSessionSave','requestJson','restoreSession','startProgress','finishProgress','trackTransientLlmJob',
    'renderProgress','waitForJob',
    'var studioComposerMode, studioRevisionRunning=false;'+
    section('  function setStudioProjectAssociation(', '  function closeStudioProjectMenu(')+
    section('  window.openStoryboardAssistant = async function', '  window.openStudioDirectorRevision = function')
  )(window,state,()=>({classList:{add(){}},focus(){}}),async()=>{},()=>{},
    async mode=>saves.push({mode,attachments:structuredClone(state.storyboardAttachments),messages:structuredClone(state.modeMessages.storyboard)}),
    ()=>{},(...args)=>status.push(args),async()=>calls.push(['flush-chat']),requestJson,restoreSession,()=>{},()=>{},()=>{},()=>{},waitForJob);
  await window.openStoryboardAssistant();
  assert.equal(state.sessionByMode.storyboard.id,'chat-b');
  assert.equal(state.studioStoryAccess.storyId,'B');
  assert.deepEqual(state.modeMessages.storyboard,messages);
  assert.deepEqual(calls.slice(0,3),[['flush-chat'],['flush','B'],['/fs/director/chats',{mode:'storyboard',projectId:'B'}]]);
  assert.deepEqual(calls.filter(c=>c[0]==='/fs/storyboard/director').map(c=>c[1].sceneId),['missing','failed']);
  assert.equal(calls.filter(c=>c[0]==='/fs/storyboard/discussion?storyId=B').length,2);
  assert.equal(saves.length,1);
  assert.deepEqual(saves[0].messages,messages);
  const attachment=saves[0].attachments['discuss-project:B'];
  assert.equal(attachment.messageIndex,2);
  assert.equal(saves[0].attachments.legacy.content,'Old reference');
  const snapshot=JSON.parse(attachment.content);
  assert.deepEqual(snapshot.scenes.map(s=>s.summary),['A cached summary','New concise summary',null,null]);
  assert.equal(snapshot.scenes[2].summaryStatus,'Unavailable');
  assert.equal(snapshot.scenes[3].summaryStatus,'No saved prompt');
  assert.ok(!('id' in snapshot.scenes[0])&&!('prompt' in snapshot.scenes[0]));
  assert.deepEqual(errors,[['Discuss Project — Scene 3','Model failed']]);
  assert.match(status.at(-1)[0],/2\/3 Scene summaries.*1 unavailable/);
  assert.equal(state.pending,false);
});

test('Discuss attachment enters the model request at its capture position without changing history',async()=>{
  const attachment={messageIndex:2,content:JSON.stringify({project:{title:'Project B'},scenes:[{number:1,summary:'Compact scene'}]})};
  const state={studioProfile:'classic',storyboardAttachments:{'discuss-project:B':attachment,legacy:{content:'Legacy snapshot'}}};
  const maker=new Function('state','requestJson',
    section('  function studioDirectorRequestMessages(', '  function studioDirectorChatRequestMessages(')+
    'return studioDirectorRequestMessages;')(state,async()=>({system:'Guidance'}));
  const history=[{role:'user',content:'Old question'},{role:'assistant',content:'Answer'},{role:'user',content:'New question'}];
  const original=structuredClone(history);
  const outbound=await maker(history,false,false);
  assert.deepEqual(history,original);
  assert.equal(outbound.length,5);
  assert.equal(outbound[3].projectId,'B');
  assert.match(outbound[3].content,/DISCUSS PROJECT SNAPSHOT.*\n.*Compact scene/);
  assert.deepEqual(outbound[4],history[2]);
  assert.doesNotMatch(JSON.stringify(outbound),/Legacy snapshot/);
});
