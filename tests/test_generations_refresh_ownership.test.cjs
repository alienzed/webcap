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
    showSessionError:false, compareIndex:0,
    request(operation, criteria) {
      return new Promise((resolve,reject) => requests.push({operation, criteria, resolve, reject}));
    },
    pane:()=>({classList}), el:()=>({classList}), owningSetFolder:x=>x,
    isOpen:()=>true, currentTestModelId:()=>'minimax_h3',
    syncActiveRunControls(){}, refreshActivityButton(){}, refreshActivityButtonIfDue(){},
    refreshSessions:()=>Promise.resolve({sessions:[],jobs:[]}),
    refreshSessionsIfDue:()=>Promise.resolve(), reviewDialogOpen:()=>false,
    syncCandidatesButton(){}, renderStagedFiles(){}, syncPendingElapsed(){}, syncTestVlCards(){},
    syncVisibleSessionProgress(){}, renderStatus(status){context.currentStatus=status; rendered.push(status);},
    showError(err){errors.push(err);}, clearTimeout(){}, setTimeout(fn){timers.push(fn);return timers.length;},
    ...initial
  };
  load(context, ['openSession','selectSessionStatus','pollStatus',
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

test('another Set cannot receive an old selection', async () => {
  const {context:c,requests:r,rendered} = harness({currentSession:'same',currentStatus:complete('same')});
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

test('deleting a selected session invalidates an outstanding request to reopen it', async () => {
  const {context:c,requests:r}=harness({
    currentSession:'old',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',
    currentStatus:complete('old'),prepared:null,renderSessions(){},forgetTrackedTestSessions(){}
  }, ['deleteSession']);
  const reopen=c.openSession('old'), remove=c.deleteSession('old');
  r[1].resolve({deleted:'old',sessions:[]}); await remove;
  r[0].resolve(complete('old')); await reopen;
  assert.equal(c.currentSession,'');
  assert.equal(c.currentStatus.status,'idle');
});

test('deleting the old session does not invalidate a pending click on a different session', async () => {
  const {context:c,requests:r}=harness({
    currentSession:'old',currentSessionFolder:'set-a',currentSessionModel:'minimax_h3',
    currentStatus:complete('old'),prepared:null,renderSessions(){},forgetTrackedTestSessions(){}
  }, ['deleteSession']);
  const click=c.openSession('new'), remove=c.deleteSession('old');
  r[1].resolve({deleted:'old',sessions:[complete('new')]}); await remove;
  r[0].resolve(complete('new')); await click;
  assert.equal(c.currentSession,'new');
  assert.equal(c.currentStatus.session,'new');
});

test('identical polls update live progress without rebuilding previews; new evidence renders', () => {
  const previous={...running('live'),results:[{mediaFile:'one.mp4'}],candidateStartedAt:5,progress:{value:10}};
  const nodes={}, calls={results:0,vl:0,progress:0};
  const c={currentStatus:previous,showSessionError:false,lastPublishedPreviewKey:'',
    testVlScope:s=>'set-a|'+String(s?.session||''),restoreTestVl(){},
    el:id=>nodes[id]||(nodes[id]={classList:{add(){},toggle(){}},textContent:''}),
    syncActiveRunControls(){},syncSessionSelection(){},statusText:()=>'',renderSessionMeta(){},
    syncVisibleSessionProgress(){calls.progress++;},renderResults(){calls.results++;},
    syncTestVlCards(){calls.vl++;},window:{dispatchEvent(){}},CustomEvent:function(){}
  };
  load(c,['previewEvidence','renderStatus']);
  c.renderStatus({...previous},true);
  c.renderStatus({...previous,progress:{value:25},comfyStatus:'executing'},true);
  assert.deepEqual(calls,{results:0,vl:0,progress:2});
  c.renderStatus({...previous,results:[...previous.results,{mediaFile:'two.mp4'}]},true);
  assert.deepEqual(calls,{results:1,vl:1,progress:3});
  c.renderStatus({...c.currentStatus,testVision:{byMedia:{'one.mp4':{text:'assessment'}}}},true);
  assert.equal(calls.vl,2);
  c.renderStatus({...c.currentStatus,status:'complete'},true);
  assert.equal(calls.results,3);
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
