const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const base = path.join(__dirname, '..');
const chat = fs.readFileSync(path.join(base,'tool/js/director_chat.js'),'utf8');
const rail = fs.readFileSync(path.join(base,'tool/js/studio_director_workbench.js'),'utf8');
const html = fs.readFileSync(path.join(base,'tool/tool.html'),'utf8');
const css = fs.readFileSync(path.join(base,'tool/css/workspace_shell.css'),'utf8');

function section(text,start,end) {
  const a=text.indexOf(start), b=text.indexOf(end,a+start.length);
  assert.ok(a>=0 && b>a, 'Missing source section: '+start);
  return text.slice(a,b);
}

test('Chat and Director mode initialization use controls present in the app shell', () => {
  const nodes = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), match => [match[1], {
    classList:{toggle(){},add(){},remove(){}},
    setAttribute(){},querySelector(){return {textContent:''};},textContent:'',children:[]
  }]));
  const scope = vm.createContext({
    el:id=>nodes.get(id) || null,
    state:{activeMode:'chat',open:false,storyboardAttachments:{},workshop:null},
    document:{querySelector:()=>nodes.get('storyboard-workspace')},
    window:{studioDirectorWorkbench:{updateWorkingWrite(){}}},
    studioDirectorSelectedScene:()=>null,studioRevisionActive:()=>false,
    availableModes:()=>[],activeContextMode:()=>null,modeAvailable:()=>true,
    persistentMode:()=>true,studioWorkingStoryLabel:()=>'Test Project',
    storyboardContextPresets:()=>[],currentMessages:()=>[],syncStudioRevisionUi(){},renderStoryboardAttachmentViewer(){},
    renderStudioStoryAccess(){},renderStudioOperations(){},renderMessages(){},syncControls(){},syncTaskConversationSurface(){},syncPinnedUi(){}
  });
  vm.runInContext(section(chat,'  function syncModeUi() {',
    '  function studioWorkspaceVisible() {'),scope);
  for (const [mode, title] of [['chat','Assistant'],['storyboard','Test Project']]) {
    scope.state.activeMode = mode;
    scope.syncModeUi();
    assert.equal(nodes.get('director-chat-title').textContent,title);
  }
});

test('changing Write operation reloads saved Scene choices after a reviewed insertion', async () => {
  const handler = section(rail,"    el('studio-dw-write-operation').onchange=function () {",
    "    el('studio-dw-scene-mode').onchange=function () {");
  const refresh = section(rail,'  function refreshWrite() {','  function toggle(which) {');
  const elements = {
    'studio-dw-write-operation':{value:'scene-write'},
    'studio-dw-write-project':{value:'project-1'}
  };
  const saved = {id:'project-1',sceneOrder:['new-scene'],scenes:{'new-scene':{title:'New Scene'}}};
  let rendered = {id:'project-1',sceneOrder:[],scenes:{}};
  let scopeUpdates = 0;
  const scope = vm.createContext({
    el:id=>elements[id], writeOperationChosen:false,
    refreshProjects:async()=>{},
    updateScope:()=>scopeUpdates++,
    loadStory:async id=>{assert.equal(id,saved.id);return saved;},
    renderWriteStory:story=>{rendered=story;},
    setOperation:()=>{assert.deepEqual(rendered.sceneOrder,['new-scene']);},
    status:message=>assert.fail(message)
  });
  vm.runInContext(refresh+handler,scope);
  await elements['studio-dw-write-operation'].onchange();
  assert.equal(rendered,saved);
  assert.equal(scope.writeOperationChosen,true);
  assert.equal(scopeUpdates,2,'render the scope before and after refreshing Projects');
});

test('Studio-specific Undo controls have been replaced by the shared textarea navigator', () => {
  assert.doesNotMatch(html,/id="studio-dw-undo"|id="studio-dw-undo-button"/);
  assert.doesNotMatch(rail,/studioDirectorBridge\.undoBrief\(\)|setUndo: function/);
  assert.doesNotMatch(chat,/undoBrief: function|studioBriefUndo/);
  assert.match(html,/\/static\/js\/textarea_revisions\.js/);
  assert.match(rail,/resetConversation: function/);
});

