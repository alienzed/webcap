const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const chat = fs.readFileSync(path.join(__dirname,'../tool/js/director_chat.js'),'utf8');
const workbench = fs.readFileSync(path.join(__dirname,'../tool/js/studio_director_workbench.js'),'utf8');
function part(source,start,end) {
  const a=source.indexOf(start),b=source.indexOf(end,a+start.length);
  assert.ok(a>=0 && b>a,start);
  return source.slice(a,b);
}

test('Overview Review leads with changed parts and retains the same editable nodes for other parts',()=>{
  const node=()=>({children:[],classList:{toggle(){}},
    appendChild(child){if(child.parent) child.parent.children.splice(child.parent.children.indexOf(child),1);this.children.push(child);child.parent=this;},
    insertBefore(child,before){if(child.parent) child.parent.children.splice(child.parent.children.indexOf(child),1);this.children.splice(this.children.indexOf(before),0,child);child.parent=this;},
    querySelector:()=>true});
  const parts=node(),other=node(),sections={};
  parts.appendChild(other);
  for(const name of ['title','concept','style','invariants']){
    const section={dataset:{changed:String(['concept','style'].includes(name))},value:name};
    sections[name]=section;parts.insertBefore(section,other);
  }
  const scope=vm.createContext({el:id=>id==='studio-brief-parts'?parts:id==='studio-brief-unchanged'?other:
    {closest:()=>sections[id.replace('studio-brief-','').replace('-state','')]}});
  vm.runInContext(part(chat,'  function groupStudioBriefReviewParts() {','  function prepareStudioBrief(options) {'),scope);
  scope.groupStudioBriefReviewParts();
  assert.deepEqual(parts.children,[sections.concept,sections.style,other]);
  assert.deepEqual(other.children,[sections.title,sections.invariants]);
  assert.equal(sections.title.value,'title');
  sections.invariants.dataset.changed='true';
  scope.groupStudioBriefReviewParts();
  assert.deepEqual(parts.children,[sections.concept,sections.style,sections.invariants,other]);
  assert.deepEqual(other.children,[sections.title]);
  assert.doesNotMatch(part(chat,'  function updateStudioBriefReviewSummary() {','  function groupStudioBriefReviewParts() {'),/groupStudioBriefReviewParts\(/,
    'typing and selection updates must not reparent focused editors');
});

test('editing retained Overview text includes the edit without requiring a second checkbox action',()=>{
  const elements={};
  for(const key of ['title','concept','style']){
    elements['studio-brief-'+key]={addEventListener(event,fn){this[event]=fn;}};
    elements['studio-brief-'+key+'-selected']={checked:false};
  }
  const code=part(chat,"    ['title','concept','style'].forEach(function (key) {","    ['input','change','click'].forEach");
  vm.runInContext(code,vm.createContext({el:id=>elements[id]}));
  elements['studio-brief-title'].input();
  assert.equal(elements['studio-brief-title-selected'].checked,true);
  assert.equal(elements['studio-brief-style-selected'].checked,false);
  elements['studio-brief-title-selected'].checked=false;
  assert.equal(elements['studio-brief-title-selected'].checked,false,'author can exclude the change explicitly');
});

test('Unpinned Studio Director auto-dismisses; pinned Director remains open',()=>{
  const handlers={};
  let modal={},closes=0;
  const scope=vm.createContext({state:{open:true,pinned:false},
    drawer:{contains:()=>false},toggle:{contains:()=>false},
    document:{querySelector:()=>modal,addEventListener:(name,fn)=>handlers[name]=fn},
    window:{addEventListener:(name,fn)=>handlers[name]=fn},setOpen:()=>closes++});
  vm.runInContext(part(chat,"    document.addEventListener('pointerdown', function (event) {\n      if (!state.open || state.pinned", "    window.addEventListener('beforeunload'"),scope);
  handlers.pointerdown({target:{}});
  handlers.keydown({key:'Escape'});
  assert.equal(closes,0,'modal click or Escape must leave Director open');
  modal=null;
  handlers.keydown({key:'Escape',defaultPrevented:true});
  assert.equal(closes,0,'an Escape already handled by an overlay keeps Director open');
  handlers.pointerdown({target:{}});
  handlers.keydown({key:'Escape'});
  assert.equal(closes,2,'ordinary dismissal remains available');
  scope.state.activeMode='storyboard';
  handlers.pointerdown({target:{}});
  handlers.keydown({key:'Escape'});
  assert.equal(closes,4,'unpinned Studio behaves like the floating Assistant');
  scope.state.pinned=true;
  handlers.pointerdown({target:{}});
  handlers.keydown({key:'Escape'});
  assert.equal(closes,4,'pinning keeps Studio Director open');
});

test('Project review summary follows edits and selection without changing either',()=>{
  const elements={};
  const before={title:'Last Light',concept:'A lamp glows.',style:'Blue dusk.',invariants:[{kind:'character',text:'Keeper',title:'Mara'}]};
  for (const key of ['title','concept','style','invariants']) {
    elements['studio-brief-'+key]={value:before[key]};
    elements['studio-brief-'+key+'-selected']={checked:key!=='title'};
    const section={dataset:{}};
    elements['studio-brief-'+key+'-state']={closest:()=>section};
  }
  elements['studio-brief-concept'].value='The keeper receives a reply.';
  elements['studio-brief-invariants'].querySelectorAll=()=>[
    {querySelectorAll:()=>[{value:'character'},{value:'Mara'},{value:'Keeper'}]}
  ];
  elements['studio-brief-summary']={};
  const scope=vm.createContext({state:{studioBriefProposal:{expected:before}},el:id=>elements[id],
    studioDirectorRenderDiff:()=>{}});
  vm.runInContext(part(chat,'  function updateStudioBriefReviewSummary() {','  function prepareStudioBrief(options) {'),scope);
  scope.updateStudioBriefReviewSummary();
  assert.match(elements['studio-brief-concept-state'].textContent,/Changed · selected/);
  assert.match(elements['studio-brief-title-state'].textContent,/Unchanged · not selected/);
  assert.match(elements['studio-brief-invariants-state'].textContent,/Unchanged/,'JSON key order is not a creative change');
  assert.equal(elements['studio-brief-summary'].textContent,'Selected: Concept · Visual / atmosphere · Invariants (1)');
  elements['studio-brief-style-selected'].checked=false;
  scope.updateStudioBriefReviewSummary();
  assert.equal(elements['studio-brief-summary'].textContent,'Selected: Concept · Invariants (1)');
  assert.equal(elements['studio-brief-concept'].value,'The keeper receives a reply.');
});

test('identical Invariants are not preselected because JSON properties arrived in another order',()=>{
  const checkbox={checked:true};
  const existing=[{kind:'character',text:'Keeper',title:'Mara'}];
  const reviewed=[{item:{kind:'character',title:'Mara',text:'Keeper'}}];
  const scope=vm.createContext({el:()=>checkbox,existing,reviewed,requested:null});
  const code=part(chat,"    el('studio-brief-invariants-selected').checked = (!requested","    el('studio-brief-invariants').replaceChildren();");
  vm.runInContext(code,scope);
  assert.equal(checkbox.checked,false);
  reviewed[0].item.text='An older keeper.';
  vm.runInContext(code,scope);
  assert.equal(checkbox.checked,true);
});

test('ordinary discussion stays conversational with no automatic structured drafts',()=>{
  assert.match(chat,/return studioDirectorRequestMessages\(messages, false, false\);/);
  assert.doesNotMatch(chat,/STUDIO CONVERSATION DELIVERY: Answer the author in the JSON reply field/);
  assert.doesNotMatch(chat,/These are drafts; WebCap decides where and whether to save them/);
});

test('compact Director replies keep the exact full text and leave General Chat alone',()=>{
  const code=part(chat,"      if (studioReply && visibleText.length > 2400) {",
    "      var card = studioMessageCard(message);");
  const node=()=>({children:[],addEventListener(){},append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;}});
  const message={role:'assistant',content:'A useful opening recommendation.\n\n'+('Complete creative details with "quotes" and line breaks.\n').repeat(60)};
  const body=node();
  const scope=vm.createContext({studioReply:true,visibleText:message.content,message,body,document:{createElement:node}});
  vm.runInContext(code,scope);
  assert.ok(body.children[0].textContent.length>1100,'creative prose gets a substantial preview');
  assert.equal(body.children[1].children[0].textContent,'Show more');
  assert.equal(body.children[1].children[1].textContent,message.content);
  const general=node();
  scope.body=general;
  scope.studioReply=false;
  vm.runInContext(code,scope);
  assert.equal(general.children.length,0);
});

