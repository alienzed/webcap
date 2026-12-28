// NOTE: This project intentionally uses plain global variables for all state and functions.
// No IIFE, encapsulation, or modular patterns are used by design.
var APP_CONFIG = {};

var DEFAULT_PRIMER_TEMPLATE = [
  'A person {key_phrase }{second_subject }{action, }',
  '{position }{surface, }{body, }',
  '{clothing, }{hair, }{jewelry, }{traits, }{expression, }',
  '{second_subject_traits, }',
  '{background, }{setting, }',
  '{lighting| lighting.}',
  '{viewpoint| view.}'
].join('\n');

function getConfiguredPrimerTemplate(requirements) {
  var appTemplate = APP_CONFIG && APP_CONFIG.primer && typeof APP_CONFIG.primer.template === 'string'
    ? APP_CONFIG.primer.template
    : '';
  var text = String(appTemplate || '');
  if (text.trim()) return text;
  var template = DEFAULT_PRIMER_TEMPLATE;
  var standardKeys = template.match(/\{[a-z_]+/g).map(function (key) { return key.slice(1); });
  var seen = new Set(standardKeys);
  var custom = [];
  (requirements || checklistItems).forEach(function (label) {
    var key = normalizeRequirementPrimerKey(label);
    if (!key || seen.has(key)) return;
    seen.add(key);
    custom.push('{' + key + ', }');
  });
  return template.replace('{clothing, }', custom.join('') + '{clothing, }');
}

function setRuntimeAppConfig(cfg) {
  var previousRequirementsJson = JSON.stringify(
    APP_CONFIG && typeof APP_CONFIG === 'object' && APP_CONFIG.requirements && typeof APP_CONFIG.requirements === 'object'
      ? APP_CONFIG.requirements
      : {}
  );
  var next = (cfg && typeof cfg === 'object') ? JSON.parse(JSON.stringify(cfg)) : {};
  var nextRequirementsJson = JSON.stringify(
    next.requirements && typeof next.requirements === 'object' ? next.requirements : {}
  );
  APP_CONFIG = next;
  window.APP_CONFIG = next;
  DEBUG = !!(next && next.debug);
  if (
    previousRequirementsJson !== nextRequirementsJson &&
    typeof invalidateChecklistRequirementConfiguration === 'function'
  ) {
    invalidateChecklistRequirementConfiguration();
  }
}

// Load config.json synchronously and set ROOT_FOLDER_LABEL
try {
  var xhr = new XMLHttpRequest();
  xhr.open('GET', '/static/config.json', false); // sync
  xhr.send(null);
  if (xhr.status === 200) {
    var config = JSON.parse(xhr.responseText);
    setRuntimeAppConfig(config);
    if (config && config.filesystem && config.filesystem.root) {
      var rootPath = config.filesystem.root;
      ROOT_FOLDER_PATH = String(rootPath || '');
      // Use last segment of root path as label
      ROOT_FOLDER_LABEL = String(rootPath).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    }
  }
} catch (e) {
  setRuntimeAppConfig({});
  console.warn('Failed to load config.json for ROOT_FOLDER_LABEL:', e);
}

window.setRuntimeAppConfig = setRuntimeAppConfig;

function getDirectorModelPreference(_storageKey) {
  return String(APP_CONFIG && APP_CONFIG.director_model || '').trim();
}

function setDirectorModelPreference(_storageKey, modelId) {
  var selected = String(modelId || '').trim();
  if (!APP_CONFIG || typeof APP_CONFIG !== 'object') setRuntimeAppConfig({});
  APP_CONFIG.director_model = selected;
  window.APP_CONFIG = APP_CONFIG;
  window.dispatchEvent(new CustomEvent('webcap:director-model-changed', { detail: { modelId: selected } }));

  HttpModule.postJson('/app/config/director_model', { modelId: selected }, function (status, responseText) {
    if (status === 200) {
      try {
        var payload = JSON.parse(responseText);
        if (payload && payload.config) setRuntimeAppConfig(payload.config);
      } catch (_err) {}
      return;
    }
    var message = 'Failed to save Director model preference.';
    try {
      var failure = JSON.parse(responseText);
      if (failure && failure.error) message = String(failure.error);
    } catch (_err) {}
    console.error(message);
    if (typeof setStatus === 'function') setStatus(message);
  });
  return selected;
}

window.getDirectorModelPreference = getDirectorModelPreference;
window.setDirectorModelPreference = setDirectorModelPreference;

function getVisionModelPreference() {
  return String(APP_CONFIG && APP_CONFIG.vision_model || '').trim();
}

function setVisionModelPreference(modelId) {
  var selected = String(modelId || '').trim();
  if (!APP_CONFIG || typeof APP_CONFIG !== 'object') setRuntimeAppConfig({});
  APP_CONFIG.vision_model = selected;
  window.APP_CONFIG = APP_CONFIG;
  window.dispatchEvent(new CustomEvent('webcap:vision-model-changed', { detail: { modelId: selected } }));

  HttpModule.postJson('/app/config/vision_model', { modelId: selected }, function (status, responseText) {
    if (status === 200) {
      try {
        var payload = JSON.parse(responseText);
        if (payload && payload.config) setRuntimeAppConfig(payload.config);
      } catch (_err) {}
      return;
    }
    var message = 'Failed to save Vision model preference.';
    try {
      var failure = JSON.parse(responseText);
      if (failure && failure.error) message = String(failure.error);
    } catch (_err) {}
    console.error(message);
    if (typeof setStatus === 'function') setStatus(message);
  });
  return selected;
}

window.getVisionModelPreference = getVisionModelPreference;
window.setVisionModelPreference = setVisionModelPreference;

function formatDirectorModelLabel(model) {
  model = model && typeof model === 'object' ? model : {};
  var label = String(model.label || model.modelId || model.id || '').trim();
  var assessment = model.assessment && typeof model.assessment === 'object' ? model.assessment : null;
  if (assessment && assessment.seriousWarning) label = '⚠ ' + label;
  else if (assessment && assessment.limited) label = '△ ' + label;
  var sizeBytes = Number(model.sizeBytes);
  if (!isFinite(sizeBytes) || sizeBytes <= 0) return label;
  return label + ' · ' + (sizeBytes / (1024 * 1024 * 1024)).toFixed(1) + ' GiB';
}

// A missing catalog entry is not permission to change the selected Director.
function selectDirectorModelOption(select, modelId) {
  var wanted = String(modelId || '');
  Array.from(select.options).forEach(function (option) {
    if (option.dataset.directorUnavailable && option.value !== wanted) option.remove();
  });
  if (wanted && !Array.from(select.options).some(function (option) { return option.value === wanted; })) {
    var unavailable = document.createElement('option');
    unavailable.value = wanted;
    unavailable.textContent = wanted + ' (unavailable)';
    unavailable.dataset.directorUnavailable = '1';
    unavailable.disabled = true;
    select.appendChild(unavailable);
  }
  select.value = wanted;
  return select.value;
}

function renderDirectorModelOptions(select, models, selectedId, preserveSelection) {
  if (!select) throw new Error('Director model select is required.');
  models = Array.isArray(models) ? models : [];
  select.innerHTML = '';
  var groups = [];
  models.forEach(function (model) {
    var runtimeId = String(model.runtimeId || 'local');
    var runtimeName = String(model.runtimeName || (runtimeId === 'local' ? 'Local' : runtimeId));
    var group = groups.find(function (item) { return item.id === runtimeId; });
    if (!group) {
      group = { id: runtimeId, name: runtimeName, models: [] };
      groups.push(group);
    }
    group.models.push(model);
  });
  groups.forEach(function (group) {
    var host = document.createElement('optgroup');
    host.label = group.name;
    group.models.forEach(function (model) {
      var option = document.createElement('option');
      option.value = String(model.id || '');
      option.textContent = formatDirectorModelLabel(model);
      var assessment = model.assessment && typeof model.assessment === 'object' ? model.assessment : null;
      if (assessment && assessment.seriousWarning) option.title = 'Assessment found serious generation issues.';
      else if (assessment && assessment.limited) option.title = 'Assessment found reduced long-form output capacity.';
      host.appendChild(option);
    });
    select.appendChild(host);
  });
  var wanted = String(selectedId || '');
  var available = models.some(function (model) { return String(model.id || '') === wanted; });
  if (preserveSelection && wanted) return selectDirectorModelOption(select, wanted);
  select.value = available ? wanted : String((models[0] || {}).id || '');
  return select.value;
}

window.formatDirectorModelLabel = formatDirectorModelLabel;
window.renderDirectorModelOptions = renderDirectorModelOptions;

function formatInferenceElapsedMs(milliseconds) {
  var ms = Number(milliseconds);
  if (!isFinite(ms) || ms < 0) return '';
  var seconds = Math.floor(ms / 1000);
  var hours = Math.floor(seconds / 3600);
  var minutes = Math.floor((seconds % 3600) / 60);
  seconds %= 60;
  if (hours) return hours + 'h ' + minutes + 'm';
  if (minutes) return minutes + 'm ' + String(seconds).padStart(2, '0') + 's';
  return seconds + 's';
}

function formatInferenceProgress(progress) {
  progress = progress && typeof progress === 'object' ? progress : {};
  var parts = [];
  var step = Number(progress.step);
  var steps = Number(progress.steps);
  var percent = Number(progress.percent);
  if (isFinite(step) && isFinite(steps) && step >= 0 && steps > 0) {
    parts.push(String(Math.round(step)) + ' / ' + String(Math.round(steps)) + ' steps');
  }
  if (isFinite(percent) && percent >= 0 && percent <= 100) {
    parts.push(String(Math.round(percent)) + '%');
  }
  return parts.join(' · ');
}

function formatInferenceJobStatus(job) {
  job = job || {};
  var status = String(job.status || '');
  var queuePosition = Number(job.queuePosition || 0);
  if (status === 'backlog') return 'Backlog';
  if (status === 'queued') return 'Queued' + (queuePosition ? ' · #' + queuePosition : '');

  var parts = [];
  if (status === 'starting') parts.push('Starting…');
  else if (status === 'stopping') parts.push('Stopping…');
  else if (status === 'running') parts.push('Generating…');
  else parts.push(status ? status.replace(/_/g, ' ') : 'Generating…');

  var progress = formatInferenceProgress(job.progress);
  if (progress) parts.push(progress);

  var startedAt = Number(job.startedAt || 0);
  if (startedAt > 0) {
    var elapsed = formatInferenceElapsedMs(Date.now() - (startedAt * 1000));
    if (elapsed) parts.push(elapsed);
  }
  return parts.join(' · ');
}

window.formatInferenceElapsedMs = formatInferenceElapsedMs;
window.formatInferenceProgress = formatInferenceProgress;
window.formatInferenceJobStatus = formatInferenceJobStatus;

// Ephemeral LLM timing instrumentation. Browser-memory only by design:
// no localStorage, Story state, queue metadata, or history persistence.
var transientLlmTimingJobs = {};

function transientLlmNowSeconds() {
  return Date.now() / 1000;
}

function transientLlmSeconds(value) {
  var seconds = Number(value);
  if (!isFinite(seconds) || seconds < 0) return '';
  if (seconds < 10) {
    return (Math.round(seconds * 10) / 10).toFixed(seconds < 1 ? 1 : 1).replace(/\.0$/, '') + 's';
  }
  return String(Math.round(seconds)) + 's';
}

function transientLlmOperationLabel(client, operation, status) {
  var key = String(operation || '').trim();
  var labels = {
    expand_concept: 'Expanded concept',
    define_invariants: 'Defined invariants',
    develop_story: 'Developed story',
    repair_scenes: 'Checked / repaired scenes',
    write_prompt: String(client || '') === 'storyboard' ? 'Wrote scene prompt' : 'Expanded prompt',
    refine_prompt: 'Refined prompt',
    analyze_caption_wildcard: 'Generated wildcard caption',
    freeform_chat: 'Director Chat'
  };
  var label = labels[key] || (key ? key.replace(/_/g, ' ') : 'LLM call');
  var jobStatus = String(status || '');
  if (jobStatus === 'failed') label += ' failed';
  else if (['cancelled', 'stopped', 'interrupted'].indexOf(jobStatus) !== -1) label += ' stopped';
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function trackTransientLlmJob(job) {
  if (!job || !job.jobId) return null;
  var jobId = String(job.jobId);
  var entry = transientLlmTimingJobs[jobId];
  if (!entry) {
    entry = {
      jobId: jobId,
      client: String(job.client || ''),
      operation: String(job.operation || ''),
      modelId: String(job.modelId || ''),
      createdAt: Number(job.createdAt) || 0,
      startedAt: Number(job.startedAt) || 0,
      finishedAt: Number(job.finishedAt) || 0,
      phase: '',
      phaseStartedAt: 0,
      phases: {},
      reported: false
    };
    transientLlmTimingJobs[jobId] = entry;
  } else {
    if (job.client) entry.client = String(job.client);
    if (job.operation) entry.operation = String(job.operation);
    if (job.modelId) entry.modelId = String(job.modelId);
    if (Number(job.createdAt) > 0) entry.createdAt = Number(job.createdAt);
    if (Number(job.startedAt) > 0) entry.startedAt = Number(job.startedAt);
    if (Number(job.finishedAt) > 0) entry.finishedAt = Number(job.finishedAt);
  }
  // Enqueue/start is a meaningful event: refresh the existing Activity projection
  // instead of making idle polling aggressive enough to catch short Director jobs.
  if (typeof window.refreshActivityMonitor === 'function' && !entry.activityWakeSent) {
    entry.activityWakeSent = true;
    window.refreshActivityMonitor();
  }
  return entry;
}

function observeTransientLlmActivity(activity) {
  if (!activity || !activity.queue) return;
  var queue = activity.queue;
  var activeJobId = String(queue.activeJobId || '');
  if (!activeJobId) return;
  var jobs = Array.isArray(queue.jobs) ? queue.jobs : [];
  var activeJob = jobs.find(function (job) {
    return String(job && job.jobId || '') === activeJobId;
  });
  var entry = trackTransientLlmJob(activeJob || { jobId: activeJobId });
  if (!entry) return;

  var phase = String(activity.phase || '').trim();
  if (!phase || phase === 'queued' || phase === 'complete' || phase === 'error') return;

  var now = transientLlmNowSeconds();
  if (entry.phase === phase) return;
  if (entry.phase && entry.phaseStartedAt) {
    entry.phases[entry.phase] = Number(entry.phases[entry.phase] || 0) + Math.max(0, now - entry.phaseStartedAt);
  }
  entry.phase = phase;
  entry.phaseStartedAt = now;
}

function transientLlmGenerationSeconds(job, entry, runtimeSeconds) {
  var result = job && job.result && typeof job.result === 'object' ? job.result : {};
  var timings = result.timings && typeof result.timings === 'object' ? result.timings : {};
  var promptMs = Number(timings.prompt_ms);
  var predictedMs = Number(timings.predicted_ms);
  var measured = 0;
  if (isFinite(promptMs) && promptMs > 0) measured += promptMs;
  if (isFinite(predictedMs) && predictedMs > 0) measured += predictedMs;
  var seconds = measured > 0 ? measured / 1000 : Number(entry.phases.generating || 0);
  if (!isFinite(seconds) || seconds <= 0) return 0;
  if (runtimeSeconds > 0 && seconds > runtimeSeconds + 2) return Number(entry.phases.generating || 0);
  return seconds;
}

function reportTransientLlmTiming(job) {
  var entry = trackTransientLlmJob(job);
  if (!entry || entry.reported) return;

  var finishedAt = Number(job && job.finishedAt) || transientLlmNowSeconds();
  if (entry.phase && entry.phaseStartedAt) {
    entry.phases[entry.phase] = Number(entry.phases[entry.phase] || 0) + Math.max(0, finishedAt - entry.phaseStartedAt);
    entry.phase = '';
    entry.phaseStartedAt = 0;
  }

  var createdAt = Number(job && job.createdAt) || entry.createdAt;
  var startedAt = Number(job && job.startedAt) || entry.startedAt;
  var totalSeconds = createdAt > 0 ? Math.max(0, finishedAt - createdAt) : 0;
  var runtimeSeconds = startedAt > 0 ? Math.max(0, finishedAt - startedAt) : totalSeconds;
  var queueSeconds = createdAt > 0 && startedAt > 0 ? Math.max(0, startedAt - createdAt) : 0;
  var loadingSeconds = Math.max(0, Number(entry.phases.loading_model || 0));
  var generatingSeconds = transientLlmGenerationSeconds(job, entry, runtimeSeconds);
  var preparingObserved =
    Math.max(0, Number(entry.phases.preparing || 0)) +
    Math.max(0, Number(entry.phases.freeing_comfy || 0));
  var preparingSeconds = Math.max(0, runtimeSeconds - loadingSeconds - generatingSeconds);
  if (!preparingSeconds && preparingObserved) preparingSeconds = preparingObserved;

  var parts = [];
  if (queueSeconds >= 0.5) parts.push('Queue: ' + transientLlmSeconds(queueSeconds));
  if (preparingSeconds >= 0.5) parts.push('Preparing: ' + transientLlmSeconds(preparingSeconds));
  if (loadingSeconds >= 0.5) parts.push('Loading: ' + transientLlmSeconds(loadingSeconds));
  if (generatingSeconds > 0) parts.push('Generating: ' + transientLlmSeconds(generatingSeconds));
  if (totalSeconds > 0) parts.push('Total: ' + transientLlmSeconds(totalSeconds));

  entry.reported = true;
  var source = entry.client === 'storyboard'
    ? 'Storyboard'
    : (entry.client === 'generate'
      ? 'Generate'
      : (entry.client === 'test' ? 'Test Generations' : (entry.client === 'chat' ? 'Director Chat' : 'LLM')));
  var label = transientLlmOperationLabel(entry.client, entry.operation, job && job.status);
  if (typeof reportConsoleInfo === 'function') {
    reportConsoleInfo(source, label + (parts.length ? ' · ' + parts.join(' · ') : ''));
  }

  window.setTimeout(function () {
    delete transientLlmTimingJobs[entry.jobId];
  }, 30000);
}

window.trackTransientLlmJob = trackTransientLlmJob;
window.observeTransientLlmActivity = observeTransientLlmActivity;
window.reportTransientLlmTiming = reportTransientLlmTiming;

function resetLlmExecution() {
  return fetch('/fs/director/job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'reset' })
  }).then(function (response) {
    return response.json().then(function (payload) {
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(payload && payload.error ? payload.error : 'LLM reset failed.');
      }
      return payload;
    });
  });
}

