const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tool/js/test_generations.js'), 'utf8');

function load(context, names) {
  vm.createContext(context);
  for (const name of names) {
    const start = source.indexOf('  function ' + name + '(');
    const end = source.indexOf('\n  function ', start + 1);
    assert.ok(start >= 0 && end > start, name);
    vm.runInContext(source.slice(start, end), context);
  }
  return context;
}
const tick = () => new Promise(setImmediate);
const complete = session => ({session, status:'complete', modelId:'minimax_h3'});
const running = session => ({...complete(session), status:'running'});

function harness(initial = {}, names = []) {
  const requests = [], rendered = [], timers = [], errors = [];
  const classList = {add(){}, remove(){}, toggle(){}, contains(){return false;}};
  const context = {
    window:{epochInfoShowSession(){}}, state:{folder:'set-a'}, launchFolder:'set-a',
    openGeneration:1, sessionSelectionVersion:0, pendingSessionSelection:'',
    pollVersion:0, sessionsRefreshVersion:0, sessionsMutationVersion:0,
    prepared:{}, preparedContext:'set-a|minimax_h3', preparedFingerprint:'',
    pendingActivityCampaign:'', pendingActivitySession:'', queuedTestJobs:[], pollTimer:null,
    currentSession:'', currentSessionFolder:'', currentSessionModel:'', currentStatus:{},
    showSessionError:false, compareIndex:0, compareSelection:null,
    request(operation, criteria) {
      return new Promise((resolve,reject) => requests.push({operation, criteria, resolve, reject}));
    },
    pane:()=>({classList}), el:()=>({classList}), owningSetFolder:x=>x,
    isOpen:()=>true, currentTestModelId:()=>'minimax_h3',
    syncActiveRunControls(){}, refreshActivityButton(){}, refreshActivityButtonIfDue(){},
    refreshSessions:()=>Promise.resolve({sessions:[],jobs:[]}),
    refreshSessionsIfDue:()=>Promise.resolve(), reviewDialogOpen:()=>false,
    syncCandidatesButton(){}, renderStagedFiles(){}, syncPendingElapsed(){},
    syncVisibleSessionProgress(){}, renderStatus(status){context.currentStatus=status; rendered.push(status);},
    showError(err){errors.push(err);}, clearTimeout(){}, setTimeout(fn){timers.push(fn);return timers.length;},
    ...initial
  };
  load(context, ['openSession','selectSessionStatus','refreshSelectedStatus','pollStatus',
    'testStatusHasPendingWork','openPane',...names]);
  return {context, requests, rendered, timers, errors};
}

test('warm return with no selection does not fetch or select a default session', async () => {
  const {context:c, requests:r, errors} = harness();
  c.openPane();
  assert.ok(!r.some(x=>x.operation==='test_status'||x.operation==='test_open_session'));
  const open = c.openSession('history');
  r.find(x => x.operation === 'test_open_session').resolve(complete('history'));
  await open; await tick();
  assert.equal(c.currentSession,'history');
  assert.equal(c.currentStatus.session,'history');
  assert.deepEqual(errors,[]);
});

test('a delayed warm reload of an existing selection cannot replace an explicitly selected session',async()=>{
  const {context:c,requests:r}=harness({
    currentSession:'old',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',currentStatus:complete('old')
  });
  c.openPane();
  const reload=r.find(x=>x.operation==='test_open_session');
  const open=c.openSession('history');
  r.find(x=>x.criteria.session==='history').resolve(complete('history'));await open;
  reload.resolve({...complete('old'),results:[{mediaFile:'stale.mp4'}]});await tick();
  assert.equal(c.currentSession,'history');assert.equal(c.currentStatus.session,'history');
});

test('newer history click wins regardless of response order (including a late failure)', async () => {
  const {context:c, requests:r, errors} = harness();
  const first=c.openSession('first'), second=c.openSession('second');
  r[1].resolve(complete('second')); await second;
  r[0].resolve(complete('first')); await first;
  assert.equal(c.currentSession,'second');
  const third=c.openSession('third'), fourth=c.openSession('fourth');
  r[3].resolve(complete('fourth')); await fourth;
  r[2].reject(Error('stale')); await third;
  assert.equal(c.currentSession,'fourth');
  assert.deepEqual(errors,[]);
});