test('manual Read and Write remain available through the on-demand Studio Actions toolbox', () => {
  for(const id of ['studio-dw-open-tools','studio-dw-read','studio-dw-write','studio-dw-close-actions'])
    assert.match(html,new RegExp('id="'+id+'"'));
  assert.doesNotMatch(html,/id="studio-dw-open-actions"/);
  assert.match(css,/@container \(max-width:1000px\)/);
  assert.match(css,/\.studio-actions-open \.director-chat-sidebar \{display:flex;/);
  assert.match(css,/\.director-chat-sidebar \{display:none;/);
  assert.match(html,/id="director-studio-actions-toggle"/);
  assert.match(html,/data-studio-tool="read"/);
  assert.match(html,/data-studio-tool="scene"/);
  assert.match(html,/data-studio-tool="project"/);
  assert.match(rail,/function openDirectAction\(which\)/);
  assert.match(rail,/openDirectAction\(lastQuickAction\)/);
  assert.match(rail,/\? toggle\(which\) : Promise\.resolve\(\)/);
});

test('operational errors preserve Console detail without reopening dismissed actions',()=>{
  const nodes={},classes=new Set(),logs=[];
  const el=id=>nodes[id] ||= {dataset:{},attrs:{},classList:{toggle(){},add:x=>classes.add(x)},setAttribute(k,v){this.attrs[k]=v;}};
  const scope=vm.createContext({el,window:{reportConsoleError:(label,error)=>logs.push(error.message),reportConsoleInfo:()=>{}}});
  vm.runInContext(section(rail,'  function status(message, error, showSuccess) {','  function option('),scope);
  scope.status('Draft failed: exact backend error',true);
  assert.equal(classes.has('studio-actions-open'),false);
  assert.equal(el('studio-dw-open-tools').attrs['aria-expanded'],undefined);
  assert.equal(el('studio-dw-status').textContent,'Draft failed: exact backend error');
  assert.deepEqual(logs,['Draft failed: exact backend error']);
  scope.status('Saved Scene 1',false,true);
  assert.equal(el('studio-dw-status').textContent,'Saved Scene 1');
});

test('Write opens the explicit operation picker without launching a model request',()=>{
  const nodes={};
  function node(id) {
    const classes=new Set();
    return nodes[id] ||= {attrs:{},dataset:{},classList:{add:x=>classes.add(x),remove:x=>classes.delete(x),contains:x=>classes.has(x),toggle(x,on){if(on)classes.add(x);else classes.delete(x);}},
      setAttribute(k,v){this.attrs[k]=v;},focus(){this.focused=true;},click(){this.onclick();},
      querySelectorAll(){return [];},contains(){return false;}};
  }
  let selected=0, availability=0;
  node('studio-dw-write-panel').classList.add('hidden');
  node('director-studio-action-launcher').classList.add('hidden');
  const a=rail.indexOf('    function openDirectAction(which) {');
  const b=rail.indexOf("    rail.addEventListener('keydown'",a);
  let feedbackCleared=0;
  const scope=vm.createContext({el:node,status:()=>feedbackCleared++,document:{addEventListener(){}},lastQuickAction:'write',updateScope(){},showConversationWrite(){availability++;},refreshWrite:async()=>{selected++;}});
  vm.runInContext(section(rail,'  function toggle(which) {','  function parseProposal(raw) {')+rail.slice(a,b),scope);
  node('studio-dw-write').onclick=()=>scope.toggle('write');
  node('studio-dw-open-tools').click();
  assert.equal(selected,1,'opening Write populates the explicit operation selector');
  assert.ok(availability>=1);
  assert.equal(node('studio-dw-open-tools').attrs['aria-expanded'],'true');
  assert.equal(node('director-chat-drawer').classList.contains('studio-actions-open'),true);
  node('studio-dw-open-tools').click();
  assert.equal(node('studio-dw-open-tools').attrs['aria-expanded'],'false');
  assert.equal(node('director-chat-drawer').classList.contains('studio-actions-open'),false);
  assert.equal(node('studio-dw-open-tools').focused,true);
  node('studio-dw-open-tools').click();
  assert.equal(selected,1,'reopening Write reuses the visible picker without starting a model');
  assert.ok(feedbackCleared>0,'opening an action clears old success feedback');
});

test('Read remains explicitly accessible from Actions with a header snapshot indicator',()=>{
  assert.doesNotMatch(html,/director-studio-contextbar|director-chat-context-approve/);
  assert.doesNotMatch(rail,/director-chat-context-approve/);
  assert.doesNotMatch(chat,/director-chat-context-approve|director-studio-context-note|studioApprovedRead/);
  assert.match(html,/id="director-studio-read-indicator"/);
  assert.match(html,/data-studio-tool="read">Read Project/);
  assert.match(rail,/if \(tool === 'read'\) return openDirectAction\('read'\)/);
  assert.match(chat,/readIndicator\.classList\.toggle\('has-read', hasRead\)/);
  assert.match(chat,/readIndicator\.setAttribute\('aria-label', readStatus\)/);
});

test('Read preview and persisted chat use the same validated serializer', () => {
  const body=section(rail,'  function readPayload(story, keys) {','  function updateReadSelection() {');
  const scope={projectFields:['title','concept','style','invariants'],storyName:story=>story.title};
  vm.createContext(scope);
  vm.runInContext(body,scope);
  const story={id:'p1',title:'The Interview',updatedAt:'now',concept:'A specific premise',
    scenes:{s1:{title:'Question',summary:'Tense dialogue',prompt:'Close-up'}},sceneOrder:['s1']};
  const result=scope.readPayload(story,['project.concept','scene:s1:prompt']);
  assert.equal(result.project.concept,'A specific premise');
  assert.equal(result.scenes.length,1);
  assert.equal(result.scenes[0].number,1);
  assert.equal(result.scenes[0].prompt,'Close-up');
  assert.doesNotMatch(JSON.stringify(result),/scene:s1|projectId|project\.concept/);
  assert.throws(()=>scope.readPayload(story,['scene:missing:prompt']),/not in this Project/);
  assert.match(rail,/readPayload\(story, keys\)/);
  assert.match(rail,/studioDirectorBridge\.appendReadSnapshot\(payload, readConversationId, story.id\)/);
  assert.match(html,/id="studio-dw-read" type="button"/);
  assert.match(html,/Read into conversation<\/button>/);
  assert.doesNotMatch(html,/id="studio-dw-read-clear"/);
});

test('Read receipt reflects confirmed persistence rather than model acknowledgment',()=>{
  const append=section(chat,'    appendReadSnapshot: function (payload, conversationId, projectId) {',
    '    selectWriteProject: function (');
  assert.match(append,/renderMessages\(\)/);
  assert.match(append,/return persistSession\('storyboard'\)/);
  assert.doesNotMatch(append,/sendMessage\(\)|requestJson\(/);
  assert.doesNotMatch(chat,/pendingReadAck/);
  assert.match(rail,/setReadStatus:function\(state,detail\)/);
});

test('Select entire Project reuses Read selection and shows size without rejecting it',()=>{
  assert.match(html,/id="studio-dw-read-all"/);
  assert.match(rail,/function selectEntireReadProject\(\)/);
  assert.match(rail,/toggle\.groupPaths\.forEach/);
  assert.match(rail,/updateReadSelection\(\)/);
  assert.match(rail,/bytes\.toLocaleString\(\)/);
  assert.doesNotMatch(rail,/length > 48000/);
  assert.match(rail,/readPayload\(story, keys\)/);
});

test('Transient model discovery error preserves selected model',()=>{
  const load=section(chat,'  function loadModels() {','  function studioAttachedStoryId() {');
  assert.match(load,/selectDirectorModelOption\(select, state\.modelId\)/);
  assert.doesNotMatch(load,/\.catch\(function \(err\) \{\s*state\.modelsLoaded = true;\s*state\.modelId = ''/);
});

test('New chat and loaded session reset stale design selections without changing saved creative data',()=>{
  assert.match(chat,/window\.studioDirectorWorkbench\.resetConversation\(\)/);
  assert.match(rail,/writeOperationChosen = false/);
  const reset=section(rail,'    resetConversation: function () {','  function bind() {');
  assert.doesNotMatch(reset,/localStorage/);
});


test('Write availability shows authored material and no automatic manual task',()=>{
  assert.match(rail,/function showConversationWrite\(\)/);
  assert.match(rail,/studio-dw-write-ready/);
  assert.match(rail,/pendingCreativeAction/);
  assert.match(rail,/authoredFields:action\.authoredFields/);
});
test('Studio History and new conversation remain accessible in the header', () => {
  assert.match(html,/id="director-chat-history-toggle"[^>]*aria-label="Conversation history"/);
  assert.match(html,/id="director-chat-clear"[^>]*aria-label="New conversation"/);
  assert.match(css,/studio-director \.studio-director-breadcrumb \{display:none;/);
  assert.doesNotMatch(html,/data-studio-tool="history"|data-studio-tool="new-chat"/);
  assert.match(css,/not\(\.studio-revision-mode\) #director-chat-clear \{width:36px/);
  assert.doesNotMatch(rail,/menu\.querySelector\('\[data-studio-tool="history"\]'\)/);
  assert.match(rail,/function showConversationWrite\(\)/);
  assert.doesNotMatch(section(rail,'  function toggle(which) {','  function parseProposal(raw) {'),
    /seedManualSceneInstruction\(\)/);
});


test('conversation Scene targets support Select all and Deselect all without guessing', () => {
  assert.match(html,/id="studio-dw-scenes-select-all"/);
  assert.match(html,/id="studio-dw-scenes-select-none"/);
  assert.match(rail,/if \(Array\.isArray\(frozen\.chosenSceneIds\)\)/);
  const nodes = {
    'studio-dw-batch-scenes': {
      querySelectorAll:()=>[a,b,c]
    }
  };
  const a={value:'scene-a',checked:false};
  const b={value:'scene-b',checked:false};
  const c={value:'scene-c',checked:false};
  const scope=vm.createContext({el:id=>nodes[id],sceneSelectionManual:false,
    pendingCreativeAction:{kind:'write_scenes',awaitingScenes:true},showWriteContext(){}});
  vm.runInContext(section(rail,'  function selectWriteScenes(checked) {',
    '  function refreshRead() {'),scope);
  scope.selectWriteScenes(true);
  assert.deepEqual(Array.from(scope.pendingCreativeAction.chosenSceneIds),
    ['scene-a','scene-b','scene-c']);
  assert.equal([a,b,c].every(x=>x.checked),true);
  scope.selectWriteScenes(false);
  assert.deepEqual(Array.from(scope.pendingCreativeAction.chosenSceneIds),[]);
  assert.equal([a,b,c].some(x=>x.checked),false);
  assert.equal(scope.sceneSelectionManual,true);
});

test('restored conversation offers review only when saved raw output contains authored fields',()=>{
  assert.match(chat,/function studioRestoreAuthoredAction\(action, rawResponse\)/);
  assert.match(chat,/item\.completed \? null : studioRestoreAuthoredAction\(item,entry\.rawResponse\)/);
  assert.match(chat,/if \(proposal\) \{/);
  assert.match(chat,/studioStoredActions\(entry\)/,
    'restoration evaluates each independently authored deliverable');
  assert.match(rail,/sourceMessageIndex:messageIndex/);
});
test('conversation no longer manufactures Write actions and preserves History',()=>{
  const send=chat.slice(chat.indexOf('  function send('),chat.indexOf('  function jobRequest('));
  assert.doesNotMatch(send,/studioAuthoredWriteActions\(/);
  assert.doesNotMatch(send,/studioDirectorWorkbench\.presentAction\(/);
  assert.match(chat,/stored\.writeAction = message\.writeAction/);
  assert.match(chat,/recordApplied: function \(kind, story, selected\)/);
});

test('prepared Write derives exact target and fields deterministically from existing draft', () => {
  const state={studioWorkingDraft:{
    scenes:{'scene-2':{prompt:'Complete H3 prompt',durationSeconds:10}},
    projects:{'project-1':{style:'Warm and dim'}},
    newScene:{prompt:'New Scene prompt'},
    newProject:{concept:'New Project',style:'Soft light'},sourceRequest:''
  }};
  let target={projectId:'project-1',sceneId:'scene-2'};
  const context=vm.createContext({state,window:{
    getStudioDirectorNavigation:()=>target
  },studioAttachedStoryId:()=>''});
  const source=section(chat,'    preparedWrite: function () {',
    '    preparedSceneFields: function (sceneId) {');
  const prepared=vm.runInContext('({'+source+'})',context).preparedWrite;
  let result=prepared();
  assert.equal(result.kind,'scene');
  assert.equal(result.sceneId,'scene-2');
  assert.deepEqual(Array.from(result.fields),['prompt','durationSeconds']);
  target={projectId:'project-1',sceneId:''};
  result=prepared();
  assert.equal(result.kind,'project');
  assert.deepEqual(Array.from(result.fields),['style']);
  delete state.studioWorkingDraft.projects['project-1'];
  result=prepared();
  assert.equal(result.kind,'new-scene');
  delete state.studioWorkingDraft.newScene.prompt;
  result=prepared();
  assert.equal(result.kind,'new-project');
  state.studioWorkingDraft.newProject.style='';
  assert.equal(prepared(),null);
});

test('Studio Revision mode dispatches the existing Storyboard revision operation with explicit scope', async () => {
  const nodes=new Map();
  const el=id=>{
    if (!nodes.has(id)) nodes.set(id,{
      value:'',checked:false,focus(){},classList:{toggle(){}},textContent:'',
      dispatchEvent(){},readOnly:false,children:[],dataset:{},
      replaceChildren(...items){this.children=items;},
      appendChild(item){this.children.push(item);},
      querySelectorAll(selector){
        return selector==='input.director-studio-revision-scene'
          ? this.children.flatMap(label=>label.children||[])
            .filter(child=>child.className==='director-studio-revision-scene')
          : [];
      }
    });
    return nodes.get(id);
  };
  const document={
    createElement:()=>({
      children:[],type:'',checked:false,appendChild(child){this.children.push(child);},append(...children){this.children.push(...children);},
      addEventListener(){}
    }),
    createTextNode:text=>({textContent:text})
  };
  const calls=[];
  const scope=vm.createContext({
    el,document,state:{activeMode:'storyboard',modelId:'director-model'},
    window:{
      getStudioDirectorNavigation:()=>({projectId:'project-1',projectTitle:'Test',sceneOrder:['scene-a','scene-b']}),
      startStudioRevision:async options=>{calls.push(options);},
      storyboardRevisionPreset:key=>key==='continuity'?'Keep continuity':'',
      reportConsoleError:error=>{throw error;}
    },syncControls(){},setOpen(){}
  });
  vm.runInContext(section(chat,'  var studioComposerMode = \'conversation\';',
    '  function syncModeUi() {'),scope);
  scope.studioComposerMode='revision';
  el('director-studio-revision-preset').value='continuity';
  el('director-studio-revision-input').value='Correct continuity in both Scenes';
  el('director-studio-revision-fresh').checked=true;
  scope.runStudioRevision();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  assert.equal(calls[0].projectId,'project-1');
  assert.deepEqual(Array.from(calls[0].selectedSceneIds),['scene-a','scene-b']);
  assert.equal(calls[0].modelId,'director-model');
  assert.equal(calls[0].preset,'continuity');
  assert.equal(calls[0].generateFreshTakes,true);
  assert.equal(calls[0].instruction,'Keep continuity\n\nAdditional direction: Correct continuity in both Scenes');
  assert.equal(el('director-studio-revision-status').textContent,'Scene revision completed.');
  scope.studioComposerMode='revision'; // Reopen the ephemeral operation after the first run completes.
  el('director-studio-revision-preset').value='coherence';
  el('director-studio-revision-input').value='';
  scope.runStudioRevision();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,2,'coherence does not require a text instruction');
  assert.equal(calls[1].preset,'coherence');
  assert.equal(el('director-chat-input').value,'','revision has not changed the chat composer draft');
});

test('Studio Revise Scenes launcher uses the common Director composer', () => {
  const storyboard=fs.readFileSync(path.join(base,'tool/js/storyboard.js'),'utf8');
  assert.match(storyboard,/storyboard-director-tools-btn'\)\.onclick = function \(\) \{\s*window\.openStudioDirectorRevision\(\)/);
  assert.match(storyboard,/window\.startStudioRevision = function \(options\)/);
  assert.match(storyboard,/return reviseScenesWithOptions\(options\.instruction, options\.modelId/);
  assert.match(html,/id="director-studio-composer-mode-select"/);
  assert.match(html,/id="director-studio-revision-fresh"/);
});

test('Studio operation mode hides conversation without deleting history, and pin remains available',()=>{
  const header=html.split('<header class="director-chat-drawer-header">')[1].split('</header>',1)[0];
  assert.match(header,/id="director-studio-composer-mode-select"/);
  assert.match(header,/id="director-chat-pin"/);
  assert.match(css,/\.director-chat-drawer\.studio-director\.studio-revision-mode \.director-chat-messages/);
  assert.match(css,/\.app-frame\.director-chat-pinned\.studio-director-active > \.director-chat-drawer\.studio-director/);
  assert.match(chat,/drawer\.classList\.toggle\('studio-revision-mode', revision\)/);
  assert.match(html,/id="storyboard-open-director"[^>]*class="review-captions-btn"/);
  assert.match(chat,/if \(studio\) toggle\.focus\(\)/);
});

test('Scene plus menu anchors to its button and flips above the viewport edge', () => {
  const storyboard = fs.readFileSync(path.join(base, 'tool/js/storyboard.js'), 'utf8');
  const css = fs.readFileSync(path.join(base, 'tool/css/storyboard.css'), 'utf8');
  const position = section(storyboard,
    '  function positionSceneActionMenu(menu, pointer) {', '  var STORY_RAIL_ICONS =');
  const menu = {open:true, classList:{contains:name=>name === 'storyboard-add-scene'}};
  const popover = {offsetWidth:190, offsetHeight:100, style:{}};
  const anchor = {getBoundingClientRect:()=>({left:850,right:892,top:650,bottom:692})};
  menu.querySelector = selector => selector === 'summary' ? anchor :
    selector === '.storyboard-add-scene-menu' ? popover : null;
  const scope = vm.createContext({window:{innerWidth:1000,innerHeight:700}});
  vm.runInContext(position, scope);
  scope.positionSceneActionMenu(menu);
  assert.equal(popover.style.left, '702px');
  assert.equal(popover.style.top, '546px', 'menu flips above the plus button');
  assert.ok(css.includes('.storyboard-add-scene-menu {') && css.includes('position:fixed;'));
  assert.ok(storyboard.includes('positionSceneActionMenu(addDetails);'));
});

test('Write dismisses after confirmed Project or multi-Scene saves, not failed writes or a different selection', async () => {
  const drawerClasses = new Set(['studio-actions-open']);
  const panelClasses = new Set();
  let closed = 0, focused = 0, resolveWrite, rejectWrite;
  const elements = {
    'director-chat-drawer':{classList:{contains:key=>drawerClasses.has(key)}},
    'studio-dw-write-panel':{classList:{contains:key=>panelClasses.has(key)}},
    'studio-dw-write-operation':{value:'scene-write'},
    'studio-dw-write-project':{value:'project-1'},
    'studio-dw-close-actions':{click(){closed++;drawerClasses.delete('studio-actions-open');}},
    'director-chat-input':{focus(){focused++;}}
  };
  const scope = vm.createContext({el:id=>elements[id],
    writePrepare:()=>new Promise((resolve,reject)=>{resolveWrite=resolve;rejectWrite=reject;})});
  vm.runInContext(section(rail,'  function dismissWriteActions() {','  function prepareProjectCoherence('),scope);
  let pending = scope.submitWrite();
  assert.equal(closed,0,'leave setup open until persistence is confirmed');
  resolveWrite({saved:['Scene 1'],failed:['Scene 2']});
  await pending;
  assert.equal(closed,1);
  assert.equal(focused,1);
  for (const outcome of [{story:{id:'project-1'}},{saved:[]},null]) {
    drawerClasses.add('studio-actions-open');
    pending=scope.submitWrite();
    resolveWrite(outcome);
    await pending;
    assert.equal(drawerClasses.has('studio-actions-open'),!outcome?.story);
  }
  drawerClasses.add('studio-actions-open');
  pending=scope.submitWrite();
  rejectWrite(new Error('Save failed'));
  await pending;
  assert.equal(drawerClasses.has('studio-actions-open'),true);
  pending=scope.submitWrite();
  elements['studio-dw-write-project'].value='project-2';
  resolveWrite({story:{id:'project-1'}});
  await pending;
  assert.equal(drawerClasses.has('studio-actions-open'),true);
  panelClasses.add('hidden');
  scope.dismissWriteActions();
  assert.equal(drawerClasses.has('studio-actions-open'),true,'do not close Read');
  panelClasses.delete('hidden');
  scope.dismissWriteActions();
  assert.equal(drawerClasses.has('studio-actions-open'),false,'confirmed reviewed Apply returns to chat');
});

test('reviewed Apply dismisses Write setup only after closing the successfully saved review', () => {
  for (const id of ['studio-project-review','studio-brief-review','studio-scenes-review','studio-scene-draft-review']) {
    const source = id === 'studio-scenes-review' ? section(chat,'  function applyStudioScenes() {','  function showStudioSceneDraftReview() {') : chat;
    assert.ok(source.includes("el('"+id+"').close();\n"+(id === 'studio-scenes-review' ? '        ' : '      ')+"window.studioDirectorWorkbench.dismissWriteActions();"));
  }
  assert.match(rail,/el\('studio-dw-batch-review'\)\.close\(\);\s*dismissWriteActions\(\);/);
  assert.match(rail,/el\('studio-dw-scene-review'\)\.close\(\); proposedScene=null;\s*dismissWriteActions\(\);/);
});