window.resetLlmExecution = resetLlmExecution;

function debugLog() {
  if (!DEBUG) return;
  if (arguments.length === 1) {
    console.log(arguments[0]);
  } else {
    console.log.apply(console, arguments);
  }
}

function focusFirstModalTextField(modalEl) {
  var modal = typeof modalEl === 'string' ? document.getElementById(modalEl) : modalEl;
  if (!modal) return false;

  setTimeout(function () {
    if (!modal || modal.classList.contains('hidden')) return;

    var fields = modal.querySelectorAll('input[type="text"], input[type="search"], textarea, [contenteditable="true"]');
    var target = null;

    for (var i = 0; i < fields.length; i += 1) {
      var field = fields[i];
      if (!field || field.disabled) continue;
      if (field.closest && field.closest('[hidden]')) continue;
      if (field.getClientRects && !field.getClientRects().length) continue;
      target = field;
      break;
    }

    if (!target) return;

    try {
      target.focus({ preventScroll: true });
    } catch (focusErr) {
      try {
        target.focus();
      } catch (_focusErr) {}
    }
  }, 0);

  return true;
}

var workspaceWorkbenchRefreshFrame = 0;
var workspaceWorkbenchRefreshAfterLoad = false;

function requestWorkspaceWorkbenchRefresh() {
  // This shared script loads before the item details and focused-annotation
  // scripts. A frame scheduled during HTML parsing can run before those
  // required globals exist. Defer the actual refresh until the initial
  // document and all classic feature scripts have finished loading.
  if (document.readyState === 'loading') {
    if (!workspaceWorkbenchRefreshAfterLoad) {
      workspaceWorkbenchRefreshAfterLoad = true;
      document.addEventListener('DOMContentLoaded', function () {
        workspaceWorkbenchRefreshAfterLoad = false;
        requestWorkspaceWorkbenchRefresh();
      }, {once:true});
    }
    return;
  }
  if (workspaceWorkbenchRefreshFrame) return;
  var scheduleFrame = window.requestAnimationFrame || function (callback) {
    return setTimeout(callback, 0);
  };
  workspaceWorkbenchRefreshFrame = scheduleFrame(function () {
    workspaceWorkbenchRefreshFrame = 0;
    if (typeof refreshWorkspaceWorkbenchSurface === 'function') {
      refreshWorkspaceWorkbenchSurface();
      return;
    }
    if (typeof renderChecklistPanel === 'function') {
      renderChecklistPanel();
    }
  });
}