test('same-context warm refresh cannot replace an explicit selection already loading', async () => {
  const {context:c, requests:r} = harness({
    currentSession:'old',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',currentStatus:complete('old')
  });
  const click=c.openSession('new');
  c.openPane();
  assert.deepEqual(r.filter(x=>x.operation==='test_open_session').map(x=>x.criteria.session),['new']);
  r[0].resolve(complete('new')); await click;
  assert.equal(c.currentSession,'new');
});

test('nested running-session poll cannot replace a later historical preview', async () => {
  const {context:c, requests:r} = harness({
    currentSession:'running-A',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',currentStatus:running('running-A')
  });
  c.pollStatus(); r[0].resolve(running('running-B')); await tick();
  const click=c.openSession('history');
  r[2].resolve(complete('history')); await click;
  r[1].resolve(running('running-A')); await tick();
  assert.equal(c.currentSession,'history');
  assert.equal(c.currentStatus.session,'history');
});

test('an old nested poll failure cannot appear over another selected session', async()=>{
  const {context:c,requests:r,errors}=harness({
    currentSession:'running-A',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',currentStatus:running('running-A')
  });
  c.pollStatus();r[0].resolve(running('running-B'));await tick();
  const click=c.openSession('history');r[2].resolve(complete('history'));await click;
  r[1].reject(Error('old session unavailable'));await tick();
  assert.equal(c.currentStatus.session,'history');assert.deepEqual(errors,[]);
});

test('older poll cannot overwrite a newer poll or rearm a closed workspace', async () => {
  const {context:c,requests:r,timers} = harness({
    currentSession:'running-A',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',currentStatus:running('running-A')
  });
  c.pollStatus(); c.pollStatus();
  r[1].resolve({...running('running-A'),completed:2}); await tick();
  r[0].resolve({...running('running-A'),completed:1}); await tick();
  assert.equal(c.currentStatus.completed,2);
  assert.equal(timers.length,1);
  c.pollStatus(); c.openGeneration++;
  r[2].resolve({...running('running-A'),completed:3}); await tick();
  assert.equal(c.currentStatus.completed,2);
  assert.equal(timers.length,1);
});

test('unchanged selected snapshot does not render and another Set cannot receive an old selection', async () => {
  const {context:c,requests:r,rendered} = harness({currentSession:'same',currentStatus:complete('same')});
  c.refreshSelectedStatus(complete('same'));
  assert.equal(rendered.length,0);
  const click=c.openSession('old-set');
  c.launchFolder='set-b';
  r[0].resolve(complete('old-set')); await click;
  assert.equal(c.currentSession,'same');
  assert.equal(rendered.length,0);
});

test('stale history/queue lists cannot remove the current context’s rows', async () => {
  const snapshots=[];
  const {context:c,requests:r} = harness({renderSessions:(items,jobs)=>snapshots.push([items,jobs])}, ['refreshSessions']);
  const first=c.refreshSessions(), second=c.refreshSessions();
  r[2].resolve({sessions:[complete('new')]}); r[3].resolve({jobs:[]}); await second;
  r[0].resolve({sessions:[complete('old')]}); r[1].resolve({jobs:[]}); await first;
  assert.equal(snapshots.length,1);
  const third=c.refreshSessions(); c.openGeneration++;
  r[4].resolve({sessions:[]}); r[5].resolve({jobs:[]}); await third;
  assert.equal(snapshots.length,1);
});

test('live telemetry changes only the status; new evidence invokes the keyed preview renderer', () => {
  const previous={...running('live'),results:[{mediaFile:'one.mp4'}],candidateStartedAt:5,progress:10};
  const nodes={}, calls={results:0,vl:0,pending:0,progress:0};
  const c={currentStatus:previous,showSessionError:false,lastPublishedPreviewKey:'',
    testVlScope:s=>'set-a|'+String(s?.session||''),restoreTestVl(){},
    el:id=>nodes[id]||(nodes[id]={classList:{add(){},toggle(){}},textContent:''}),
    syncActiveRunControls(){},syncSessionSelection(){},statusText:()=>'',renderSessionMeta(){},
    syncVisibleSessionProgress(){calls.progress++;},renderResults(){calls.results++;},
    syncTestVlCards(){calls.vl++;},syncPendingElapsed(){calls.pending++;},
    window:{dispatchEvent(){}},CustomEvent:function(){}
  };
  load(c,['testResultsSnapshot','renderStatus','refreshSelectedStatus']);
  c.refreshSelectedStatus({...previous}); assert.equal(calls.progress,0);
  c.refreshSelectedStatus({...previous,progress:25});
  assert.deepEqual(calls,{results:0,vl:0,pending:0,progress:1});
  c.refreshSelectedStatus({...previous,progress:25,candidateStartedAt:8});
  assert.equal(calls.pending,1);
  c.refreshSelectedStatus({...previous,results:[...previous.results,{mediaFile:'two.mp4'}]});
  assert.equal(calls.results,1);assert.equal(calls.vl,1);
});

