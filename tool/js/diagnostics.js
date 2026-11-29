var diagnosticsActiveTab = 'health';
var diagnosticsLoadedConfig = null;
var diagnosticsAssessmentSelected = { director: new Set(), vision: new Set() };
var diagnosticsAssessmentCatalog = { directors: [], visions: [] };
var diagnosticsAssessmentRunId = '';
var diagnosticsAssessmentRunStatus = '';
var diagnosticsAssessmentStoppingId = '';
var diagnosticsAssessmentSort = { key: 'quality', descending: true };
var diagnosticsAssessmentExpanded = new Set();
var diagnosticsAssessmentReviewRefresh = 0;
var diagnosticsAssessmentRuntime = 'local';
var diagnosticsAssessmentPreviewKey = '';
var diagnosticsAssessmentPreviewVersion = 0;
var diagnosticsAssessmentPlanTotal = null;
var diagnosticsAssessmentLastMetricsRefresh = 0;
var diagnosticsAssessmentMetricsRequest = null;

function diagnosticsEl(id) {
  return document.getElementById(id);
}


// Measurements describe actual throughput, independent of whether model output
// passed validation. Never merge the two roles or imported/local host speeds.
function diagnosticsAssessmentMeasurement(runs, ref, visionRole) {
  var localNative = [], localEffective = [], importedNative = [], importedEffective = [];
  (runs || []).forEach(function (run) {
    var probes = (run.models || {})[ref] || {};
    Object.keys(probes).forEach(function (kind) {
      var isVision = kind === 'vision_open' || kind === 'vision_group_aware' ||
        kind.indexOf('vision:') === 0;
      if (isVision !== visionRole || kind === 'vision_model_error') return;
      var probe = probes[kind], imported = !!run.importedFrom;
      (probe.generationSpeedSamples || []).forEach(function (rate) {
        if (Number(rate) > 0) (imported ? importedNative : localNative).push(Number(rate));
      });
      (probe.throughputSamples || []).forEach(function (rate) {
        if (Number(rate) > 0) (imported ? importedEffective : localEffective).push(Number(rate));
      });
    });
  });
  var samples = localNative.length ? localNative : localEffective.length ? localEffective :
    importedNative.length ? importedNative : importedEffective;
  if (!samples.length) return null;
  samples.sort(function(a,b){return a-b;});
  var mid = Math.floor(samples.length/2);
  var rate = samples.length%2 ? samples[mid] : (samples[mid-1]+samples[mid])/2;
  return {rate:rate, imported:!localNative.length&&!localEffective.length,
    native:!!(localNative.length||(!localEffective.length&&importedNative.length)),
    count:samples.length};
}

function diagnosticsAssessmentApplyMeasurements(row, runs) {
  var ref=row.dataset.assessmentModel;
  var role=row.dataset.assessmentRole;
  [['director',false],['vision',true]].forEach(function (item) {
    var cell=row.querySelector('[data-assessment-' + item[0] + '-speed]');
    var supported=role===item[0]||role==='both';
    var value=supported ? diagnosticsAssessmentMeasurement(runs,ref,item[1]) : null;
    cell.textContent=value ? (value.native?'':'≈')+value.rate.toFixed(1)+(value.imported?'*':'') : '—';
    cell.title=value
      ? (value.native?'Native generation':'Effective including overhead')+
        ' tok/s · median of '+value.count+' recorded observations · '+
        (value.imported?'imported source hardware (not comparable locally)':'this machine')+
        ' · independent of validation outcome'
      : (supported?'No measured throughput available for this role.':'Model does not have this role.');
    row.assessmentSort[item[0]+'Speed']=value&& !value.imported ? value.rate : null;
    var detail = row.querySelector('[data-assessment-evidence-speed="' + item[0] + '"]');
    if (detail) {
      detail.textContent = (item[0] === 'director' ? 'Director ' : 'Vision ') + cell.textContent + ' tok/s';
      detail.title = cell.title;
    }
  });
  var output=0;
  (runs||[]).forEach(function(run){
    var probes=(run.models||{})[ref]||{};
    Object.keys(probes).forEach(function(kind){
      if(kind.indexOf('director_scene_plan_')===0 &&
         ['webcap-model-assessment-structured-v2', 'webcap-model-assessment-structured-v3', 'webcap-model-assessment-structured-v4'].includes(run.protocol) &&
         Number((probes[kind].counts||{}).completed||0)>0)
        output=Math.max(output,Number(probes[kind].verifiedOutputTokens||0));
    });
  });
  var outputCell=row.querySelector('[data-assessment-output]');
  outputCell.textContent=output>0?output.toLocaleString():'—';
  outputCell.title='Largest verified visible Storyboard JSON completion (not an output/context limit). Earlier unverified output remains in probe history.';
  row.assessmentSort.output=output||null;
}

function diagnosticsAssessmentRefreshLiveMetrics(run) {
  if(!run || run.status!=='running' || diagnosticsActiveTab!=='assessment' ||
     diagnosticsEl('diagnostics-modal').classList.contains('hidden') ||
     diagnosticsAssessmentMetricsRequest || Date.now()-diagnosticsAssessmentLastMetricsRefresh<6500) return;
  diagnosticsAssessmentLastMetricsRefresh=Date.now();
  var id=run.id;
  diagnosticsAssessmentMetricsRequest=modelLabRequest('/app/model-lab?summary=1').then(function(payload){
    if(diagnosticsAssessmentRunId!==id || diagnosticsActiveTab!=='assessment')return;
    diagnosticsEl('diagnostics-assessment-results').querySelectorAll('tbody[data-assessment-model]')
      .forEach(function(row){diagnosticsAssessmentApplyMeasurements(row,payload.capabilityRuns||[]);});
    // Keep the current reading position stable during live measurement updates.
    // Sorting remains explicit when the user clicks a column.
  }).catch(function(error){reportConsoleError('Model Assessment measurements',error);})
    .finally(function(){diagnosticsAssessmentMetricsRequest=null;});
}

function diagnosticsAssessmentCounts(row, tests) {
  // This is capability discovery, not a pass/fail examination.
  var role = row.dataset.assessmentRole;
  var completed = function (kind) {
    return Number(((tests[kind] || {}).counts || {}).completed || 0) > 0;
  };
  var verifiedTier = Object.keys(tests).filter(function (kind) {
    return kind.indexOf('director_scene_plan_') === 0 && completed(kind);
  }).map(function (kind) { return Number(kind.split('_').pop()); })
    .filter(Number.isFinite)
    .reduce(function (highest, budget) { return Math.max(highest, budget); }, 0);
  var structured = completed('language_synthesis') || completed('set_vocabulary_synthesis');
  var challenge = completed('language_challenge') || completed('set_vocabulary_challenge');
  var vision = completed('vision_open');
  var groupAware = completed('vision_group_aware');
  var thinking = completed('director_thinking') && !!(tests.director_thinking || {}).supported;
  var labels = [];
  if (verifiedTier) labels.push('Storyboard');
  if (structured) labels.push('Schema Assist');
  if (challenge) labels.push('Vocabulary challenge');
  if (vision) labels.push('Sight');
  if (groupAware) labels.push('Group-aware Sight');
  if (thinking) labels.push('Thinking');
  var observed = Object.keys(tests).some(function (kind) {
    return Object.keys((tests[kind] || {}).counts || {}).some(function (status) {
      return Number(tests[kind].counts[status] || 0) > 0;
    });
  });
  row.assessmentSort.result = labels.length ? 2 : observed ? 1 : 0;
  var host = row.querySelector('[data-assessment-qualification]');
  host.replaceChildren();
  var primary = document.createElement('span');
  primary.className = 'model-assessment-qualification ' + (labels.length ? 'model-assessment-passed' : 'model-assessment-untested');
  primary.textContent = labels.length ? labels.join(' · ') : observed ? 'Assessed' : 'Not assessed';
  primary.title = 'Only demonstrated capabilities are shown; observations without a successful demonstration remain in the assessment history.';
  host.appendChild(primary);
  if (verifiedTier && role !== 'vision') {
    var tier = document.createElement('span');
    tier.className = 'model-assessment-inline-reason';
    tier.textContent = 'Storyboard ' + (verifiedTier / 1024).toLocaleString(undefined, {maximumFractionDigits: 2}) + 'K budget verified';
    tier.title = 'Largest successful Storyboard request budget; not measured output tokens.';
    host.appendChild(tier);
  }
  var measuredOutput = Object.keys(tests).filter(function (kind) {
    return kind.indexOf('director_scene_plan_') === 0 && completed(kind);
  }).reduce(function (best, kind) {
    return Math.max(best, Number(tests[kind].verifiedOutputTokens || 0));
  }, 0);
  if (measuredOutput > 0) {
    var output = document.createElement('span');
    output.className = 'model-assessment-inline-reason';
    output.textContent = measuredOutput.toLocaleString() + ' visible output tokens observed';
    host.appendChild(output);
  }
  row.dataset.assessmentSanity = labels.length ? 'Demonstrated' : observed ? 'Assessed' : 'Untested';
}

function diagnosticsAssessmentShowReason(host, summary, detail) {
  var label = document.createElement('span');
  label.className = 'model-assessment-inline-reason';
  var text = String(summary || '');
  label.textContent = text.length > 130 ? text.slice(0, 127) + '…' : text;
  label.title = String(detail || summary || '');
  host.appendChild(label);
}