test('Studio progress keeps real phases and throughput while technical routing remains inspectable',()=>{
  const nodes=new Map();
  const el=id=>{
    if(!nodes.has(id))nodes.set(id,{classList:{toggle(){}},dataset:{}});
    return nodes.get(id);
  };
  const state={activeMode:'storyboard',pending:true,jobId:'job',modelId:'remote-1::example/model',
    requestStartedAt:0,generationStartedAt:1000,lastGeneratedTokens:0,
    requestDiagnostic:{messageCount:3,contentChars:12000}};
  const scope=vm.createContext({el,state,performance:{now:()=>2000},
    activityForCurrentJob:activity=>activity,updateModelLoadProgress:()=> '4 GiB loaded',
    positiveNumber:Number,activeContextMode:()=>null,directorPhaseLabel:phase=>phase,
    formatElapsed:()=> '2s'});
  vm.runInContext(part(chat,'  function formatRequestDiagnostic(request) {','  function stopProgressPolling() {'),scope);
  scope.renderProgress({phase:'generating',model:state.modelId,slot:{generatedTokens:32}});
  assert.equal(el('director-chat-progress-phase').textContent,'Director · generating');
  assert.equal(el('director-chat-progress-detail').textContent,'32 tokens · 32.0 tok/s');
  assert.equal(el('director-chat-prompt-copy').textContent,'Inspect request');
  assert.match(el('director-chat-prompt-copy').title,/3 msgs · 12,000 chars/);
  assert.match(el('director-chat-prompt-copy').title,/remote-1::example\/model/);
  scope.renderProgress({phase:'queued',queuePosition:3});
  assert.equal(el('director-chat-progress-detail').textContent,'Queue #3');
  scope.renderProgress({phase:'loading_model',model:state.modelId});
  assert.equal(el('director-chat-progress-detail').textContent,'4 GiB loaded');
  state.activeMode='chat';
  scope.renderProgress({phase:'preparing',model:state.modelId});
  assert.equal(el('director-chat-progress-detail').textContent,state.modelId,'General Chat presentation is preserved');
});