test('Compare holds the viewed pair when ranking or additions change adjacent pairs', () => {
  const a={mediaFile:'a'},b={mediaFile:'b'},x={mediaFile:'x'};
  const controls={previous:{},next:{},position:{}};
  const host={dataset:{compareKey:'s|a|b'},
    querySelector(sel){return sel.includes('stage')?{}:sel.includes('previous')?controls.previous:sel.includes('next')?controls.next:controls.position;},
    set innerHTML(_){assert.fail('unchanged comparison must not replace playing previews');}};
  const c={compareIndex:0,compareSelection:{session:'s',files:['a','b'],index:0},
    resultMediaFile:r=>r.mediaFile,sortedTestPreviewRows:items=>items.map(result=>({result})),
    testVlCandidateScores:()=>({}),el:()=>host};
  load(c,['comparePairs','compareNavigationPairs','renderCompare']);
  c.renderCompare({session:'s',results:[a,x,b]});
  assert.deepEqual(Array.from(c.compareSelection.files),['a','b']);
  assert.equal(controls.position.textContent,'1 / 3');
  c.renderCompare({session:'s',results:[x,a,b]});
  assert.equal(c.compareIndex,1);
  assert.deepEqual(Array.from(c.compareSelection.files),['a','b']);
  assert.equal(controls.position.textContent,'2 / 2');
});

test('Select All updates the existing checkboxes and both preview overlays without building rows', () => {
  const checkboxes=[{dataset:{candidateSelect:'a'},checked:true},{dataset:{candidateSelect:'b'},checked:false}];
  let master, grid=0,matrix=0;
  const c={prepared:{files:['a','b']},selectedCandidates:new Set(['a']),currentStatus:{},
    el:id=>id==='test-generations-master-select'?{addEventListener:(_,fn)=>master=fn}:{querySelectorAll:()=>checkboxes},
    syncCandidateMasterSelect(){},syncSweepControls(){},saveTestBenchState(){},syncActiveRunControls(){},
    syncMatrixCandidateSelection(){matrix++;},syncGridCandidateSelection(){grid++;}};
  vm.createContext(c);
  const a=source.indexOf("    el('test-generations-master-select').addEventListener('change'"),
    b=source.indexOf("    el('test-generations-files').onclick",a);
  assert.ok(a>=0&&b>a);vm.runInContext(source.slice(a,b),c);
  master();assert.ok(checkboxes.every(box=>box.checked));
  master();assert.ok(checkboxes.every(box=>!box.checked));
  assert.equal(grid,2);assert.equal(matrix,2);
});

test('candidate-list refresh retains the surviving row, weight field and base control', () => {
  const weight={value:'0.37'}, selected={checked:false};
  const metrics={querySelector:()=>null};
  const row={dataset:{stagedFile:'a',candidateRowKey:'null'},querySelector:selector=>selector.includes('candidate-select')?selected:metrics};
  let removed=false;
  const obsolete={dataset:{stagedFile:'b'},remove(){removed=true;}};
  const base={};
  const host={querySelectorAll:()=>[row,obsolete],querySelector:sel=>sel.includes('base-row')?base:null};
  const c={selectedCandidates:new Set(['a','b']),candidateStrengths:{a:0.37,b:0.5},defaultCandidateStrength:1,Set,
    el:()=>host,document:{createElement(){assert.fail('unchanged candidate or Base was rebuilt');}},
    stagedFileParts:name=>({fileName:name,label:name}),syncStagedSummary(){},syncCandidateMasterSelect(){},
    syncSweepControls(){},syncStagedCandidateScores(){},syncTestVlCandidateRows(){},syncGridCandidateSelection(){}};
  load(c,['syncCheckpointRating','renderStagedFiles']);
  c.renderStagedFiles({files:['a'],count:1});
  assert.equal(removed,true);assert.equal(selected.checked,true);
  assert.equal(weight.value,'0.37');assert.equal(c.candidateStrengths.a,0.37);
  assert.equal(c.candidateStrengths.b,undefined);
});