function diagnosticsAssessmentInspectResponse(runId, modelRef, kind, host) {
  host.textContent = 'Loading saved response…';
  function findAttempt(run) {
    var attempts = (run.attempts || []).filter(function (a) {
      return a.modelRef === modelRef && a.kind === kind;
    });
    return attempts.filter(function (a) { return a.status === 'completed'; }).pop() ||
      attempts[attempts.length - 1] || null;
  }
  modelLabRequest('/app/model-lab?run=' + encodeURIComponent(runId)).then(function (payload) {
    var run = payload.run, attempt = findAttempt(run);
    if (attempt) return attempt;
    var key = kind + '|' + modelRef + '|';
    var origin = (run.reused || {})[key];
    if (!origin) throw new Error('The selected probe has no saved response in this run.');
    return modelLabRequest('/app/model-lab?run=' + encodeURIComponent(origin.runId)).then(function (source) {
      var saved = (source.run.attempts || []).find(function (a) { return a.id === origin.attemptId; });
      if (!saved) throw new Error('Reused source probe is missing from its saved run.');
      return saved;
    });
  }).then(function (attempt) {
    var result = attempt.result || {};
    host.textContent = 'Status: ' + attempt.status +
      (attempt.error ? ' · ' + attempt.error : '') +
      (result.finishReason ? ' · finish: ' + result.finishReason : '');
    var content = document.createElement('pre');
    content.className = 'model-assessment-response-text';
    content.textContent = String(result.text || '(No response text was recorded.)');
    host.appendChild(content);
  }).catch(function (error) {
    host.textContent = 'Could not inspect saved response: ' + error.message;
    reportConsoleError('Model Assessment response', error);
  });
}

function diagnosticsAssessmentSize(bytes) {
  var amount = Number(bytes || 0);
  return amount > 0 ? (amount / 1073741824).toFixed(1) + ' GiB' : '—';
}
function diagnosticsAssessmentReviewLabel(review) {
  if (!review) return 'Not judged';
  if (review.status === 'running') return 'Judging…';
  if (review.status === 'failed') return 'Not measured';
  if (review.status !== 'completed') return 'Not judged';
  return (review.tasks || []).map(function (task) {
    return task.task + ' ' + task.score + '/5';
  }).join(' · ') || 'Not judged';
}
function diagnosticsAssessmentJudge(runId, modelRef) {
  var select = diagnosticsEl('diagnostics-assessment-judge-model');
  var judge = select.value;
  if (!judge) { diagnosticsEl('diagnostics-assessment-selection').textContent = 'Choose a judge model first.'; return; }
  if (!runId) { diagnosticsEl('diagnostics-assessment-selection').textContent = 'No completed Model Lab evidence for this model.'; return; }
  diagnosticsEl('diagnostics-assessment-selection').textContent = 'Starting quality review…';
  modelLabPost({action: 'judge', runId: runId, modelRef: modelRef, judgeModelRef: judge})
    .then(function () {
      diagnosticsEl('diagnostics-assessment-selection').textContent = 'Quality review started. Judgments are advisory, separate from technical qualification.';
      refreshUnifiedModelAssessment();
    }).catch(function (error) {
      diagnosticsEl('diagnostics-assessment-selection').textContent = 'Quality review failed: ' + error.message;
      reportConsoleError('Model quality review', error);
    });
}

function diagnosticsAssessmentSortAndFilter() {
  var table = diagnosticsEl('diagnostics-assessment-results').querySelector('.model-assessment-table');
  if (!table) return;
  var query = diagnosticsEl('diagnostics-assessment-filter').value.trim().toLowerCase();
  var bodies = Array.from(table.querySelectorAll('tbody[data-assessment-model]'));
  bodies.sort(function (a, b) {
    var key = diagnosticsAssessmentSort.key;
    var x = a.assessmentSort[key], y = b.assessmentSort[key];
    if (x === null || x === undefined) return y === null || y === undefined ? 0 : 1;
    if (y === null || y === undefined) return -1;
    var cmp = typeof x === 'string' ? x.localeCompare(y) : x - y;
    return diagnosticsAssessmentSort.descending ? -cmp : cmp;
  });
  bodies.forEach(function (body) {
    body.hidden = (diagnosticsAssessmentRuntime !== 'all' && body.dataset.assessmentRuntime !== diagnosticsAssessmentRuntime) || (!!query && !body.dataset.assessmentSearch.includes(query));
    table.appendChild(body); // Move paired main/evidence rows together; never recreate interactive DOM.
  });
  diagnosticsAssessmentSyncHeaderSelection();
  table.querySelectorAll('thead th[data-assessment-sort]').forEach(function (heading) {
    heading.setAttribute('aria-sort', heading.dataset.assessmentSort === diagnosticsAssessmentSort.key
      ? diagnosticsAssessmentSort.descending ? 'descending' : 'ascending' : 'none');
  });
}

function diagnosticsRenderAssessmentProgress(run) {
  if (String(run.id) !== diagnosticsAssessmentRunId || diagnosticsActiveTab !== 'assessment' ||
      diagnosticsEl('diagnostics-modal').classList.contains('hidden')) return;
  var host = diagnosticsEl('diagnostics-assessment-activity');
  var card = host.querySelector('[data-progress-card-id]');
  if (!card) { card = ProgressCard.create(); card.appendChild(diagnosticsEl('diagnostics-assessment-stop')); host.replaceChildren(card); }
  host.classList.remove('hidden');
  var terminal = ['completed', 'failed', 'error', 'stopped', 'interrupted', 'cancelled'].indexOf(String(run.status)) !== -1;
  ProgressCard.update(card, modelLabProgressSnapshot(run), {
    compact: terminal,
    className: 'model-assessment-progress-card'
  });
  card.querySelector('[data-progress-dot]').className = 'activity-monitor-dot ' +
    (run.status === 'completed' ? 'assessment-finished' :
      terminal ? 'assessment-terminal' : 'active');
  var wasRunning = diagnosticsAssessmentRunStatus === 'running';
  diagnosticsAssessmentRunStatus = String(run.status);
  diagnosticsEl('diagnostics-assessment-run').disabled = run.status === 'running' || !diagnosticsAssessmentPlanTotal;
  diagnosticsAssessmentRefreshLiveMetrics(run);
  if (run.status !== 'running' && diagnosticsAssessmentStoppingId === String(run.id)) diagnosticsAssessmentStoppingId = '';
  var stop = diagnosticsEl('diagnostics-assessment-stop');
  stop.classList.toggle('hidden', run.status !== 'running');
  stop.hidden = run.status !== 'running';
  stop.disabled = run.status !== 'running' || diagnosticsAssessmentStoppingId === String(run.id);
  stop.textContent = diagnosticsAssessmentStoppingId === String(run.id) ? 'Stopping…' : 'Stop Assessment';
  if (wasRunning && run.status !== 'running') {
    diagnosticsAssessmentPreviewKey = '';
    refreshUnifiedModelAssessment().catch(function () {});
  }
}

function diagnosticsAssessmentProgressError(runId, error) {
  if (String(runId) !== diagnosticsAssessmentRunId || diagnosticsActiveTab !== 'assessment' ||
      diagnosticsEl('diagnostics-modal').classList.contains('hidden')) return;
  var card = diagnosticsEl('diagnostics-assessment-activity').querySelector('[data-progress-card-id]');
  if (!card) return;
  card.querySelector('[data-progress-phase]').textContent = 'Progress unavailable · Refresh to reconnect';
  card.querySelector('[data-progress-detail]').textContent = String(error.message || error);
}

function setDiagnosticsTab(tabName, focusTab) {
  var next = ['health', 'assessment', 'h3'].indexOf(tabName) !== -1 ? tabName : 'assessment';
  diagnosticsActiveTab = next;
  if (next !== 'assessment' && diagnosticsAssessmentReviewRefresh) {
    window.clearTimeout(diagnosticsAssessmentReviewRefresh);
    diagnosticsAssessmentReviewRefresh = 0;
  }
  diagnosticsEl('diagnostics-modal').classList.toggle('diagnostics-assessment-wide', next === 'assessment');
  var selectedButton = null;

  Array.prototype.forEach.call(document.querySelectorAll('[data-diagnostics-tab]'), function (button) {
    var active = button.getAttribute('data-diagnostics-tab') === next;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
    if (active) selectedButton = button;
  });

  Array.prototype.forEach.call(document.querySelectorAll('[data-diagnostics-panel]'), function (panel) {
    var active = panel.getAttribute('data-diagnostics-panel') === next;
    panel.classList.toggle('hidden', !active);
    panel.hidden = !active;
  });

  if (next === 'assessment') refreshUnifiedModelAssessment();
  if (next === 'h3') refreshH3CalibrationSettings();
  if (focusTab && selectedButton) selectedButton.focus();
}

function selectUnifiedAssessmentModels(select) {
  document.querySelectorAll('#diagnostics-assessment-results tbody[data-assessment-model]:not([hidden])').forEach(function (body) {
    var input = body.querySelector('input[data-assessment-select]');
    input.checked = select;
    var ref = body.dataset.assessmentModel;
    ['director', 'vision'].forEach(function (role) {
      if (body.dataset.assessmentRole !== role && body.dataset.assessmentRole !== 'both') return;
      if (select) diagnosticsAssessmentSelected[role].add(ref);
      else diagnosticsAssessmentSelected[role].delete(ref);
    });
  });
  diagnosticsAssessmentSyncHeaderSelection();
  diagnosticsRefreshSelectionPlan();
}

function diagnosticsAssessmentSyncHeaderSelection() {
  var header = diagnosticsEl('diagnostics-assessment-select-all');
  if (!header) return;
  var inputs = Array.from(document.querySelectorAll('#diagnostics-assessment-results tbody[data-assessment-model]:not([hidden]) input[data-assessment-select]'));
  var checked = inputs.filter(function (input) { return input.checked; }).length;
  header.checked = inputs.length > 0 && checked === inputs.length;
  header.indeterminate = checked > 0 && checked < inputs.length;
  header.disabled = inputs.length === 0;
}

function diagnosticsAssessmentSummaryText(summary, message) {
  var target = summary.querySelector('[data-assessment-summary-count]') || summary;
  if (target.textContent !== message) target.textContent = message;
}