test('Apply receipt names the actual scoped Scene fields and retains authoritative values',async()=>{
  const state={modeMessages:{storyboard:[]},sessionDirty:{},
    studioWorkingDraft:{projects:{},scenes:{},newProject:{},newScene:{},sourceRequest:''}};
  const scope=vm.createContext({state,markStudioReadinessOutdated(){},renderMessages(){},syncModeUi(){},el:()=>({classList:{add(){}}}),persistSession:async()=>{},
    window:{studioDirectorWorkbench:{markSavedFields(){},completeWriteAction(){return false;},updateWorkingWrite(){}}}});
  vm.runInContext(part(chat,'  function setStudioProjectAssociation(', '  function closeStudioProjectMenu('),scope);
  const bridge=vm.runInContext('({'+part(chat,'    recordApplied: function (kind, story, selected) {','    reviewCapture: function (capture, storyId) {')+'})',scope);
  await bridge.recordApplied('scene.update',{id:'project-1',title:'Project',updatedAt:'now'},
    {sceneId:'scene-1',savedFields:{prompt:'The reviewed prompt.'}});
  const message=state.modeMessages.storyboard[0].content;
  assert.match(message,/^Saved Project: H3 Prompt/);
  const saved=JSON.parse(message.split('[WEBCAP APPLIED FIELD VALUES]')[1].split('[END WEBCAP APPLY]')[0]);
  assert.deepEqual(Array.from(saved.fieldNames),['prompt']);
  assert.doesNotMatch(message,/The reviewed prompt\./);
});