function setStatus(text) {
  ui.statusEl.textContent = text || '';
  appendToConsolePanel(text || '');
}

function getDefaultPrimerTemplate(requirements) {
  return getConfiguredPrimerTemplate(requirements);
}

function recordUndoOperation(op) {
  if (!state || state.undoSuppress || !op || !op.type) return;
  state.undoStack = [op];
}

function restoreUndoMediaSelection(mediaKey, statusText) {
  if (!mediaKey || typeof selectPathMedia !== 'function' || !state || !Array.isArray(state.items)) {
    return false;
  }
  var target = null;
  for (var i = 0; i < state.items.length; i += 1) {
    var item = state.items[i];
    if (item && item.key === mediaKey) {
      target = item;
      break;
    }
  }
  if (!target) return false;
  setTimeout(function () {
    selectPathMedia(target).then(function () {
      if (statusText) setStatus(statusText);
    }).catch(function (err) {
      setStatus(String(err && err.message ? err.message : err));
    });
  }, 0);
  return true;
}

function undoLastOperation() {
  if (!state || !Array.isArray(state.undoStack) || !state.undoStack.length) {
    setStatus('Nothing to undo.');
    return false;
  }
  var op = state.undoStack.pop();
  state.undoSuppress = true;
  try {
    if (op.type === 'rating') {
      setRatingForMediaKey(op.mediaKey, op.previousRating);
      var ratingStatus = op.previousRating > 0 ? 'Undid rating: ' + op.previousRating + ' stars' : 'Undid rating: cleared';
      if (!restoreUndoMediaSelection(op.mediaKey, ratingStatus)) {
        setStatus(ratingStatus);
      }
      return true;
    }
    if (op.type === 'flag') {
      markFlag(op.itemKey, op.previousFlag || '');
      var flagStatus = op.previousFlag ? 'Undid flag: ' + op.previousFlag : 'Undid flag: cleared';
      if (!restoreUndoMediaSelection(op.itemKey, flagStatus)) {
        setStatus(flagStatus);
      }
      return true;
    }
    if (op.type === 'checklist-checked') {
      setChecklistRequirementCheckedForMediaKey(op.mediaKey, op.requirementLabel, !!op.previousValue);
      var checkedStatus = op.previousValue ? 'Undid group reviewed mark.' : 'Undid group reviewed clear.';
      if (!restoreUndoMediaSelection(op.mediaKey, checkedStatus)) {
        setStatus(checkedStatus);
      }
      return true;
    }
    if (op.type === 'checklist-group-delete') {
      var restoredGroup = restoreDeletedChecklistGroup(op);
      if (restoredGroup && focusedAnnotationState.open) {
        focusedAnnotationState.groupIndex = Math.max(0, Math.min(
          checklistItems.length - 1,
          Number(op.index) || 0
        ));
        focusedAnnotationState.groupKey = String(op.requirementLabel || '').trim();
      }
      return restoredGroup;
    }
    if (op.type === 'checklist-tag') {
      if (op.previousValue) {
        assignChecklistTagToMediaKey(op.mediaKey, op.requirementLabel, op.tagText, {
          consumeUnscoped: false
        });
      } else {
        unassignChecklistTagFromMediaKey(op.mediaKey, op.requirementLabel, op.tagText);
        if (op.consumedUnscoped) {
          addTagToMediaKey(op.mediaKey, op.tagText);
        }
      }
      var scopedStatus = op.previousValue
        ? ('Undid group tag removal: ' + op.requirementLabel + ' / ' + op.tagText)
        : ('Undid group tag add: ' + op.requirementLabel + ' / ' + op.tagText);
      if (!restoreUndoMediaSelection(op.mediaKey, scopedStatus)) {
        setStatus(scopedStatus);
      }
      return true;
    }
    if (op.type === 'tag') {
      if (op.previousValue) {
        addTagToMediaKey(op.mediaKey, op.tagText);
      } else if (!op.previousValue) {
        removeTagFromMediaKey(op.mediaKey, op.tagText);
      } else {
        setStatus('Nothing to undo.');
        return false;
      }
      var tagStatus = op.previousValue ? 'Undid tag removal: ' + op.tagText : 'Undid tag add: ' + op.tagText;
      if (!restoreUndoMediaSelection(op.mediaKey, tagStatus)) {
        setStatus(tagStatus);
      }
      return true;
    }
  } finally {
    state.undoSuppress = false;
  }
  setStatus('Nothing to undo.');
  return false;
}