function diagnosticsRenderAssessmentSummary(summary, directors, vision, labRuns, activeRun, payload, labModels) {
  var count = summary.querySelector('[data-assessment-summary-count]');
  if (!count) {
    summary.classList.add('model-assessment-toolbar');
    count = document.createElement('span');
    count.dataset.assessmentSummaryCount = '';
    var resetAll = document.createElement('button');
    resetAll.type = 'button';
    resetAll.className = 'review-captions-btn';
    resetAll.textContent = 'Reset all assessments';
    resetAll.title = 'Permanently clear all saved Model Assessment results, not model files.';
    resetAll.addEventListener('click', function () {
      if (!window.confirm('Permanently reset ALL Model Assessment evidence? This does not delete models or other WebCap data.')) return;
      resetAll.disabled = true;
      modelLabPost({action: 'reset_all'}).then(function () {
        diagnosticsAssessmentPreviewKey = '';
        diagnosticsAssessmentExpanded.clear();
        return refreshUnifiedModelAssessment();
      }).catch(function (error) {
        reportConsoleError('Model Assessment reset all', error);
      }).finally(function () { resetAll.disabled = false; });
    });

    // Model choice is still explicit everywhere else. This pilot is opt-in
    // for the synthesis stage of Vocabulary Discovery only.
    var autoLabel = document.createElement('label');
    autoLabel.className = 'model-assessment-deep';
    var autoInput = document.createElement('input');
    autoInput.type = 'checkbox';
    autoInput.dataset.assessmentAutoSchema = '';
    var autoCopy = document.createElement('span');
    autoCopy.dataset.assessmentAutoSchemaCopy = '';
    autoLabel.appendChild(autoInput);
    autoLabel.appendChild(autoCopy);
    autoInput.addEventListener('change', function () {
      var enabled = autoInput.checked;
      autoInput.disabled = true;
      modelLabPost({action: 'set_auto_schema_model', enabled: enabled}).then(function (payload) {
        diagnosticsLoadedConfig = normalizeAppConfigShape(payload.config);
        setRuntimeAppConfig(payload.config);
      }).catch(function (error) {
        autoInput.checked = !enabled;
        reportConsoleError('Model Assessment automatic model selection', error);
      }).finally(function () { autoInput.disabled = false; });
    });
    summary.replaceChildren(count, resetAll, autoLabel);
  }
  diagnosticsAssessmentSummaryText(summary, directors.length + ' Director models · ' + vision.length +
    ' Vision models · ' + labRuns.length + ' Model Lab runs' +
    (activeRun ? ' · Running: ' + activeRun.id + ' (' + activeRun.attemptCount + ' probes recorded)' : ''));
  var input = summary.querySelector('[data-assessment-auto-schema]');
  // A background response must not undo the user's in-flight checkbox change.
  if (!input.disabled) input.checked = payload.autoSchemaModel === true;
  var recommendation = payload.schemaRecommendation || {};
  var recommendedModel = (labModels.directors || []).find(function (entry) {
    return entry.modelRef === recommendation.modelRef;
  });
  input.parentElement.title = recommendation.reason || 'Use comparable independently judged assessment results; otherwise use your selected Director.';
  var copy = summary.querySelector('[data-assessment-auto-schema-copy]');
  var label = 'Auto-select Vocabulary Synthesis model' +
    (recommendedModel ? ' · ' + (recommendedModel.label || recommendation.modelRef) : '');
  if (copy.textContent !== label) copy.textContent = label;
}