test('editable revision comparison identifies retained, removed and added words without mutating sources',()=>{
  const before='A woman walks toward the sink, then brushes her teeth.';
  const after='A woman brushes her teeth.';
  const elements=[];
  const host={children:[],replaceChildren(){this.children=[];},appendChild(n){this.children.push(n);}};
  const scope=vm.createContext({document:{createElement:tag=>{
    const element={tag,textContent:''};elements.push(element);return element;
  }}});
  vm.runInContext(part(chat,'  function studioDirectorRenderDiff(host, before, after) {',
    '  window.studioDirectorRenderDiff = studioDirectorRenderDiff;'),scope);
  scope.studioDirectorRenderDiff(host,before,after);
  assert.ok(host.children.some(n=>n.tag==='del'),'comparison visibly marks removed text');
  assert.ok(!host.children.some(n=>n.tag==='ins'),'pure deletion does not invent inserted words');
  assert.ok(host.children.some(n=>n.tag==='del' && n.textContent.includes('walks')),'extra movement is visibly removed');
  assert.ok(host.children.some(n=>n.tag==='span' && n.textContent.includes('woman')),'unchanged text stays identifiable');
  assert.equal(before,'A woman walks toward the sink, then brushes her teeth.');
  assert.equal(after,'A woman brushes her teeth.');
  scope.studioDirectorRenderDiff(host,'Same text','Same text');
  assert.equal(host.textContent,'No text changes.');
});

test('field update indicators identify the saved Project, and clear after author edits',()=>{
  const controls={};
  for(const id of ['studio-dw-write','storyboard-story-title',
    'storyboard-story-concept','storyboard-story-style']){
    controls[id]={dataset:{},title:'',addEventListener(event,fn){this[event]=fn;}};
  }
  const logs=[];
  const scope=vm.createContext({
    el:id=>controls[id],activeTarget:()=>({storyId:'current-project'}),
    storyName:story=>story.title,window:{reportConsoleInfo:(source,message)=>logs.push(message)}
  });
  const code=part(workbench,'    markSavedFields:function(selected,story){',
    '    setReadStatus:function(state,detail){');
  const receiver=vm.runInContext('({'+code+'})',scope);
  receiver.markSavedFields({concept:'New concept'},{id:'different-project',title:'Other Project'});
  assert.equal(controls['storyboard-story-concept'].dataset.directorUpdated,undefined,
    'an update to another Project must not mark the open Concept as saved');
  assert.match(controls['studio-dw-write'].title,/Other Project/);
  receiver.markSavedFields({concept:'Current concept'},{id:'current-project',title:'Current Project'});
  assert.equal(controls['storyboard-story-concept'].dataset.directorUpdated,'true');
  assert.match(controls['storyboard-story-concept'].title,/Updated by Studio Director/);
  controls['storyboard-story-concept'].input();
  assert.equal(controls['storyboard-story-concept'].dataset.directorUpdated,undefined,
    'manual editing clears the recent Studio Director update indication');
  assert.ok(logs.some(line=>line.includes('Current Project')));
});

test('routine operation feedback does not leave a separate status card in the chat workbench',()=>{
  const status={classList:{hidden:false,toggle(name,flag){if(name==='hidden')this.hidden=flag;}},dataset:{},textContent:''};
  const messages=[];
  const scope=vm.createContext({state:{activeMode:'storyboard'},
    el:()=>status,window:{studioDirectorWorkbench:{setStatus:(text,error)=>messages.push([text,error])}}});
  vm.runInContext(part(chat,'  function studioActionStatus(message, error, showPartial) {',
    '  function parseStudioProjectDraft(raw) {'),scope);
  scope.studioActionStatus('Director acknowledged selected fields.',false);
  assert.equal(status.classList.hidden,true);
  assert.equal(status.textContent,'');
  assert.equal(messages.length,1);
  scope.studioActionStatus('Director read failed.',true);
  assert.equal(status.classList.hidden,false);
  assert.equal(status.textContent,'Director read failed.');
  scope.studioActionStatus('Project saved with one skipped Invariant.',false,true);
  assert.equal(status.classList.hidden,false);
  assert.equal(status.textContent,'Project saved with one skipped Invariant.');
});