function isBlacklistedSetSubfolderName(name) {
  var n = String(name || '').toLowerCase();
  return n === 'originals' || n === 'auto_dataset' || n === 'src_videos' || n === 'test-generations';
}

// Path-only check: non-root folder path that does not include known
// system or generated-result subfolders at any level.
function isSetFolderPath(path) {
  var value = String(path || '').trim();
  if (!value) return false;
  var parts = value.split(/[\\/]/).filter(Boolean).map(function (p) { return p.toLowerCase(); });
  if (!parts.length) return false;
  return !parts.some(isBlacklistedSetSubfolderName);
}

// Runtime "set context" check used by UI availability rules.
// A folder is actionable as a set only if it passes the path check and
// currently has media items loaded.
function isSetFolderContext(path, mediaItems) {
  if (!isSetFolderPath(path)) return false;
  return Array.isArray(mediaItems) && mediaItems.length > 0;
}

function getCurrentSetMediaFileNames() {
  var seen = {};
  var out = [];
  (state && Array.isArray(state.items) ? state.items : []).forEach(function (item) {
    var fileName = String(item && item.fileName || '').trim();
    var ext = getFileExtension(fileName);
    if (!fileName || !MEDIA_EXTENSIONS[ext] || seen[fileName]) return;
    seen[fileName] = true;
    out.push(fileName);
  });
  return out;
}