function refreshUnifiedModelAssessment() {
  var summary = diagnosticsEl('diagnostics-assessment-summary');
  var results = diagnosticsEl('diagnostics-assessment-results');
  if (!summary || !results) throw new Error('Unified assessment markup is missing.');
  // Keep the last successful findings and their controls mounted during refresh.
  if (!summary.querySelector('[data-assessment-summary-count]')) {
    diagnosticsAssessmentSummaryText(summary, 'Loading model findings…');
  }
  return Promise.all([
    fetch('/fs/storyboard/director').then(function (r) { return r.json().then(function (p) { if (!r.ok || p.ok === false) throw new Error(p.error || 'Director discovery failed.'); return p; }); }),
    fetch('/app/model-lab?summary=1').then(function (r) { return r.json().then(function (p) { if (!r.ok || p.ok === false) throw new Error(p.error || 'Model Lab findings failed.'); return p; }); })
  ]).then(function (values) {
    var directors = values[0].models || [];
    var reports = [];
    var labRuns = values[1].runs || [];
    var capabilityRuns = values[1].capabilityRuns || [];
    var labModels = values[1].models || {};
    var vision = labModels.visions || [];
    var judgeSelect = diagnosticsEl('diagnostics-assessment-judge-model');
    var previouslySelectedJudge = judgeSelect.value;
    judgeSelect.replaceChildren();
    var blankJudge = document.createElement('option');
    blankJudge.value = '';
    blankJudge.textContent = 'Choose judge model…';
    judgeSelect.appendChild(blankJudge);
    (labModels.directors || []).forEach(function (model) {
      var option = document.createElement('option');
      option.value = String(model.modelRef || '');
      option.textContent = String(model.label || model.modelId || model.modelRef || '');
      judgeSelect.appendChild(option);
    });
    judgeSelect.value = previouslySelectedJudge;
    diagnosticsAssessmentCatalog = { directors: directors, visions: vision };
    var activeRun = labRuns.find(function (run) { return run.active || run.status === 'running'; });
    diagnosticsRenderAssessmentSummary(summary, directors, vision, labRuns, activeRun, values[1], labModels);

    var table = document.createElement('table');
    table.className = 'model-assessment-table';
    var head = document.createElement('thead');
    var header = document.createElement('tr');
    [{key: '', name: 'Select'}, {key: 'model', name: 'Model'},
      {key: 'size', name: 'Size'}, {key: 'thinking', name: 'Thinking'},
      {key: 'directorSpeed', name: 'Director tok/s'}, {key: 'visionSpeed', name: 'Vision tok/s'},
      {key: 'output', name: 'Valid output'}, {key: 'quality', name: 'Quality (advisory)'},
      {key: 'result', name: 'Assessment'}].forEach(function (column) {
      var th = document.createElement('th');
      th.scope = 'col';
      if (column.key) {
        th.dataset.assessmentSort = column.key;
        var button = document.createElement('button');
        button.type = 'button';
        button.textContent = column.name;
        button.title = 'Sort by ' + column.name;
        button.addEventListener('click', function () {
          if (diagnosticsAssessmentSort.key === column.key) diagnosticsAssessmentSort.descending = !diagnosticsAssessmentSort.descending;
          else diagnosticsAssessmentSort = { key: column.key, descending: ['thinking','directorSpeed','visionSpeed','output','tested','result','size','quality'].indexOf(column.key) !== -1 };
          diagnosticsAssessmentSortAndFilter();
        });
        th.appendChild(button);
      } else {
        var selectAll = document.createElement('input');
        selectAll.type = 'checkbox';
        selectAll.id = 'diagnostics-assessment-select-all';
        selectAll.setAttribute('aria-label', 'Select all models');
        selectAll.title = 'Select or deselect all models';
        selectAll.addEventListener('change', function () { selectUnifiedAssessmentModels(selectAll.checked); });
        th.appendChild(selectAll);
      }
      header.appendChild(th);
    });
    head.appendChild(header);
    table.appendChild(head);

    var present = { director: new Set(), vision: new Set() };
    var seenModels = new Set();
    function refreshSelectionSummary() {
      var selectedModels = new Set([...diagnosticsAssessmentSelected.director, ...diagnosticsAssessmentSelected.vision]);
      diagnosticsEl('diagnostics-assessment-selection').textContent =
        selectedModels.size + ' model(s) selected · Completed compatible tests will be reused.';
      diagnosticsAssessmentSyncHeaderSelection();
      diagnosticsRefreshSelectionPlan();
    }
    function addRow(title, kind, ref, report) {
      if (seenModels.has(ref)) return;
      seenModels.add(ref);
      var supportsVision = vision.some(function (entry) { return String(entry.modelRef || '') === ref; });
      var supportsDirector = directors.some(function (entry) { return String(entry.id || '') === ref; });
      if (supportsVision) present.vision.add(ref);
      if (supportsDirector) present.director.add(ref);
      var key = ref;
      var row = document.createElement('tbody');
      row.dataset.assessmentModel = key;
      row.dataset.assessmentRole = supportsDirector && supportsVision ? 'both' : supportsDirector ? 'director' : 'vision';
      var runtimeModel = (kind === 'director' ? directors : vision).find(function (model) { return String(model.id || model.modelRef || '') === ref; }) || {};
      row.dataset.assessmentRuntime = String(runtimeModel.runtimeId || '').toLowerCase() === 'local' || ref.startsWith('local::') ? 'local' : 'remote';
      row.dataset.assessmentSearch = (title + ' ' + ref + ' ' + (supportsDirector ? 'director ' : '') + (supportsVision ? 'vision ' : '')).toLowerCase();
      row.assessmentSort = { model: title.toLowerCase(), role: kind, size: null, thinking: null, directorSpeed: null, visionSpeed: null, output: null, quality: null, result: 1, tested: null };
      row.assessmentReport = report;
      var line = document.createElement('tr');
      var selection = document.createElement('td');
      var checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.dataset.assessmentSelect = '';
      checkbox.checked = diagnosticsAssessmentSelected.director.has(ref) || diagnosticsAssessmentSelected.vision.has(ref);
      checkbox.setAttribute('aria-label', 'Select model ' + ref);
      checkbox.addEventListener('change', function () {
        ['director', 'vision'].forEach(function (role) {
          if (!((role === 'director' && supportsDirector) || (role === 'vision' && supportsVision))) return;
          if (checkbox.checked) diagnosticsAssessmentSelected[role].add(ref);
          else diagnosticsAssessmentSelected[role].delete(ref);
        });
        refreshSelectionSummary();
      });
      selection.appendChild(checkbox);
      line.appendChild(selection);

      function cell(label, text, attribute) {
        var td = document.createElement('td');
        td.dataset.assessmentColumn = label;
        if (attribute) td.setAttribute('data-assessment-' + attribute, '');
        td.textContent = text;
        line.appendChild(td);
        return td;
      }
      var name = document.createElement('td');
      name.className = 'model-assessment-name';
      var expand = document.createElement('button');
      expand.type = 'button';
      expand.className = 'model-assessment-expand';
      expand.textContent = title;
      expand.title = title + ' · show probe evidence';
      expand.setAttribute('aria-expanded', String(diagnosticsAssessmentExpanded.has(key)));
      name.appendChild(expand);
      var workLabel = document.createElement('span');
      workLabel.className = 'model-assessment-work';
      workLabel.dataset.assessmentWork = ref;
      workLabel.hidden = true;
      name.appendChild(workLabel);
      line.appendChild(name);
      var roleLabel = supportsDirector && supportsVision ? 'Director · Vision' : supportsVision ? 'Vision' : 'Director';
      var model = (kind === 'director' ? directors : vision).find(function (entry) {
        return String(kind === 'director' ? entry.id || '' : entry.modelRef || '') === ref;
      }) || {};
      var size = Number(model.sizeBytes || 0);
      var sizeLabel = diagnosticsAssessmentSize(size);
      row.assessmentSort.size = size > 0 ? size : null;
      var qualification = cell('Verified abilities', '', 'qualification');
      qualification.className = 'model-assessment-qualifications';
      var sizeCell = cell('Size', sizeLabel, 'size');
      sizeCell.title = size > 0 ? 'Discovered model file size; not a measurement of VRAM usage.' : 'Model size unavailable.';
      var thinkingLabel = supportsDirector ? 'No' : 'N/A';
      var thinkingCell = cell('Thinking', supportsDirector ? 'No' : '—', 'thinking');
      thinkingCell.title = supportsDirector ? 'No observed thinking support yet.' : 'Thinking applies to Director models.';
      var directorSpeed = cell('Director speed', '—', 'director-speed');
      var visionSpeed = cell('Vision speed', '—', 'vision-speed');
      var outputCell = cell('Output', '—', 'output');
      outputCell.title = 'Largest observed completion, potentially including reasoning tokens; not a verified limit.';
      var qualityCell = cell('Quality', '—', 'quality');
      qualityCell.title = 'Subjective LLM review of saved outputs, not an objective benchmark; open the model to see judge, tasks and evidence.';
      // Keep decision metrics together; technical qualification remains separate.
      [sizeCell, thinkingCell, directorSpeed, visionSpeed, outputCell, qualityCell].forEach(function (item) {
        line.insertBefore(item, qualification);
      });
      var qualityLabel = 'Not judged';
      var qualityReason = '';
      var evidence = capabilityRuns.filter(function (run) {
        return run.models && run.models[ref] && Object.keys(run.models[ref]).some(function (probe) {
          var isVision = ['vision_open', 'vision_group_aware', 'vision_model_error'].indexOf(probe) !== -1;
          return supportsVision && isVision || supportsDirector && !isVision;
        });
      })[0];
      row.assessmentNeedsGroupAware = !!(evidence && evidence.groupsConfigured);
      row.assessmentHasSetVocabulary = capabilityRuns.some(function (saved) {
        return !!((saved.models || {})[ref] || {}).set_vocabulary_synthesis;
      });
      var tests = {};
      capabilityRuns.slice().reverse().forEach(function (saved) {
        var byKind = saved.models && saved.models[ref] || {};
        Object.keys(byKind).forEach(function (kind) {
          // Old Scene prompts did not use WebCap's real production contract.
          if (kind.indexOf('director_scene_plan_') === 0 &&
              !['webcap-model-assessment-structured-v2', 'webcap-model-assessment-structured-v3', 'webcap-model-assessment-structured-v4'].includes(saved.protocol)) return;
          var probe = byKind[kind];
          var passed = Number((probe.counts || {}).completed || 0) > 0;
          var selected = tests[kind];
          var selectedPassed = selected && Number((selected.counts || {}).completed || 0) > 0;
          if (!selected || (passed && !selectedPassed) ||
              (passed && selected._imported && !saved.importedFrom)) {
            tests[kind] = Object.assign({}, probe, {_imported: !!saved.importedFrom, _runId: saved.id, _runStatus: saved.status, _runProtocol: saved.protocol});
          }
        });
      });
      var thinking = tests.director_thinking;
      if (supportsDirector) {
        var supported = thinking ? thinking.supported === true : !!(report && report.thinking);
        thinkingLabel = supported ? 'Yes' : 'No';
        thinkingCell.textContent = thinkingLabel;
        thinkingCell.title = supported ? 'Reasoning observed in saved assessment evidence.' : 'Thinking has not been demonstrated.';
        row.assessmentSort.thinking = supported ? 1 : 0;
      }
      var testedAt = evidence && evidence.startedAt || (report && report.finishedAt) || '';
      var date = testedAt ? new Date(testedAt) : null;
      var validDate = date && !isNaN(date.getTime());
      var testedLabel = validDate ? date.toLocaleDateString() : '—';
      row.assessmentSort.tested = validDate ? date.getTime() : null;
      row.appendChild(line);
      diagnosticsAssessmentCounts(row, tests);
      var qualityRun = capabilityRuns.find(function (run) {
        return !!(run.qualityReviews || {})[ref];
      });
      var qualityReview = qualityRun && qualityRun.qualityReviews[ref];
      qualityLabel = diagnosticsAssessmentReviewLabel(qualityReview);
      if (qualityReview && qualityReview.status === 'completed' && (qualityReview.tasks || []).length) {
        qualityReason = qualityReview.tasks.map(function (task) { return task.task + ': ' + task.reason; }).join(' · ');
        var synthesisReview = qualityReview.tasks.find(function (task) { return task.task === 'structured'; });
        row.assessmentSort.quality = (synthesisReview || qualityReview.tasks[0]).score;
        qualityCell.textContent = qualityLabel;
        var judgeModel = (labModels.directors || []).find(function (entry) { return String(entry.modelRef || '') === String(qualityReview.judgeModelRef || ''); });
        var judgeName = judgeModel ? String(judgeModel.label || judgeModel.modelId || qualityReview.judgeModelRef) : String(qualityReview.judgeModelRef || 'unknown');
        qualityCell.title = 'Advisory judgment by ' + judgeName + ' · ' + qualityReview.tasks.length + ' task(s) · Run ' + qualityRun.id + ' · ' + (qualityReview.finishedAt || 'date unknown') + '. Not a reliability or consensus measure. ' + qualityReason;
      } else if (qualityReview) {
        qualityCell.textContent = qualityReview.status === 'running' ? 'Judging…' : '—';
        if (qualityReview.error) qualityCell.title = 'Quality measurement unavailable; see Console for operation errors.';
      }

      diagnosticsAssessmentApplyMeasurements(row, capabilityRuns);

      var expanded = document.createElement('tr');
      expanded.className = 'model-assessment-evidence';
      expanded.hidden = !diagnosticsAssessmentExpanded.has(key);
      var panel = document.createElement('td');
      panel.colSpan = 9;
      var summary = document.createElement('div');
      summary.className = 'model-assessment-evidence-summary';
      var specs = document.createElement('div');
      specs.className = 'model-assessment-evidence-specs';
      specs.textContent = roleLabel + ' · ' + sizeLabel + ' · Thinking: ' + thinkingLabel +
        ' · Last tested: ' + testedLabel;
      summary.appendChild(specs);
      var metrics = document.createElement('div');
      metrics.className = 'model-assessment-evidence-metrics';
      ['director','vision'].forEach(function (kind) {
        var metric = document.createElement('span');
        metric.dataset.assessmentEvidenceSpeed = kind;
        metric.textContent = kind === 'director' ? 'Director ' + directorSpeed.textContent + ' tok/s' :
          'Vision ' + visionSpeed.textContent + ' tok/s';
        metric.title = (kind === 'director' ? directorSpeed : visionSpeed).title;
        metrics.appendChild(metric);
      });
      var qualityMetric = document.createElement('span');
      qualityMetric.textContent = 'Quality: ' + (qualityReview && qualityReview.status === 'completed' && qualityReview.tasks && qualityReview.tasks.length ? qualityCell.textContent : qualityLabel);
      qualityMetric.title = qualityCell.title;
      metrics.appendChild(qualityMetric);
      summary.appendChild(metrics);
      panel.appendChild(summary);

      var section = document.createElement('div');
      section.className = 'model-assessment-capabilities';
      var caption = document.createElement('strong');
      caption.textContent = 'Verified capabilities';
      section.appendChild(caption);
      [
        ['director_scene_plan_', 'Storyboard'],
        ['language_synthesis', 'Schema Assist'],
        ['set_vocabulary_synthesis', 'Schema Assist'],
        ['language_challenge', 'Vocabulary challenge'],
        ['set_vocabulary_challenge', 'Vocabulary challenge'],
        ['vision_open', 'Sight'],
        ['vision_group_aware', 'Group-aware Sight']
      ].forEach(function (spec) {
        var passed = Object.keys(tests).some(function (probe) {
          return (spec[0] === 'director_scene_plan_' ? probe.indexOf(spec[0]) === 0 : probe === spec[0])
            && Number(((tests[probe] || {}).counts || {}).completed || 0) > 0;
        });
        if (!passed || section.textContent.indexOf(spec[1]) !== -1) return;
        var badge = document.createElement('span');
        badge.className = 'model-assessment-capability';
        badge.textContent = spec[1];
        section.appendChild(badge);
      });
      panel.appendChild(section);
      var resetButton = document.createElement('button');
      resetButton.type = 'button';
      resetButton.className = 'review-captions-btn';
      resetButton.textContent = 'Reset this model’s assessment';
      resetButton.title = 'Delete this model’s saved assessment evidence and allow fresh tests; other models remain unchanged.';
      resetButton.addEventListener('click', function () {
        if (!window.confirm('Reset all saved Model Assessment evidence for ' + title +
          '? This permanently clears this model’s results across saved runs. Other models are unaffected.')) return;
        resetButton.disabled = true;
        modelLabPost({action: 'reset_model', modelRef: ref}).then(function () {
          diagnosticsAssessmentPreviewKey = '';
          diagnosticsAssessmentExpanded.delete(key);
          return refreshUnifiedModelAssessment();
        }).catch(function (error) {
          resetButton.disabled = false;
          reportConsoleError('Model Assessment reset', error);
        });
      });
      panel.appendChild(resetButton);
      var raw = document.createElement('details');
      raw.className = 'model-assessment-raw';
      var rawTitle = document.createElement('summary');
      rawTitle.textContent = 'Technical evidence (advanced)';
      raw.appendChild(rawTitle);
      var provenance = document.createElement('div');
      provenance.dataset.assessmentProvenance = '';
      provenance.textContent = evidence ? 'Most recent Model Lab evidence: ' + evidence.id + ' · ' +
        (evidence.status || 'unknown') + ' · ' + (evidence.startedAt || 'date unavailable') +
        (evidence.importedFrom ? ' · Imported from ' + evidence.importedFrom.host : '')
        : 'No saved Model Lab evidence for this model.';
      raw.appendChild(provenance);
      var caveat = document.createElement('div');
      caveat.textContent = 'Probe completion is not a semantic grade. Context limit is not established by these tests. Historical records may use older protocols.';
      raw.appendChild(caveat);
      Object.keys(tests).filter(function (probe) {
        return Number(((tests[probe] || {}).counts || {}).completed || 0) > 0;
      }).forEach(function (probe) {
        var item = tests[probe];
        var detail = document.createElement('div');
        detail.dataset.assessmentInitialEvidence = '';
        var counts = Object.keys(item.counts || {}).map(function (status) {
          return item.counts[status] + ' ' + status;
        }).join(', ');
        detail.textContent = modelLabAttemptLabel(probe) + ': ' + (counts || item.status) +
          (item._runId ? ' · Run ' + item._runId : '') +
          (item._imported ? ' · Imported' : '') +
          (item.error ? ' · ' + item.error : '');
        var scenes = item.scenePlanAssessment;
        if (scenes && scenes.actualScenes !== null && scenes.actualScenes !== undefined) {
          detail.textContent += ' · ' + scenes.actualScenes + '/' + scenes.requestedScenes +
            ' scenes · ' + scenes.validScenes + ' valid · ' + scenes.detailedScenes + ' detailed' +
            (scenes.countMatched === false ? ' · scene count differs' : '') +
            (scenes.finishReason ? ' · finish: ' + scenes.finishReason : '');
        } else if (scenes && scenes.finishReason) {
          detail.textContent += ' · finish: ' + scenes.finishReason;
        }
        detail.title = probe;
        raw.appendChild(detail);
        if (probe.indexOf('director_scene_plan_') === 0 && item._runId) {
          var response = document.createElement('details');
          response.className = 'model-assessment-response';
          var responseTitle = document.createElement('summary');
          responseTitle.textContent = 'Inspect saved ' + modelLabAttemptLabel(probe) + ' response';
          response.appendChild(responseTitle);
          var responseContent = document.createElement('div');
          responseContent.textContent = 'Open to load the recorded response.';
          response.appendChild(responseContent);
          var fetched = false;
          response.addEventListener('toggle', function () {
            if (!response.open || fetched) return;
            fetched = true;
            diagnosticsAssessmentInspectResponse(item._runId, ref, probe, responseContent);
          });
          raw.appendChild(response);
        }
      });
      if (qualityReview && Array.isArray(qualityReview.tasks)) {
        var judgeNameInHistory = ((labModels.directors || []).find(function (entry) { return String(entry.modelRef || '') === String(qualityReview.judgeModelRef || ''); }) || {}).label || qualityReview.judgeModelRef || 'Unknown judge';
        var judgeProvenance = document.createElement('div');
        judgeProvenance.textContent = 'Quality reviewer: ' + judgeNameInHistory + ' · Run ' + (qualityRun && qualityRun.id || 'unknown') + ' · ' + (qualityReview.finishedAt || 'not finished') + ' · ' + qualityReview.tasks.length + ' judged task(s). Advisory, not consensus.';
        raw.appendChild(judgeProvenance);
        qualityReview.tasks.forEach(function (task) {
          var detail = document.createElement('div');
          detail.textContent = 'LLM judge · ' + task.task + ' ' + task.score + '/5: ' + task.reason;
          raw.appendChild(detail);
        });
      }
      if (qualityReview && qualityReview.status === 'failed') {
        var failure = document.createElement('div');
        failure.textContent = 'LLM judge failed · ' + (qualityReview.error || 'Unknown error');
        raw.appendChild(failure);
      }
      panel.appendChild(raw);
      function judgeSourceHas(saved, isCandidate) {
        var probes = (saved.models || {})[ref] || {};
        return saved.status === 'completed' && Object.keys(probes).some(function (kind) {
          return isCandidate(kind) && Number((probes[kind].counts || {}).completed || 0) > 0;
        });
      }
      // Prefer a saved synthesis result when choosing the review source.
      // A newer Scene-only run should not obscure a usable synthesis probe.
      var judgeSource = capabilityRuns.find(function (saved) {
        return !saved.importedFrom && judgeSourceHas(saved, function (kind) {
          return kind === 'language_synthesis' || kind === 'set_vocabulary_synthesis';
        });
      }) || capabilityRuns.find(function (saved) {
        return judgeSourceHas(saved, function (kind) {
          return kind === 'language_synthesis' || kind === 'set_vocabulary_synthesis' || kind.indexOf('director_scene_plan_') === 0;
        });
      });
      if (supportsDirector && judgeSource) {
        // Keep judging saved output independent of Deep assessment and its long probes.
        // This belongs beside the model name, not inside the advanced evidence panel.
        var actions = document.createElement('select');
        actions.className = 'model-assessment-actions';
        actions.setAttribute('aria-label', 'Actions for ' + title);
        var placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Actions…';
        actions.appendChild(placeholder);
        var judgeOption = document.createElement('option');
        judgeOption.value = 'judge';
        judgeOption.textContent = 'Judge Model';
        actions.appendChild(judgeOption);
        actions.disabled = !!(qualityReview && qualityReview.status === 'running');
        actions.addEventListener('change', function () {
          var action = actions.value;
          actions.value = '';
          if (action === 'judge') diagnosticsAssessmentJudge(judgeSource.id, ref);
        });
        name.appendChild(actions);
        // The model dropdown is the primary entry point for this action.
      }
      expanded.appendChild(panel);
      row.appendChild(expanded);
      expand.addEventListener('click', function () {
        expanded.hidden = !expanded.hidden;
        expand.setAttribute('aria-expanded', String(!expanded.hidden));
        if (expanded.hidden) diagnosticsAssessmentExpanded.delete(key);
        else diagnosticsAssessmentExpanded.add(key);
      });
      table.appendChild(row);
    }
    directors.forEach(function (model) {
      var ref = String(model.id || '');
      var report = reports.find(function (entry) { return String(entry.modelRef || '') === ref; });
      addRow(String(model.label || model.modelId || ref), 'director', ref, report);
    });
    vision.forEach(function (model) {
      var ref = String(model.modelRef || '');
      addRow(String(model.label || model.modelId || ref), 'vision', ref, null);
    });
    ['director', 'vision'].forEach(function (kind) {
      diagnosticsAssessmentSelected[kind].forEach(function (ref) {
        if (!present[kind].has(ref)) diagnosticsAssessmentSelected[kind].delete(ref);
      });
    });
    results.replaceChildren(table);
    diagnosticsAssessmentSortAndFilter();
    diagnosticsAssessmentSyncHeaderSelection();
    if (diagnosticsAssessmentReviewRefresh) window.clearTimeout(diagnosticsAssessmentReviewRefresh);
    diagnosticsAssessmentReviewRefresh = 0;
    var reviewsRunning = capabilityRuns.some(function (run) {
      return Object.keys(run.qualityReviews || {}).some(function (ref) {
        return run.qualityReviews[ref].status === 'running';
      });
    });
    if (reviewsRunning && diagnosticsActiveTab === 'assessment') {
      diagnosticsAssessmentReviewRefresh = window.setTimeout(function () {
        diagnosticsAssessmentReviewRefresh = 0;
        refreshUnifiedModelAssessment().catch(function () {});
      }, 3000);
    }
    refreshSelectionSummary();
    var followed = activeRun || labRuns[0];
    if (followed) {
      if (diagnosticsAssessmentRunId !== String(followed.id)) diagnosticsAssessmentRunStatus = '';
      diagnosticsAssessmentRunId = String(followed.id);
      modelLabPublishProgress(followed);
      modelLabSchedulePoll();
    } else {
      diagnosticsAssessmentRunId = ''; diagnosticsAssessmentRunStatus = '';
      diagnosticsEl('diagnostics-assessment-activity').classList.add('hidden');
      diagnosticsEl('diagnostics-assessment-stop').disabled = true;
      diagnosticsEl('diagnostics-assessment-stop').hidden = true;
      diagnosticsEl('diagnostics-assessment-stop').classList.add('hidden');
    }
  }).catch(function (error) {
    diagnosticsAssessmentSummaryText(summary, 'Could not load assessment findings: ' + String(error.message || error));
    reportConsoleError('Model Assessment', error);
    throw error;
  });
}