test('field update indication clears when the Storyboard opens another Project',()=>{
  const elements={};
  const node=()=>({dataset:{},title:'',value:'',disabled:false,textContent:'',
    classList:{contains:()=>true}});
  for(const id of ['storyboard-story-title','storyboard-story-concept','storyboard-story-style',
    'studio-dw-current-brief','studio-dw-current-prompt','studio-dw-read-project',
    'studio-dw-write-project','studio-dw-write-operation','studio-dw-write-scope',
    'studio-dw-read-panel','studio-dw-write-panel','studio-dw-heading']) elements[id]=node();
  elements['storyboard-story-concept'].dataset.directorUpdated='true';
  elements['storyboard-story-concept'].dataset.directorUpdatedProject='project-a';
  elements['storyboard-story-concept'].title='Updated by Studio Director — Concept';
  const scope=vm.createContext({el:id=>elements[id],projects:[],lastReadSource:null,
    activeTarget:()=>({storyId:'project-b'}),window:{studioDirectorBridge:{isReady:()=>true}}});
  vm.runInContext(part(workbench,'  function updateScope() {','  function setOperation() {'),scope);
  scope.updateScope();
  assert.equal(elements['storyboard-story-concept'].dataset.directorUpdated,undefined);
  assert.equal(elements['storyboard-story-concept'].dataset.directorUpdatedProject,undefined);
  assert.equal(elements['storyboard-story-concept'].title,'');
  assert.match(fs.readFileSync(path.join(__dirname,'../tool/js/storyboard.js'),'utf8'),
    /window\.studioDirectorWorkbench\.updateContext\(\)/,
    'Storyboard refresh must invoke the existing Studio context sync');
});

test('Scene Intent stays in Project storage, not the active editor or save payload',()=>{
  const storyboard=require('node:fs').readFileSync(require('node:path').join(__dirname,'../tool/js/storyboard.js'),'utf8');
  assert.doesNotMatch(storyboard,/data-scene-field="summary"/);
  assert.doesNotMatch(storyboard,/summary: field\('summary'\)\.value/);
  assert.match(workbench,/var contextFields = \['title', 'prompt', 'durationSeconds'\]/);
});
test('Director reads Prompt even when a legacy Scene has no authored Prompt',()=>{
  const slice=part(workbench,'    sceneRead: function (story, sceneId) {','    applyScenePrompt: function (story, sceneId, prompt, extraChanges) {');
  const scope=vm.createContext({projectFields:['title','concept','style','invariants'],
    readPayload:(_story,keys)=>({fields:keys})});
  vm.runInContext('var bridge={'+slice+'};',scope);
  const story={sceneOrder:['ready','draft'],scenes:{
    ready:{title:'Full',summary:'Older idea',prompt:'Complete H3 Prompt'},
    draft:{title:'Outline',summary:'Initial plan',prompt:''}
  }};
  const ready=scope.bridge.sceneRead(story,'ready').keys;
  const draft=scope.bridge.sceneRead(story,'draft').keys;
  assert.ok(ready.includes('scene:ready:prompt'));
  assert.ok(!ready.includes('scene:ready:summary'));
  assert.ok(draft.includes('scene:draft:prompt'));
  assert.ok(!draft.includes('scene:draft:summary'));
});


test('ordinary Director conversation displays raw structured output instead of drafting Scenes',()=>{
  const scope=vm.createContext({});
  vm.runInContext(part(chat,'  function parseStudioChatResponse(raw) {',
    '  function storyboardRequestMessages('),scope);
  const raw=JSON.stringify({reply:'A useful idea',scenes:[{prompt:'Unexpected content'}]});
  const result=scope.parseStudioChatResponse(raw);
  assert.equal(result.reply,raw);
  assert.equal(result.scenes,null);
  assert.equal(result.action,null);
});

test('new-Scene authoring saves usable records and reports incomplete model material',()=>{
  const body=part(chat,'          var records = Array.isArray(fields.scenes) ? fields.scenes : [fields];',
    "          state.pending = true;\n          syncControls();\n          return requestJson('/fs/studio/director/scenes-draft'");
  const normalize=vm.runInNewContext('(function(fields,raw){' + body +
    'return {creations:creations,incomplete:incomplete};})');
  const single=normalize({scenes:[{title:'Only',prompt:'One complete H3 Scene',durationSeconds:8}]},'');
  assert.equal(single.creations.length,1);
  assert.equal(single.incomplete.length,0);
  const partial=normalize({scenes:[
    {title:'Complete',prompt:'H3 prompt',durationSeconds:8},
    {title:'Useful partial title',durationSeconds:8},
    null,
    {title:'',prompt:'',durationSeconds:undefined}
  ]},'');
  assert.equal(partial.creations.length,1);
  assert.equal(partial.incomplete.length,3);
  assert.match(partial.incomplete[0],/missing Prompt/);
  assert.equal(partial.creations[0].durationSeconds,8);
  assert.equal(normalize({prompt:'Legacy complete prompt',durationSeconds:12},'').creations.length,1,
    'existing callers with a single Scene object remain supported');
});