function getFileExtension(name) {
  var idx = name.lastIndexOf('.');
  if (idx === -1) {
    return '';
  }
  return name.slice(idx).toLowerCase();
}

function mapAspectRatioToBucket(aspect) {
  if (!aspect) return 'Unknown';
  var norm = String(aspect).replace(/\s/g, '').toLowerCase();
  if (norm === '1:1' || norm === 'square') return 'square';
  if (norm === '4:3') return '4:3';
  if (norm === '3:4') return '3:4';
  if (norm === '16:9') return '16:9';
  if (norm === '9:16') return '9:16';

  var val = 0;
  if (/^[0-9.]+$/.test(norm)) {
    val = parseFloat(norm);
  } else {
    var match = norm.match(/^([0-9]*\.?[0-9]+):([0-9]*\.?[0-9]+)$/);
    if (match) {
      var left = parseFloat(match[1]);
      var right = parseFloat(match[2]);
      if (right > 0) val = left / right;
    }
  }
  if (!isFinite(val) || val <= 0) return 'Unknown';

  if (Math.abs(val - 1.0) < 0.05) return 'square';
  if (Math.abs(val - (4 / 3)) < 0.05) return '4:3';
  if (Math.abs(val - (3 / 4)) < 0.05) return '3:4';
  if (Math.abs(val - (16 / 9)) < 0.05) return '16:9';
  if (Math.abs(val - (9 / 16)) < 0.05) return '9:16';
  return 'Unknown';
}