function diagnosticsRefreshSelectionPlan() {
  var count = new Set([
    ...diagnosticsAssessmentSelected.director,
    ...diagnosticsAssessmentSelected.vision
  ]).size;
  var status = diagnosticsEl('diagnostics-assessment-selection');
  var button = diagnosticsEl('diagnostics-assessment-run');
  var labels = document.querySelectorAll('#diagnostics-assessment-results [data-assessment-work]');
  if (diagnosticsAssessmentRunStatus === 'running') return;

  if (!count) {
    diagnosticsAssessmentPreviewVersion += 1;
    diagnosticsAssessmentPreviewKey = '';
    diagnosticsAssessmentPlanTotal = null;
    labels.forEach(function (label) { label.hidden = true; label.textContent = ''; });
    status.textContent = 'Select models to see what remains.';
    button.textContent = 'Discover Capabilities';
    button.disabled = true;
    return;
  }

  var config;
  try {
    config = diagnosticsAssessmentConfig();
  } catch (error) {
    diagnosticsAssessmentPreviewVersion += 1;
    diagnosticsAssessmentPreviewKey = '';
    diagnosticsAssessmentPlanTotal = null;
    labels.forEach(function (label) { label.hidden = true; label.textContent = ''; });
    status.textContent = error.message;
    button.textContent = 'Discover Capabilities';
    button.disabled = true;
    return;
  }
  var key = JSON.stringify(config);
  if (key === diagnosticsAssessmentPreviewKey) return;
  diagnosticsAssessmentPreviewKey = key;
  diagnosticsAssessmentPlanTotal = null;
  var version = ++diagnosticsAssessmentPreviewVersion;
  button.textContent = 'Checking Tests…';
  button.disabled = true;
  status.textContent = count + ' model(s) selected · Checking saved tests…';
  labels.forEach(function (label) { label.hidden = true; label.textContent = ''; });
  modelLabPost({action: 'preview', config: config}).then(function (data) {
    if (version !== diagnosticsAssessmentPreviewVersion || diagnosticsAssessmentRunStatus === 'running') return;
    var plan = data.plan;
    diagnosticsAssessmentPlanTotal = plan.total;
    button.textContent = plan.total ? 'Run ' + plan.total + ' untested ' + (plan.total === 1 ? 'probe' : 'probes') : 'Already Complete';
    button.disabled = !plan.total;
    var knownLimits = Object.keys(data.models || {}).reduce(function (n, ref) {
      return n + Number(data.models[ref].limited || 0) + Number(data.models[ref].observed || 0);
    }, 0);
    status.textContent = count + ' model(s) selected · ' + data.reused + ' already complete · ' +
      (knownLimits ? knownLimits + ' previously assessed · ' : '') +
      plan.missing + ' untested';
    labels.forEach(function (label) {
      var item = data.models[label.dataset.assessmentWork];
      label.hidden = !item;
      if (!item) return;
      label.textContent = [
        item.missing ? item.missing + ' untested' : '',
        item.retry ? item.retry + ' to retry' : '',
        (Number(item.limited || 0) + Number(item.observed || 0)) ? (Number(item.limited || 0) + Number(item.observed || 0)) + ' assessed' : ''
      ].filter(Boolean).join(' · ') || 'Assessed';
      label.title = item.complete + ' passed/reused · ' + (item.limited || 0) + ' established limit tiers · ' + item.planned + ' planned.';
    });
  }).catch(function (error) {
    if (version !== diagnosticsAssessmentPreviewVersion || diagnosticsAssessmentRunStatus === 'running') return;
    diagnosticsAssessmentPreviewKey = '';
    diagnosticsAssessmentPlanTotal = null;
    status.textContent = 'Could not check outstanding tests: ' + error.message;
    button.textContent = 'Discover Capabilities';
    button.disabled = true;
    reportConsoleError('Model Assessment preview', error);
  });
}