test('Scene creation presents authored results rather than scheduling from prose counts',()=>{
  const action=part(workbench,"        if (frozen.kind === 'create_scene') {",
    '        return loadStory(projectId).then(function (story) {');
  assert.match(action,/writeNewScene\(/);
  assert.match(action,/directSave:false/);
  assert.doesNotMatch(action,/How many new Scenes|sequenceCount|sequenceIndex|function create\(index\)/);
  assert.match(workbench,/studioDirectorBridge\.reviewAuthoredScenes\(\{/);
  assert.match(chat,/\x27studio_scenes_draft\x27, true/);
  assert.doesNotMatch(chat,/draft\.scenes\[0\]\.durationSeconds = requestedDuration/);
});

test('Write scope warns only when the selected existing Project differs from the conversation association',()=>{
  const elements={};
  const node=()=>({dataset:{},title:'',value:'',disabled:false,textContent:'',
    classList:{contains:()=>true}});
  for(const id of ['storyboard-story-title','storyboard-story-concept','storyboard-story-style',
    'studio-dw-write-project','studio-dw-write-operation','studio-dw-write-scope',
    'studio-dw-read-panel','studio-dw-write-panel','studio-dw-heading']) elements[id]=node();
  elements['studio-dw-write-panel'].classList.contains=()=>false;
  const state={studioStoryAccess:{storyId:'A',label:'Former A'}};
  const projectAssociation=new Function('state','return ({'+
    part(chat,'    projectAssociation: function () {','    preparedWrite: function () {')+
    '}).projectAssociation;')(state);
  const projects=[{id:'A',title:'Current A'},{id:'B',title:'Project B'}];
  const scope=vm.createContext({el:id=>elements[id],projects,
    activeTarget:()=>({storyId:'C'}),window:{studioDirectorBridge:{projectAssociation}}});
  vm.runInContext(part(workbench,'  function storyName(', '  function refreshProjects()')+
    part(workbench,'  function updateScope() {','  function manualSceneInstruction() {'),scope);
  const destination=elements['studio-dw-write-project'],operation=elements['studio-dw-write-operation'];
  const warning=elements['studio-dw-write-scope'];
  operation.value='project';
  destination.value='A';
  scope.updateScope();
  assert.equal(warning.textContent,'');
  destination.value='B';
  for(const op of ['project','scene-write']){
    operation.value=op;
    scope.updateScope();
    assert.equal(warning.textContent,'Different Project: conversation is linked to “Current A”, but Write will save to “Project B”.');
    assert.equal(destination.value,'B');
    assert.equal(state.studioStoryAccess.storyId,'A');
  }
  // Matching titles are not matching IDs, and the existing association is not navigation.
  projects[1].title='Current A';
  scope.updateScope();
  assert.match(warning.textContent,/Different Project/);
  operation.value='new-project';
  scope.updateScope();
  assert.equal(warning.textContent,'');
  operation.value='project';
  destination.value='';
  scope.updateScope();
  assert.equal(warning.textContent,'');
  destination.value='B';
  state.studioStoryAccess={storyId:'B',label:'Current A'};
  scope.updateScope();
  assert.equal(warning.textContent,'');
  state.studioStoryAccess=null;
  scope.updateScope();
  assert.equal(warning.textContent,'');
  state.studioStoryAccess={storyId:'A',label:'Current A'};
  scope.updateScope();
  assert.match(warning.textContent,/Different Project/);
  elements['studio-dw-write-panel'].classList.contains=()=>true;
  scope.updateScope();
  assert.equal(warning.textContent,'');
  assert.match(fs.readFileSync(path.join(__dirname,'../tool/tool.html'),'utf8'),
    /id="studio-dw-write-scope"[^>]*role="status"/);
});