function hasSupportedAspectBucket(aspect) {
  return mapAspectRatioToBucket(aspect) !== 'Unknown';
}

function getErrorMessage(responseText, fallback) {
  try {
    var data = JSON.parse(responseText);
    return data.error || fallback;
  } catch (e) {
    console.warn('Failed to parse error response as JSON:', e);
    return fallback;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildAutoPrimer(fileName, mediaKey) {
  var primerOptions = statsGetPrimerOptionsFromDom();
  if (!primerOptions || !primerOptions.template.trim()) {
    return '';
  }
  return buildPrimerFromConfig(fileName, mediaKey, primerOptions);
}

function refreshPrimerPreviewForCurrentItem() {
  if (!state || !state.currentItem || !state.currentItem.fileName || !state.currentItem.key || !ui || !ui.editorEl || ui.editorEl.readOnly) {
    return false;
  }
  if (state.currentItem.hasCaption) {
    return false;
  }
  if (typeof state.currentItem.primerPreviewText !== 'string') {
    return false;
  }
  var nextPrimer = String(buildAutoPrimer(state.currentItem.fileName, state.currentItem.key) || '');
  var currentEditorText = String(ui.editorEl.value || '');
  if (currentEditorText !== state.currentItem.primerPreviewText) {
    return false;
  }
  if (currentEditorText === nextPrimer) {
    return false;
  }
  state.currentItem.primerPreviewText = nextPrimer;
  applyEditorTextAndTriggerInput(nextPrimer);
  return true;
}

function refreshCurrentPrimerDerivedUi() {
  refreshPrimerPreviewForCurrentItem();
  updatePrimerCaptionResetUi();
}

function debounceCreate(waitMs) {
  var timer = null;
  return function (callback) {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(callback, waitMs);
  };
}

function getInitialAppTheme() {
  var theme = APP_CONFIG && typeof APP_CONFIG.theme === 'string' ? APP_CONFIG.theme : 'light';
  return String(theme || '').toLowerCase() === 'dark' ? 'dark' : 'light';
}

function getCurrentAppTheme() {
  var theme = '';
  if (document && document.documentElement) {
    theme = document.documentElement.getAttribute('data-theme') || '';
  }
  theme = theme || getInitialAppTheme();
  return String(theme || '').toLowerCase() === 'dark' ? 'dark' : 'light';
}

function updateThemeToggleUi(theme) {
  if (!ui || !ui.themeToggleBtn) return;
  var currentTheme = String(theme || '').toLowerCase() === 'dark' ? 'dark' : 'light';
  var nextTheme = currentTheme === 'dark' ? 'light' : 'dark';
  ui.themeToggleBtn.textContent = nextTheme === 'dark' ? 'Dark' : 'Light';
  ui.themeToggleBtn.title = 'Switch to ' + nextTheme + ' theme';
  ui.themeToggleBtn.setAttribute('aria-pressed', currentTheme === 'dark' ? 'true' : 'false');
  ui.themeToggleBtn.setAttribute('aria-label', 'Switch to ' + nextTheme + ' theme');
}

function applyAppTheme(theme) {
  var nextTheme = String(theme || '').toLowerCase() === 'dark' ? 'dark' : 'light';
  if (document && document.documentElement) {
    document.documentElement.setAttribute('data-theme', nextTheme);
    document.documentElement.style.colorScheme = nextTheme;
  }
  updateThemeToggleUi(nextTheme);
  return nextTheme;
}

function toggleAppTheme() {
  var currentTheme = (document && document.documentElement && document.documentElement.getAttribute('data-theme')) || getInitialAppTheme();
  var nextTheme = String(currentTheme || '').toLowerCase() === 'dark' ? 'light' : 'dark';
  return applyAppTheme(nextTheme);
}

function wireThemeToggleUi() {
  if (ui && ui.themeToggleBtn && !ui.themeToggleBtn.__themeWired) {
    ui.themeToggleBtn.__themeWired = true;
    ui.themeToggleBtn.onclick = function () {
      toggleAppTheme();
    };
  }
  applyAppTheme(getInitialAppTheme());
}

function updateSidebarCollapseUi(collapsed) {
  var toggle = ui && ui.sidebarCollapseToggleBtn;
  if (!toggle) return;
  if (typeof isMediaGridSurfaceOpen === 'function' && isMediaGridSurfaceOpen()) {
    toggle.textContent = '<';
    toggle.title = 'Return to item view';
    toggle.setAttribute('aria-label', 'Return to item view');
    toggle.setAttribute('aria-pressed', 'false');
    return;
  }
  var trainingSidebarHidden = typeof workspaceState !== 'undefined'
    && workspaceState.surface === 'training'
    && workspaceState.sidebarHidden;
  var isHidden = collapsed || trainingSidebarHidden;
  toggle.textContent = isHidden ? '>' : '<';
  toggle.title = isHidden ? 'Expand sidebar' : 'Collapse sidebar';
  toggle.setAttribute('aria-label', isHidden ? 'Expand sidebar' : 'Collapse sidebar');
  toggle.setAttribute('aria-pressed', isHidden ? 'true' : 'false');
}

function setSidebarCollapsed(collapsed) {
  var next = !!collapsed;
  if (ui && ui.appEl) {
    ui.appEl.classList.toggle('left-rail-collapsed', next);
  }
  updateSidebarCollapseUi(next);
  if (typeof renderPreviewHeaderMeta === 'function') renderPreviewHeaderMeta();
  requestWorkspaceWorkbenchRefresh();
  return next;
}

function toggleSidebarCollapsed() {
  var next = !(ui && ui.appEl && ui.appEl.classList.contains('left-rail-collapsed'));
  return setSidebarCollapsed(next);
}

function wireSidebarCollapseUi() {
  if (ui && ui.sidebarCollapseToggleBtn && !ui.sidebarCollapseToggleBtn.__sidebarCollapseWired) {
    ui.sidebarCollapseToggleBtn.__sidebarCollapseWired = true;
    ui.sidebarCollapseToggleBtn.onclick = function () {
      if (typeof isMediaGridSurfaceOpen === 'function' && isMediaGridSurfaceOpen() && typeof closeMediaGridSurface === 'function') {
        closeMediaGridSurface();
        return;
      }
      if (typeof workspaceState !== 'undefined'
          && workspaceState.surface === 'training'
          && typeof trainingWorkspaceState !== 'undefined'
          && trainingWorkspaceState.entryMode === 'global') {
        workspaceState.sidebarHidden = !workspaceState.sidebarHidden;
        if (typeof syncWorkspaceSurfaceUi === 'function') syncWorkspaceSurfaceUi();
        return;
      }
      toggleSidebarCollapsed();
    };
  }
  setSidebarCollapsed(false);
}

window.applyAppTheme = applyAppTheme;
window.toggleAppTheme = toggleAppTheme;
window.wireThemeToggleUi = wireThemeToggleUi;
window.getCurrentAppTheme = getCurrentAppTheme;
window.setSidebarCollapsed = setSidebarCollapsed;
window.toggleSidebarCollapsed = toggleSidebarCollapsed;
window.wireSidebarCollapseUi = wireSidebarCollapseUi;
window.refreshCurrentPrimerDerivedUi = refreshCurrentPrimerDerivedUi;
window.requestWorkspaceWorkbenchRefresh = requestWorkspaceWorkbenchRefresh;

wireThemeToggleUi();
wireSidebarCollapseUi();


// Network helper functions
var HttpModule = {
  get: function(url, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.onreadystatechange = function() {
      if (xhr.readyState === 4) {
        callback(xhr.status, xhr.responseText);
      }
    };
    xhr.send();
  },
  postJson: function(url, data, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onreadystatechange = function() {
      if (xhr.readyState === 4) {
        callback(xhr.status, xhr.responseText);
      }
    };
    xhr.send(JSON.stringify(data));
  },
  postFormData: function(url, formData, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.onreadystatechange = function() {
      if (xhr.readyState === 4) {
        callback(xhr.status, xhr.responseText);
      }
    };
    xhr.send(formData);
  }
};

// Save caption text for a given folder/media/text (atomic, stateless)
function saveCaptionDirect(folder, media, text, mediaKey, options) {
  var opts = options || {};
  return new Promise(function (resolve, reject) {
    HttpModule.postJson('/caption/save', {
      folder: folder,
      media: media,
      text: text || ''
    }, function(status, responseText) {
      if (status === 200) {
        var hasCaption = !!(text && text.trim().length);
        setStatus((hasCaption ? 'Saved: ' : 'Cleared: ') + (media || '').replace(/\.[^.]+$/, '.txt'));
        var updatedKey = null;
        var previousHasCaption = false;
        var updatesCurrentFolder = String((state && state.folder) || '') === String(folder || '');
        // Update state
        if (updatesCurrentFolder) {
          for (var i = 0; i < state.items.length; i++) {
            if (state.items[i].fileName === media) {
              previousHasCaption = !!state.items[i].hasCaption;
              state.items[i].caption = text;
              updatedKey = state.items[i].key;
              break;
            }
          }
        }
        updatedKey = updatedKey || mediaKey || '';
        if (
          updatesCurrentFolder &&
          hasCaption &&
          updatedKey
        ) {
          commitChecklistGroupDescriptorSnapshotsForMediaKey(updatedKey);
        } else if (
          updatesCurrentFolder &&
          !hasCaption &&
          updatedKey &&
          previousHasCaption
        ) {
          clearChecklistDescriptorSnapshotsForMediaKey(updatedKey);
        }
        if (updatesCurrentFolder) {
          for (var j = 0; j < state.items.length; j++) {
            if (state.items[j].fileName === media) {
              state.items[j].hasCaption = hasCaption;
              if (hasCaption) state.items[j].primerPreviewText = null;
              break;
            }
          }
          if (state.currentItem && state.currentItem.fileName === media) {
            state.currentItem.caption = text;
            state.currentItem.hasCaption = hasCaption;
            if (hasCaption) state.currentItem.primerPreviewText = null;
          }
        }
        if (
          updatesCurrentFolder &&
          updatedKey &&
          (hasCaption || previousHasCaption)
        ) {
          saveMediaAnnotationState(updatedKey);
        }
        // Toggle class on row
        if (updatesCurrentFolder) {
          var row = ui.mediaListEl.querySelector('[data-type="media"][data-key="' + (updatedKey || mediaKey) + '"]');
          if (row) row.classList.toggle('empty-caption', !hasCaption);
          updatePrimerCaptionResetUi();
          if (!opts.skipRenderFileList && typeof renderFileList === 'function') {
            renderFileList();
          }
        }
        resolve();
        return;
      }
      reject(new Error(getErrorMessage(responseText, 'Could not save caption')));
    });
  });
}

// Save config file directly (for autosave and manual save from preview pane)
function saveConfigDirect(folder, file, text) {
  return new Promise(function (resolve, reject) {
    HttpModule.postJson('/fs/save_config', {
      folder: folder,
      file: file,
      text: text || ''
    }, function(status, responseText) {
      if (status === 200) {
        setStatus('Config saved.');
        resolve();
        return;
      }
      reject(new Error(getErrorMessage(responseText, 'Could not save config')));
    });
  });
}

// Save caption text for the current media item (fully global, fail-loudly)
function savePathCaption() {
  var mediaItem = state.currentItem;
  // Guard: only save if currentItem matches the visible editor context
  if (!mediaItem || !mediaItem.fileName || ui.editorEl.getAttribute('readonly')) {
    throw new Error('savePathCaption: invalid or stale mediaItem');
  }
  // Skip saving if editor contains only the primer caption
  var primer = '';
  if (mediaItem.fileName) {
    primer = buildAutoPrimer(mediaItem.fileName, mediaItem.key);
  }
  var editorValue = ui.editorEl.value || '';
  if (
    typeof mediaItem.primerPreviewText === 'string' &&
    editorValue === mediaItem.primerPreviewText
  ) {
    debugLog('[savePathCaption] Skipped save: editor contains WebCap primer preview');
    return Promise.resolve();
  }
  if (primer && editorValue.trim() === primer.trim()) {
    debugLog('[savePathCaption] Skipped save: editor contains only primer caption');
    return Promise.resolve();
  }
  // Skip saving if caption hasn't changed
  var currentCaption = mediaItem.caption || '';
  if (editorValue === currentCaption) {
    debugLog('[savePathCaption] Skipped save: caption unchanged');
    return Promise.resolve();
  }
  return saveCaptionDirect(state.folder, mediaItem.fileName, editorValue, mediaItem.key);
}

// Legacy/manual save entrypoint used by multiple UI paths.
// Returns a Promise and supports both caption and config editor modes.
function saveCurrentCaption() {
  if (state.currentItem && state.currentItem.fileName) {
    try {
      return Promise.resolve(savePathCaption());
    } catch (err) {
      return Promise.reject(err);
    }
  }
  if (state.currentConfigFile && state.currentConfigFile.file) {
    var cfgFolder = state.currentConfigFile.folder || state.folder || '';
    return saveConfigDirect(cfgFolder, state.currentConfigFile.file, ui.editorEl.value || '');
  }
  try {
    return Promise.resolve(savePathCaption());
  } catch (err) {
    return Promise.reject(err);
  }
}

function openDirectorRequestInspector(request, title) {
  if (!request || !Array.isArray(request.messages)) throw new Error('LLM request diagnostic has no messages.');
  var dialog = document.getElementById('director-request-inspector');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'director-request-inspector';
    dialog.setAttribute('aria-label', 'LLM request');
    dialog.style.cssText = 'width:min(760px,94vw);max-height:85vh;padding:0;border:1px solid #8888;border-radius:10px;background:var(--panel,#24262b);color:var(--text,#eee);';
    dialog.innerHTML = '<header style="padding:12px 15px;display:flex;justify-content:space-between;border-bottom:1px solid #8885"><strong data-title>LLM Request</strong><button data-close type="button" aria-label="Close">×</button></header><section data-body style="max-height:67vh;overflow:auto;padding:12px 15px"></section><footer style="display:flex;justify-content:flex-end;gap:8px;padding:10px 15px;border-top:1px solid #8885"><button data-copy type="button">Copy full request</button><button data-done type="button">Close</button></footer>';
    document.body.appendChild(dialog);
    dialog.querySelector('[data-close]').onclick = function () { dialog.close(); };
    dialog.querySelector('[data-done]').onclick = function () { dialog.close(); };
  }
  dialog.querySelector('[data-title]').textContent = title || 'LLM Request';
  var body = dialog.querySelector('[data-body]');
  body.replaceChildren();
  var total = document.createElement('p');
  total.style.cssText = 'margin:0 0 12px;opacity:.75;font-size:13px';
  total.textContent = request.messages.length + ' messages · exact captured request';
  body.appendChild(total);
  request.messages.forEach(function (message, index) {
    var details = document.createElement('details');
    details.style.cssText = 'margin-bottom:8px;border:1px solid #8886;border-radius:7px;overflow:hidden';
    details.open = index === 0;
    var summary = document.createElement('summary');
    summary.style.cssText = 'cursor:pointer;padding:9px 11px;font-weight:600;font-size:13px';
    var content = String(message.content || '');
    summary.textContent = (index + 1) + '. ' + String(message.role || 'message').toUpperCase() + ' · ' + content.length.toLocaleString() + ' characters';
    var pre = document.createElement('pre');
    pre.style.cssText = 'margin:0;padding:11px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:auto;font:12px/1.5 Consolas,monospace;border-top:1px solid #8885;background:#8881';
    pre.textContent = content;
    details.append(summary, pre);
    body.appendChild(details);
  });
  dialog.querySelector('[data-copy]').onclick = function () {
    navigator.clipboard.writeText(JSON.stringify(request.messages, null, 2)).catch(function (error) {
      if (typeof window.reportConsoleError === 'function') window.reportConsoleError('LLM request copy', error);
      else throw error;
    });
  };
  if (dialog.open) dialog.close();
  dialog.showModal();
}