function diagnosticsAssessmentConfig() {
  var selectedDirectors = diagnosticsAssessmentCatalog.directors.filter(function (model) {
    return diagnosticsAssessmentSelected.director.has(String(model.id || ''));
  }).map(function (model) {
    return {
      modelRef: String(model.id || ''),
      runtimeId: String(model.runtimeId || ''),
      runtimeName: String(model.runtimeName || ''),
      modelId: String(model.modelId || ''),
      label: String(model.label || model.modelId || ''),
      sizeBytes: Number(model.sizeBytes || 0)
    };
  });
  var directorRefs = diagnosticsAssessmentSelected.director;
  var visionRefs = diagnosticsAssessmentSelected.vision;
  if (!directorRefs.size && !visionRefs.size) throw new Error('Choose at least one model.');
  var deep = diagnosticsEl('diagnostics-assessment-deep').checked;

  var catalog = diagnosticsAssessmentCatalog;
  var visions = (catalog.visions || []).filter(function (model) { return visionRefs.has(String(model.modelRef || '')); });
  var directors = selectedDirectors;
  if (selectedDirectors.length !== directorRefs.size || visions.length !== visionRefs.size || directors.length !== directorRefs.size) {
    throw new Error('Model selections are stale; refresh assessment findings and retry.');
  }
  var sourceFolder = String(state && state.folder || '').trim();
  var files = modelLabCurrentFiles();
  var canLab = !!sourceFolder && files.length >= 2;
  if (visions.length && !canLab) throw new Error('Open a Set with at least two media items to assess Vision models. Director assessment needs no Set.');
  return {
    folder: sourceFolder, files: files, groups: modelLabGroups(),
    depth: deep ? 'deep' : 'quick', sampleCount: deep ? 16 : 8,
    visionModels: visions, directorModels: directors,
    judgeModelRef: ''
  };
}

function runUnifiedModelAssessment() {
  var config = diagnosticsAssessmentConfig();
  var deep = config.depth === 'deep';
  var status = diagnosticsEl('diagnostics-assessment-selection');
  diagnosticsAssessmentPreviewKey = '';
  diagnosticsAssessmentPreviewVersion += 1;
  diagnosticsAssessmentPlanTotal = null;
  status.textContent = 'Checking saved results and scheduling outstanding ' + (deep ? 'deep' : 'quick') + ' tests…';
  var runButton = diagnosticsEl('diagnostics-assessment-run');
  runButton.disabled = true;
  return Promise.resolve().then(function () {

    // The server owns active-run admission; a cached historical preview must
    // not block a new assessment after its worker has already failed.
    return modelLabPost({action: 'start', config: config}).then(function (payload) {
      if (payload.noWork) {
        diagnosticsAssessmentPlanTotal = 0;
        runButton.textContent = 'Already Complete';
        runButton.disabled = true;
        status.textContent = 'Already assessed · 0 tests needed. Existing results are preserved.';
        diagnosticsAssessmentRunId = '';
        diagnosticsAssessmentRunStatus = 'completed';
        refreshUnifiedModelAssessment().catch(function (error) { reportConsoleError('Model Assessment', error); });
        return payload.run;
      }
      diagnosticsAssessmentRunId = String(payload.run.id);
      diagnosticsAssessmentRunStatus = '';
      modelLabState.run = payload.run;
      modelLabState.runs = payload.runs || modelLabState.runs;
      modelLabPublishProgress(payload.run);
      modelLabSchedulePoll();
      if (payload.run.status === 'error' || payload.run.status === 'interrupted') {
        throw new Error(payload.run.error || 'Assessment failed before probes could complete.');
      }
      reportConsoleInfo('Model Assessment', 'Started persistent ' + (deep ? 'deep' : 'quick') + ' Model Lab run ' + payload.run.id + '.');
      return payload.run;
    });
  }).then(function (labRun) {
    if (labRun.noWork) return;
    status.textContent = labRun.status === 'running'
      ? 'Assessment running · Completed compatible tests are reused. You may close Diagnostics.'
      : 'Assessment ' + String(labRun.status) + '.';
  }).catch(function (error) {
    status.textContent = 'Assessment could not complete: ' + String(error.message || error);
    reportConsoleError('Model Assessment', error);
    throw error;
  }).finally(function () {
    runButton.disabled = diagnosticsAssessmentRunStatus === 'running' || diagnosticsAssessmentPlanTotal === 0;
  });
}

async function stopUnifiedModelAssessment() {
  var runId = diagnosticsAssessmentRunId;
  if (!runId || diagnosticsAssessmentRunStatus !== 'running' || diagnosticsAssessmentStoppingId === runId) return;
  var button = diagnosticsEl('diagnostics-assessment-stop');
  diagnosticsAssessmentStoppingId = runId;
  button.disabled = true; button.textContent = 'Stopping…';
  try {
    var payload = await modelLabPost({action: 'stop', runId: runId});
    modelLabState.runs = payload.runs || modelLabState.runs;
    modelLabPublishProgress(payload.run);
    modelLabSchedulePoll();
    diagnosticsEl('diagnostics-assessment-selection').textContent = payload.run.status === 'running'
      ? 'Stop requested. Cancelling the current probe; completed results are preserved.'
      : 'Assessment stopped. Completed results are preserved.';
  } catch (error) {
    diagnosticsAssessmentStoppingId = '';
    button.disabled = diagnosticsAssessmentRunStatus !== 'running'; button.textContent = 'Stop Assessment';
    diagnosticsEl('diagnostics-assessment-selection').textContent = 'Could not stop assessment: ' + String(error.message || error);
    reportConsoleError('Model Assessment', error);
  }
}

var diagnosticsAssessmentImportBundle = null;

function diagnosticsAssessmentTransferError(error) {
  diagnosticsEl('diagnostics-assessment-transfer-status').textContent = String(error.message || error);
  reportConsoleError('Assessment transfer', error);
}

async function exportAssessmentResults() {
  try {
    var bundle = await modelLabRequest('/app/model-lab?export=1');
    var url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], {type: 'application/json'}));
    var link = document.createElement('a');
    link.href = url; link.download = 'webcap-assessments-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
    diagnosticsEl('diagnostics-assessment-transfer-status').textContent =
      'Exported ' + bundle.runs.length + ' runs and ' + bundle.reports.length + ' reports.' +
      (bundle.activeRunsExcluded ? ' Running assessments are excluded; export again when they finish.' : '');
  } catch (error) { diagnosticsAssessmentTransferError(error); }
}

async function previewAssessmentImport(file) {
  diagnosticsAssessmentImportBundle = null;
  diagnosticsEl('diagnostics-assessment-transfer').classList.add('hidden');
  if (!file) return;
  try {
    var bundle = JSON.parse(await file.text());
    if (bundle.format !== 'webcap-assessments' || bundle.version !== 1 || !Array.isArray(bundle.runs) || !Array.isArray(bundle.reports)) {
      throw new Error('Choose a WebCap assessment export (version 1).');
    }
    var catalog = (await modelLabRequest('/app/model-lab')).models;
    var targets = new Map();
    (catalog.directors || []).concat(catalog.visions || []).forEach(function (model) {
      targets.set(model.runtimeId, model.runtimeName || model.runtimeId);
    });
    var sources = new Set();
    bundle.runs.forEach(function (run) {
      (run.attempts || []).forEach(function (attempt) { sources.add(String(attempt.modelRef).split('::')[0]); });
      ['visionModels', 'directorModels', 'allVisionModels', 'allDirectorModels'].forEach(function (field) {
        (run[field] || []).forEach(function (model) { sources.add(String(model.modelRef).split('::')[0]); });
      });
    });
    bundle.reports.forEach(function (report) { sources.add(String(report.modelRef).split('::')[0]); });
    var host = diagnosticsEl('diagnostics-assessment-runtime-map');
    host.replaceChildren();
    sources.forEach(function (source) {
      var label = document.createElement('label');
      label.textContent = source + ' → ';
      var select = document.createElement('select');
      select.dataset.sourceRuntime = source;
      select.setAttribute('aria-label', 'Destination runtime for ' + source);
      var placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose runtime…'; select.appendChild(placeholder);
      targets.forEach(function (name, id) {
        var option = document.createElement('option'); option.value = id; option.textContent = name + ' (' + id + ')'; select.appendChild(option);
      });
      label.appendChild(select); host.appendChild(label);
    });
    diagnosticsAssessmentImportBundle = bundle;
    diagnosticsEl('diagnostics-assessment-transfer-copy').textContent = bundle.runs.length + ' runs · ' + bundle.reports.length +
      ' reports · Exported from ' + bundle.sourceHost + ' · ' + bundle.exportedAt;
    diagnosticsEl('diagnostics-assessment-transfer').classList.remove('hidden');
    diagnosticsEl('diagnostics-assessment-transfer-status').textContent = '';
  } catch (error) { diagnosticsAssessmentTransferError(error); }
}

async function importAssessmentResults() {
  var runtimeMap = {};
  var choices = diagnosticsEl('diagnostics-assessment-runtime-map').querySelectorAll('select');
  for (var select of choices) {
    if (!select.value) {
      diagnosticsEl('diagnostics-assessment-transfer-status').textContent = 'Choose a destination for each source runtime.';
      select.focus(); return;
    }
    runtimeMap[select.dataset.sourceRuntime] = select.value;
  }
  var button = diagnosticsEl('diagnostics-assessment-import-apply'); button.disabled = true;
  try {
    var result = await modelLabPost({action: 'import', bundle: diagnosticsAssessmentImportBundle, runtimeMap: runtimeMap});
    diagnosticsEl('diagnostics-assessment-transfer-status').textContent = 'Imported ' + result.runsImported + ' runs and ' + result.reportsImported +
      ' reports · ' + result.runsAlreadyPresent + ' runs already present.';
    diagnosticsAssessmentImportBundle = null;
    diagnosticsEl('diagnostics-assessment-transfer').classList.add('hidden');
    await refreshUnifiedModelAssessment();
  } catch (error) { diagnosticsAssessmentTransferError(error); }
  finally { button.disabled = false; }
}

function loadDiagnosticsConfig() {
  return fetch('/app/config')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Could not load WebCap configuration.');
        return payload;
      });
    })
    .then(function (cfg) {
      diagnosticsLoadedConfig = normalizeAppConfigShape(cfg);
      return diagnosticsLoadedConfig;
    });
}

function openDiagnosticsModal(tabName) {
  var modal = diagnosticsEl('diagnostics-modal');
  if (!modal) throw new Error('Diagnostics modal markup is missing.');
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');

  return loadDiagnosticsConfig()
    .then(function () {
      setDiagnosticsTab(tabName || diagnosticsActiveTab, false);
    })
    .catch(function (error) {
      reportConsoleError('Diagnostics', error);
      closeDiagnosticsModal();
      throw error;
    });
}

function closeDiagnosticsModal() {
  var modal = diagnosticsEl('diagnostics-modal');
  if (!modal) throw new Error('Diagnostics modal markup is missing.');
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');

  // Diagnostics can contain very large model/evidence trees. Once the modal
  // closes they provide no value to the active workspace, so release them.
  // The unified Assessment retains its own evidence and progress state.
}

function refreshH3CalibrationSettings() {
  var summary = diagnosticsEl('h3-calibration-summary');
  var source = diagnosticsEl('h3-calibration-source');
  var run = diagnosticsEl('h3-calibration-run-btn');
  var stop = diagnosticsEl('h3-calibration-stop-btn');
  var reset = diagnosticsEl('h3-calibration-reset-btn');
  if (!summary || !source || !run || !stop || !reset) throw new Error('H3 calibration Diagnostics markup is incomplete.');

  var calibration = diagnosticsLoadedConfig && diagnosticsLoadedConfig.training && diagnosticsLoadedConfig.training.h3_calibration;
  renderH3CalibrationResults(calibration);
  var results = calibration && calibration.results ? calibration.results : {};
  var hardware = calibration && calibration.hardware;
  summary.textContent = hardware
    ? ('Saved hardware: ' + hardware.gpu_model + ' · ' + hardware.total_vram_mib + ' MiB VRAM · ' + Object.keys(results).length + ' tested candidates.')
    : 'No saved calibration results.';
  reset.classList.toggle('hidden', !calibration);

  fetch('/fs/media_metadata?folder=' + encodeURIComponent(state.folder || ''))
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Could not load calibration source metadata.');
        return payload;
      });
    })
    .then(function (metadataRows) {
      var metadata = {};
      (Array.isArray(metadataRows) ? metadataRows : []).forEach(function (row) {
        metadata[row.file] = { duration: Number(String(row.duration || '').replace('s', '')) };
      });
      source.innerHTML = '';
      var choices = (state.items || []).filter(function (item) {
        var ext = String(item.fileName || '').split('.').pop().toLowerCase();
        var data = metadata[item.fileName];
        return item.hasCaption &&
          ['mp4', 'webm', 'ogg', 'mov', 'mkv', 'avi', 'm4v'].indexOf(ext) !== -1 &&
          data && Number(data.duration) >= 102 / 24;
      }).sort(function (a, b) {
        var ad = Number(metadata[a.fileName].duration || 0);
        var bd = Number(metadata[b.fileName].duration || 0);
        return bd - ad || String(a.fileName).localeCompare(String(b.fileName));
      });
      choices.forEach(function (item) {
        var option = document.createElement('option');
        option.value = item.fileName;
        option.textContent = item.fileName + ' · ' + Number(metadata[item.fileName].duration).toFixed(1) + 's';
        source.appendChild(option);
      });
      run.disabled = !choices.length;
      if (!choices.length) summary.textContent += ' Choose or prepare a captioned video at least 4.25 seconds long.';
    })
    .catch(function (error) {
      reportConsoleError('H3 Calibration', error);
      summary.textContent = 'Could not load calibration source metadata. See Console.';
      run.disabled = true;
    });

  fetch('/fs/h3_probe/status')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Could not read H3 calibration status.');
        return payload;
      });
    })
    .then(function (status) {
      var active = !!(status && status.active);
      stop.classList.toggle('hidden', !active);
      run.classList.toggle('hidden', active);
      if (active) summary.textContent += ' Calibration is running.';
    })
    .catch(function (error) {
      reportConsoleError('H3 Calibration', error);
    });
}

function runH3Calibration(options) {
  options = options || {};
  var fileName = String(options.fileName || '').trim();
  if (!fileName) {
    diagnosticsEl('h3-calibration-summary').textContent = 'Choose a calibration source video.';
    return;
  }
  var run = diagnosticsEl('h3-calibration-run-btn');
  run.disabled = true;
  fetch('/fs/h3_probe/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder: state.folder || '', fileName: fileName })
  }).then(function (response) {
    return response.json().then(function (payload) {
      if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Could not start H3 calibration.');
      return payload;
    });
  }).then(function () {
    reportConsoleInfo('H3 Calibration', 'Calibration started.');
    return loadDiagnosticsConfig();
  }).then(refreshH3CalibrationSettings).catch(function (error) {
    reportConsoleError('H3 Calibration', error);
    diagnosticsEl('h3-calibration-summary').textContent = 'Could not start calibration. See Console.';
    run.disabled = false;
  });
}

function stopH3Calibration() {
  var stop = diagnosticsEl('h3-calibration-stop-btn');
  stop.disabled = true;
  fetch('/fs/h3_probe/stop', { method: 'POST' })
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Could not stop H3 calibration.');
        return payload;
      });
    })
    .then(function () {
      reportConsoleInfo('H3 Calibration', 'Calibration stop requested.');
      return loadDiagnosticsConfig();
    })
    .then(refreshH3CalibrationSettings)
    .catch(function (error) {
      reportConsoleError('H3 Calibration', error);
      diagnosticsEl('h3-calibration-summary').textContent = 'Could not stop calibration. See Console.';
    })
    .finally(function () {
      stop.disabled = false;
    });
}

function resetH3CalibrationSettings() {
  if (!confirm('Reset saved H3 calibration results? Existing probe logs and dataset TOMLs are unchanged.')) return;
  var payload = normalizeAppConfigShape(diagnosticsLoadedConfig || {});
  delete payload.training.h3_calibration;
  HttpModule.postJson('/app/config', payload, function (status, responseText) {
    if (status !== 200) {
      reportConsoleError('H3 Calibration', new Error(getErrorMessage(responseText, 'Could not reset H3 calibration.')));
      return;
    }
    var saved = JSON.parse(responseText);
    diagnosticsLoadedConfig = normalizeAppConfigShape(saved.config || payload);
    refreshH3CalibrationSettings();
  });
}

function renderEnvironmentCheck(payload) {
  var summaryEl = diagnosticsEl('app-settings-environment-summary');
  var resultsEl = diagnosticsEl('app-settings-environment-results');
  if (!payload || !Array.isArray(payload.checks)) {
    summaryEl.textContent = 'Environment check did not return a valid report.';
    resultsEl.innerHTML = '';
    resultsEl.classList.add('hidden');
    return;
  }

  var summary = payload.summary || {};
  var groupOrder = ['core', 'training', 'inference', 'director', 'optional_analysis'];
  var groupLabels = {
    core: 'Core',
    training: 'Training',
    inference: 'Inference',
    director: 'Director',
    optional_analysis: 'Optional Analysis'
  };
  var core = summary.core || {};
  summaryEl.textContent = core.ready
    ? ('WebCap ready · ' + Number(summary.passed || 0) + '/' + Number(summary.total || 0) + ' checks passed')
    : (Number(core.requiredFailures || 0) + ' core issue(s) · ' + Number(summary.passed || 0) + '/' + Number(summary.total || 0) + ' checks passed');

  resultsEl.innerHTML = groupOrder.map(function (groupName) {
    var checks = payload.checks.filter(function (check) { return check.group === groupName; });
    if (!checks.length) return '';
    var groupSummary = summary[groupName] || {};
    var requiredFailures = Number(groupSummary.requiredFailures || 0);
    var optionalFailures = Number(groupSummary.optionalFailures || 0);
    var groupState = requiredFailures
      ? (requiredFailures + ' issue(s)')
      : (optionalFailures ? ('Ready · ' + optionalFailures + ' optional unavailable') : 'Ready');
    var rows = checks.map(function (check) {
      var stateClass = check.ok ? 'ok' : (check.required ? 'failed' : 'optional');
      var detail = check.details ? '<div class="app-settings-environment-detail">' + escapeHtml(check.details) + '</div>' : '';
      var guidance = check.guidance ? '<div class="app-settings-environment-guidance">' + escapeHtml(check.guidance) + '</div>' : '';
      return '<div class="app-settings-environment-check ' + stateClass + '">' +
        '<span class="app-settings-environment-mark">' + (check.ok ? '&#10003;' : '!') + '</span>' +
        '<span><strong>' + escapeHtml(check.message || check.id) + '</strong>' + detail + guidance + '</span>' +
        '</div>';
    }).join('');
    return '<section class="app-settings-environment-group">' +
      '<div class="app-settings-environment-group-header"><strong>' + escapeHtml(groupLabels[groupName] || groupName) + '</strong><span>' + escapeHtml(groupState) + '</span></div>' +
      rows +
      '</section>';
  }).join('');

  resultsEl.classList.remove('hidden');
  diagnosticsEl('app-settings-environment-details').open = !core.ready;
}

function appendRequirementsOutputToConsole(payload) {
  payload = payload && typeof payload === 'object' ? payload : {};
  var command = Array.isArray(payload.command) ? payload.command.join(' ') : '';
  if (command) reportConsoleInfo('Python Requirements', '$ ' + command);
  String(payload.stdout || '').split(/\r?\n/).forEach(function (line) {
    if (line) reportConsoleInfo('Python Requirements', line);
  });
  String(payload.stderr || '').split(/\r?\n/).forEach(function (line) {
    if (line) reportConsoleWarning('Python Requirements', line);
  });
}

function installPythonRequirements() {
  var button = diagnosticsEl('app-settings-environment-install-btn');
  button.disabled = true;
  button.textContent = 'Installing...';
  reportConsoleInfo('Python Requirements', 'Installing / repairing requirements.txt in the current WebCap Python environment...');
  fetch('/app/environment/install-requirements', { method: 'POST' })
    .then(function (response) {
      return response.json().then(function (payload) {
        appendRequirementsOutputToConsole(payload);
        if (!response.ok || !payload.ok) throw new Error(payload && payload.error ? payload.error : 'Python requirements install failed.');
        return payload;
      });
    })
    .then(function () {
      reportConsoleInfo('Python Requirements', 'Install / repair completed successfully.');
      return runEnvironmentCheck();
    })
    .catch(function (error) {
      reportConsoleError('Python Requirements', error);
      diagnosticsEl('app-settings-environment-summary').textContent = 'Requirements install failed. See Console.';
    })
    .finally(function () {
      button.disabled = false;
      button.textContent = 'Install / Repair Python Requirements';
    });
}

function runEnvironmentCheck() {
  var button = diagnosticsEl('app-settings-environment-run-btn');
  var summary = diagnosticsEl('app-settings-environment-summary');
  var results = diagnosticsEl('app-settings-environment-results');
  button.disabled = true;
  summary.textContent = 'Checking...';
  return fetch('/app/environment')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'Environment check failed.');
        return payload;
      });
    })
    .then(renderEnvironmentCheck)
    .catch(function (error) {
      reportConsoleError('Environment Check', error);
      summary.textContent = 'Environment check failed.';
      results.innerHTML = '<div class="app-settings-environment-check failed"><span class="app-settings-environment-mark">!</span><span><strong>' + escapeHtml(error.message || String(error)) + '</strong></span></div>';
      results.classList.remove('hidden');
    })
    .finally(function () {
      button.disabled = false;
    });
}

function refreshDiagnosticsGpuConsumers() {
  var button = diagnosticsEl('diagnostics-gpu-refresh');
  var status = diagnosticsEl('diagnostics-gpu-status');
  var host = diagnosticsEl('diagnostics-gpu-consumers');
  button.disabled = true;
  status.textContent = 'Checking GPU processes…';
  host.replaceChildren();
  return fetch('/app/diagnostics/gpu-consumers')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok) throw new Error(payload.error || 'GPU consumer query failed.');
        return payload;
      });
    })
    .then(function (payload) {
      var consumers = payload.consumers || [];
      status.textContent = consumers.length ? consumers.length + ' CUDA process(es) detected.' : 'No CUDA processes reported.';
      consumers.forEach(function (consumer) {
        var row = document.createElement('div');
        row.className = 'app-settings-environment-result';
        row.textContent = consumer.name + ' · PID ' + consumer.pid + ' · ' +
          (consumer.memoryMiB === null ? 'VRAM unavailable' : consumer.memoryMiB + ' MiB VRAM');
        host.appendChild(row);
      });
    })
    .catch(function (error) {
      status.textContent = 'Unavailable: ' + error.message;
      reportConsoleError('GPU Consumers', error);
    })
    .finally(function () { button.disabled = false; });
}

function wireDiagnosticsUi() {
  diagnosticsEl('shell-diagnostics-btn').onclick = function () { openDiagnosticsModal(); };
  diagnosticsEl('diagnostics-gpu-refresh').onclick = refreshDiagnosticsGpuConsumers;
  diagnosticsEl('diagnostics-close-btn').onclick = closeDiagnosticsModal;
  diagnosticsEl('app-settings-environment-run-btn').onclick = runEnvironmentCheck;
  diagnosticsEl('app-settings-environment-install-btn').onclick = installPythonRequirements;
  diagnosticsEl('h3-calibration-run-btn').onclick = function () {
    runH3Calibration({ fileName: diagnosticsEl('h3-calibration-source').value });
  };
  diagnosticsEl('h3-calibration-stop-btn').onclick = stopH3Calibration;
  diagnosticsEl('h3-calibration-reset-btn').onclick = resetH3CalibrationSettings;
  diagnosticsEl('h3-calibration-console-btn').onclick = showConsolePanel;
  diagnosticsEl('diagnostics-assessment-filter').oninput = diagnosticsAssessmentSortAndFilter;
  diagnosticsEl('diagnostics-assessment-run').onclick = function () {
    try {
      Promise.resolve(runUnifiedModelAssessment()).catch(function (error) {
        diagnosticsEl('diagnostics-assessment-selection').textContent =
          'Assessment failed: ' + String(error.message || error);
        reportConsoleError('Model Assessment', error);
      });
    } catch (error) {
      diagnosticsEl('diagnostics-assessment-selection').textContent =
        'Cannot start assessment: ' + String(error.message || error);
      reportConsoleError('Model Assessment', error);
    }
  };
  diagnosticsEl('diagnostics-assessment-runtime').onchange = function () {
    diagnosticsAssessmentRuntime = this.value;
    diagnosticsAssessmentSortAndFilter();
    diagnosticsAssessmentSyncHeaderSelection();
  };
  diagnosticsEl('diagnostics-assessment-refresh').onclick = function () {
    diagnosticsAssessmentPreviewKey = '';
    refreshUnifiedModelAssessment().catch(function () {});
  };
  diagnosticsEl('diagnostics-assessment-deep').onchange = diagnosticsRefreshSelectionPlan;
  diagnosticsEl('diagnostics-assessment-judge-model').onchange = diagnosticsRefreshSelectionPlan;
  diagnosticsEl('diagnostics-assessment-stop').onclick = stopUnifiedModelAssessment;
  diagnosticsEl('diagnostics-assessment-export').onclick = exportAssessmentResults;
  diagnosticsEl('diagnostics-assessment-import').onclick = function () { diagnosticsEl('diagnostics-assessment-file').click(); };
  diagnosticsEl('diagnostics-assessment-file').onchange = function () { previewAssessmentImport(this.files[0]); this.value = ''; };
  diagnosticsEl('diagnostics-assessment-import-apply').onclick = importAssessmentResults;
  diagnosticsEl('diagnostics-assessment-import-cancel').onclick = function () {
    diagnosticsAssessmentImportBundle = null; diagnosticsEl('diagnostics-assessment-transfer').classList.add('hidden');
  };

  Array.prototype.forEach.call(document.querySelectorAll('[data-diagnostics-tab]'), function (button) {
    button.onclick = function () {
      setDiagnosticsTab(button.getAttribute('data-diagnostics-tab'), false);
    };
    button.onkeydown = function (event) {
      var tabs = ['health', 'assessment', 'h3'];
      var current = tabs.indexOf(button.getAttribute('data-diagnostics-tab'));
      var next = current;
      if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
      else return;
      event.preventDefault();
      setDiagnosticsTab(tabs[next], true);
    };
  });

  diagnosticsEl('diagnostics-modal').addEventListener('mousedown', function (event) {
    if (event.target === diagnosticsEl('diagnostics-modal')) closeDiagnosticsModal();
  });

  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    var modal = diagnosticsEl('diagnostics-modal');
    if (!modal.classList.contains('hidden')) closeDiagnosticsModal();
  });
}

wireDiagnosticsUi();
