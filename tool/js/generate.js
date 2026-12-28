(function () {
  'use strict';

  var TAKE_BATCH_SIZE = 5;
  var promptAssistantInstructionHistory;
  var takeDetailsPopover = null;

  var generateState = {
    models: [],
    unavailableModels: [],
    formInitialized: false,
    modelId: getGenerateModelPreference(),
    lorasByModel: {},
    lorasEnabledByModel: {},
    loraProfileCache: {},
    loraMode: 'selected',
    sweepSelections: {},
    sweepSubmissionSerial: 0,
    promptLibrary: { items: [], open: false, activeId: '', selectedId: '', query: '' },
    director: {
      models: [],
      modelId: '',
      available: false,
      busy: false,
      previousPrompt: null,
      status: '',
      activityTimer: 0,
      activityStartedAt: 0,
      activityHistory: [],
      activityLastMemory: null,
      activityLoadBaseline: null,
      activityLoadModelId: '',
      activitySlotSample: null,
      jobId: '',
      requestDiagnostic: null
    },
    trackedJobIds: [],
    results: [],
    viewMode: 'create',
    activeResultKey: '',
    inspectedResult: null,
    navigationVersion: 0,
    activePendingJobId: '',
    pendingJobsById: {},
    pendingJobActions: {},
    freshDraft: false,
    editorMode: 'working',
    workingSnapshot: null,
    workingDraftDirty: false,
    workingEditSerial: 0,
    loadedSnapshot: null,
    loadedLabel: '',
    takesCollapsed: false,
    takesVisibleCount: TAKE_BATCH_SIZE,
    open: false
  };

  function el(id) { return document.getElementById(id); }

  function setGeneratePromptText(text) {
    var field = el('generate-prompt');
    var revisions = window.webcapTextareaRevisions;
    var previous = field.value;
    var hadHistory = !!revisions.history(revisions.identity(field));
    field.value = String(text == null ? '' : text);
    if (hadHistory) revisions.recordChange(field, previous);
    else revisions.captureInitial(field);
  }

  function requestJson(url, options) {
    return fetch(url, options || {}).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error((payload && payload.error) || 'Generate request failed.');
        }
        return payload;
      });
    });
  }

  function postJson(url, payload) {
    return requestJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
  }

  function getGenerateModelPreference() {
    return String(window.APP_CONFIG && window.APP_CONFIG.generate_model || '').trim();
  }

  function setGenerateModelPreference(modelId) {
    var selected = String(modelId || '').trim();
    if (!window.APP_CONFIG || typeof window.APP_CONFIG !== 'object') window.APP_CONFIG = {};
    window.APP_CONFIG.generate_model = selected;
    postJson('/app/config/generate_model', { modelId: selected }).catch(function (err) {
      reportError(err, 'Could not save Base Model preference');
    });
    return selected;
  }

  function currentModel() {
    return generateState.models.find(function (model) {
      return String(model.id) === String(generateState.modelId);
    }) || null;
  }

  function reportError(err, uiMessage) {
    var message = String(err && err.message ? err.message : err);
    if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Generate', message);
    else console.error('[Generate]', err);
    if (uiMessage) setStatus(uiMessage, 'error');
  }

  function conciseGenerateError(err, fallback) {
    var message = String(err && err.message ? err.message : err);
    if (/ComfyUI|127\\.0\\.0\\.1[^\\n]*8188|port 8188/i.test(message)) return 'ComfyUI unavailable';
    if (message === 'Choose a Base Model.') return 'Choose a Base Model';
    if (message === 'Enter a generation prompt.') return 'Prompt required';
    return String(fallback || 'Generation failed');
  }

  function setStatus(message, tone) {
    var status = el('generate-status');
    if (!status) return;
    var text = String(message || '').trim();
    status.textContent = text;
    status.classList.toggle('hidden', !text);
    status.classList.toggle('is-error', tone === 'error');
    status.title = tone === 'error' ? 'See Console for details.' : '';
  }

  function trackGenerateJob(jobId) {
    var id = String(jobId || '').trim();
    if (!id || generateState.trackedJobIds.indexOf(id) !== -1) return;
    generateState.trackedJobIds.push(id);
  }

  function untrackGenerateJob(jobId) {
    var id = String(jobId || '').trim();
    generateState.trackedJobIds = generateState.trackedJobIds.filter(function (value) { return value !== id; });
  }

  function adoptGenerateJobsFromQueue(queue) {
    var jobs = queue && Array.isArray(queue.jobs) ? queue.jobs : [];
    jobs.forEach(function (job) {
      if (String(job && job.client || '') !== 'generate') return;
      var status = String(job.status || '');
      if (['queued', 'backlog', 'starting', 'running', 'stopping'].indexOf(status) === -1) return;
      trackGenerateJob(job.jobId);
    });
  }

  function queuedGenerateJobs(queue) {
    var jobs = queue && Array.isArray(queue.jobs) ? queue.jobs : [];
    return jobs.filter(function (job) {
      return String(job && job.client || '') === 'generate' &&
        ['queued', 'backlog'].indexOf(String(job.status || '')) !== -1;
    });
  }

  function syncCancelQueuedButton(queue) {
    var button = el('generate-cancel-queued-btn');
    if (!button) throw new Error('Generations Cancel Queued control is missing.');
    var pending = queuedGenerateJobs(
      queue || (typeof window.getInferenceQueueSnapshot === 'function' ? window.getInferenceQueueSnapshot() : null)
    );
    button.classList.toggle('hidden', !pending.length);
    button.disabled = !pending.length;
    button.textContent = pending.length > 1 ? 'Cancel Queued (' + pending.length + ')' : 'Cancel Queued';
    button.title = pending.length
      ? 'Cancel ' + pending.length + ' queued Generations job' + (pending.length === 1 ? '' : 's')
      : 'No queued Generations jobs';
  }

  function cancelQueuedGenerateJobs() {
    var queue = typeof window.getInferenceQueueSnapshot === 'function' ? window.getInferenceQueueSnapshot() : null;
    var pending = queuedGenerateJobs(queue);
    if (!pending.length) {
      syncCancelQueuedButton(queue);
      return Promise.resolve();
    }

    var button = el('generate-cancel-queued-btn');
    button.disabled = true;
    return Promise.all(pending.map(function (job) {
      return postJson('/fs/inference', { operation: 'cancel', jobId: String(job.jobId || '') });
    })).then(function () {
      return typeof window.refreshInferenceQueue === 'function' ? window.refreshInferenceQueue() : null;
    }).catch(function (err) {
      reportError(err, 'Cancel queued failed');
      return typeof window.refreshInferenceQueue === 'function' ? window.refreshInferenceQueue() : null;
    }).then(function (queueAfter) {
      syncCancelQueuedButton(queueAfter);
    });
  }

  function selectedLoras(modelId) {
    var id = String(modelId || '');
    if (!Array.isArray(generateState.lorasByModel[id])) generateState.lorasByModel[id] = [];
    return generateState.lorasByModel[id];
  }

  function fixedLorasEnabled(modelId) {
    return generateState.lorasEnabledByModel[String(modelId || '')] !== false;
  }

  function enabledFixedLoras(modelId) {
    return fixedLorasEnabled(modelId) ? selectedLoras(modelId).filter(function (item) { return item.enabled !== false; }) : [];
  }

  function loraFolder(name) {
    var normalized = String(name || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    var index = normalized.lastIndexOf('/');
    return index === -1 ? '' : normalized.slice(0, index);
  }

  function sweepFolders(model) {
    var seen = {};
    availableSweepLoras(model).forEach(function (name) {
      seen[loraFolder(name)] = true;
    });
    return Object.keys(seen).sort(function (left, right) {
      if (!left) return -1;
      if (!right) return 1;
      return left.localeCompare(right, undefined, { sensitivity: 'base' });
    });
  }

  function availableSweepLoras(model) {
    var fixed = selectedLoras(String(model && model.id || '')).map(function (item) {
      return String(item.name || '').replace(/\\/g, '/').toLowerCase();
    });
    return (model && Array.isArray(model.loras) ? model.loras : []).filter(function (name) {
      return fixed.indexOf(String(name || '').replace(/\\/g, '/').toLowerCase()) === -1;
    });
  }

function sweepLoras(model, folder) {
    return availableSweepLoras(model).filter(function (name) { return loraFolder(name) === String(folder || ''); });
  }

  function sweepSelectionMap(model) {
    var id = String(model && model.id || '');
    if (!Object.prototype.hasOwnProperty.call(generateState.sweepSelections, id)) generateState.sweepSelections[id] = {};
    var selected = generateState.sweepSelections[id];
    var available = availableSweepLoras(model);
    Object.keys(selected).forEach(function (name) {
      if (available.indexOf(name) === -1) delete selected[name];
    });
    return selected;
  }

  function selectedSweepLoras(model) {
    var selected = sweepSelectionMap(model);
    return availableSweepLoras(model).filter(function (name) { return selected[name] === true; });
  }

  function setSweepSelection(model, name, selected) {
    if (availableSweepLoras(model).indexOf(name) === -1) throw new Error('Sweep LoRA is not available for this Base Model.');
    var selections = sweepSelectionMap(model);
    if (selected) selections[name] = true;
    else delete selections[name];
  }

  function addSweepFolder(model, folder) {
    var names = sweepLoras(model, folder);
    if (!names.length) throw new Error('No eligible LoRAs in the selected folder.');
    var selections = sweepSelectionMap(model);
    names.forEach(function (name) { selections[name] = true; });
    renderSweep();
  }

  function clearSweepSelections() {
    var model = currentModel();
    generateState.sweepSelections[String(model && model.id || '')] = {};
    renderSweep();
  }

  function syncSweepSelectionState() {
    var selectedNames = selectedSweepLoras(currentModel());
    var summary = el('generate-sweep-summary');
    var clearButton = el('generate-sweep-clear');
    if (!summary || !clearButton) throw new Error('Generate Sweep selection controls are missing.');
    summary.textContent = selectedNames.length + ' LoRA' + (selectedNames.length === 1 ? '' : 's') + ' selected for Sweep';
    clearButton.disabled = selectedNames.length === 0;
    syncGenerateRunLabel();
  }

  function syncGenerateRunLabel() {
    var button = el('generate-run-btn');
    if (!button) return;
    var submitBusy = button.dataset.generateSubmitBusy === '1';
    if (generateState.loraMode !== 'sweep') {
      button.textContent = 'Generate';
      button.disabled = generateState.director.busy || submitBusy;
      return;
    }
    var count = selectedSweepLoras(currentModel()).length +
      (el('generate-sweep-base') && el('generate-sweep-base').checked ? 1 : 0);
    button.textContent = count ? 'Generate Sweep (' + count + ')' : 'Generate Sweep';
    button.disabled = generateState.director.busy || submitBusy || count === 0;
  }

  function renderSweep() {
    var model = currentModel();
    var folderSelect = el('generate-sweep-folder');
    var host = el('generate-sweep-list');
    if (!folderSelect || !host) throw new Error('Generate Sweep controls are missing.');
    var folders = sweepFolders(model);
    folderSelect.innerHTML = '<option value="__add_folder__">+ Add folder…</option>' + folders.map(function (value) {
      return '<option value="' + escapeHtml(value) + '">' + escapeHtml(value || '(Root)') + '</option>';
    }).join('');
    folderSelect.value = '__add_folder__';
    folderSelect.disabled = !folders.length;
    host.innerHTML = selectedSweepLoras(model).map(function (name) {
      var leaf = String(name || '').split('/').pop();
      var parent = loraFolder(name);
      return '<div class="generate-sweep-row" title="' + escapeHtml(name) + '">' +
        '<span class="generate-sweep-row-copy"><strong>' + escapeHtml(leaf) + '</strong>' +
          (parent ? '<small>' + escapeHtml(parent) + '</small>' : '') + '</span>' +
        '<button type="button" class="generate-lora-icon generate-lora-remove" data-generate-sweep-remove="' +
          escapeHtml(name) + '" aria-label="Remove ' + escapeHtml(name) + ' from Sweep" title="Remove from Sweep">×</button>' +
      '</div>';
    }).join('');
    syncSweepSelectionState();
  }

  function setLoraMode(mode) {
    var selectedMode = mode === 'sweep' ? 'sweep' : 'selected';
    if (generateState.loraMode !== selectedMode) closeGenerateLoraPicker();
    generateState.loraMode = selectedMode;

    var selectedTab = el('generate-lora-selected-tab');
    var sweepTab = el('generate-lora-sweep-tab');
    var selectedPanel = el('generate-lora-selected-panel');
    var sweepPanel = el('generate-lora-sweep-panel');
    if (!selectedTab || !sweepTab || !selectedPanel || !sweepPanel) throw new Error('Generate LoRA mode controls are missing.');

    selectedTab.classList.toggle('active', selectedMode === 'selected');
    sweepTab.classList.toggle('active', selectedMode === 'sweep');
    selectedTab.setAttribute('aria-pressed', selectedMode === 'selected' ? 'true' : 'false');
    sweepTab.setAttribute('aria-pressed', selectedMode === 'sweep' ? 'true' : 'false');
    sweepPanel.classList.toggle('hidden', selectedMode !== 'sweep');
    if (selectedMode === 'sweep') renderSweep();
    else syncGenerateRunLabel();
  }

  function syncGenerateHeaderModel() {
    var header = el('app-header-generate-model');
    if (!header) throw new Error('Generations header Base Model selector is missing.');
    header.value = generateState.modelId;
  }

  function populateModelSelector() {
    var select = el('generate-model');
    if (!select) return;
    var previousModelId = select.value;
    var draft = ['generate-prompt', 'generate-aspect', 'generate-dimensions', 'generate-megapixels', 'generate-duration', 'generate-sampling-mode', 'generate-seed'].map(function (id) {
      var node = el(id);
      return {node: node, value: node.value};
    });
    select.innerHTML = generateState.models.map(function (model) {
      return '<option value="' + escapeHtml(model.id) + '">' + escapeHtml(model.label) + '</option>';
    }).join('');
    var selected = generateState.models.some(function (model) { return model.id === generateState.modelId; })
      ? generateState.modelId
      : String((generateState.models.find(function (model) { return model.default; }) || generateState.models[0] || {}).id || '');
    generateState.modelId = selected;
    select.value = selected;
    var header = el('app-header-generate-model');
    if (!header) throw new Error('Generations header Base Model selector is missing.');
    header.innerHTML = select.innerHTML;
    syncGenerateHeaderModel();
    if (generateState.editorMode === 'working' && selected !== getGenerateModelPreference()) setGenerateModelPreference(selected);
    renderModelForm();
    if (generateState.formInitialized && previousModelId === selected) {
      draft.forEach(function (field) {
        if (field.node.id === 'generate-sampling-mode' && field.value) {
          field.node.innerHTML = workflowModeOptions(currentModel().modes, field.value, escapeHtml);
        } else field.node.value = field.value;
      });
    }
  }

  function fieldVisible(name) {
    var model = currentModel();
    return !!model && Array.isArray(model.settings) && model.settings.indexOf(name) !== -1;
  }

  function normalizeGenerateSamplingMode(value) {
    var mode = String(value || 'classic');
    if (mode === 'current' || mode === 'single' || mode === 'turbo') return 'classic';
    if (mode === 'no_turbo') return 'quality';
    return mode;
  }

  window.updateGenerateWorkflowModes = function (catalogue) {
    generateState.models.forEach(function (model) {
      model.modes = catalogue.filter(function (mode) { return mode.modelId === model.id; });
      var settings = model.settings || [];
      if (model.modes.length > 1 && !settings.includes('samplingMode')) settings.push('samplingMode');
      if (model.id !== 'minimax_h3' && model.modes.length <= 1) model.settings = settings.filter(function (name) { return name !== 'samplingMode'; });
    });
    var model = currentModel();
    if (!model) return;
    var select = el('generate-sampling-mode');
    select.innerHTML = workflowModeOptions(model.modes, select.value || (model.modes[0] || {}).id, escapeHtml);
    el('generate-field-samplingMode').classList.toggle('hidden', !fieldVisible('samplingMode'));
  };

  function renderModelForm() {
    var model = currentModel();
    if (!model) return;
    syncGenerateHeaderModel();

    ['aspectRatio', 'megapixels', 'duration', 'samplingMode', 'dimensions', 'seed'].forEach(function (name) {
      var node = el('generate-field-' + name);
      if (node) node.classList.toggle('hidden', !fieldVisible(name));
    });

    var aspect = el('generate-aspect');
    if (aspect) {
      var aspects = (model.settingOptions && model.settingOptions.aspectRatio) || [];
      aspect.innerHTML = aspects.map(function (value) {
        return '<option value="' + escapeHtml(value) + '">' + escapeHtml(value) + '</option>';
      }).join('');
      aspect.value = String((model.defaultSettings || {}).aspectRatio || '');
    }

    var dimensions = el('generate-dimensions');
    if (dimensions) {
      var options = (model.settingOptions && model.settingOptions.dimensions) || [];
      dimensions.innerHTML = options.map(function (value) {
        return '<option value="' + escapeHtml(value) + '">' + escapeHtml(String(value).trim()) + '</option>';
      }).join('');
      dimensions.value = String((model.defaultSettings || {}).dimensions || '');
    }

    if (el('generate-megapixels')) el('generate-megapixels').value = String((model.defaultSettings || {}).megapixels || '');
    if (el('generate-duration')) el('generate-duration').value = String((model.defaultSettings || {}).duration || '');
    var mode = String((model.defaultSettings || {}).samplingMode || ((model.modes || [])[0] || {}).id || 'classic');
    el('generate-sampling-mode').innerHTML = workflowModeOptions(model.modes, mode, escapeHtml);
    if (el('generate-seed')) el('generate-seed').value = '-1';

    var prompt = el('generate-prompt');
    if (prompt && (!prompt.value.trim() || prompt.dataset.modelId !== model.id)) {
      setGeneratePromptText(model.defaultPrompt || '');
      prompt.dataset.modelId = model.id;
    }

    var referencePanel = el('generate-references');
    if (referencePanel) referencePanel.classList.toggle('hidden', !(model.references || []).length);
    ['first_frame', 'last_frame'].forEach(function (role) {
      var field = el('generate-reference-' + role + '-field');
      if (field) field.classList.toggle('hidden', (model.references || []).indexOf(role) === -1);
    });

    renderLoras();
    setLoraMode(generateState.loraMode);
  }

  function loadGenerateLoraProfile(name) {
    var cache = generateState.loraProfileCache;
    if (Object.prototype.hasOwnProperty.call(cache, name)) return;
    cache[name] = {loading: true};
    requestJson('/fs/generate/lora/profile?name=' + encodeURIComponent(name))
      .then(function (payload) {
        cache[name] = {profile: payload.modelProfile || null};
        if (generateState.open && el('generate-lora-picker-menu').classList.contains('hidden')) renderLoras();
      }).catch(function (err) {
        cache[name] = {error: String(err.message || err)};
        if (typeof window.reportConsoleWarning === 'function') {
          window.reportConsoleWarning('Generate', 'LoRA metadata unavailable for ' + name + ': ' + cache[name].error);
        }
      });
  }

  function generateLoraOrder() {
    var model = currentModel();
    return (model && Array.isArray(model.loras) ? model.loras : []).slice().sort(function (a, b) {
      return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  function generateLoraNeighbor(name, direction, replacingIndex) {
    var entries = generateLoraOrder();
    var index = entries.indexOf(name);
    var folder = loraFolder(name);
    var selected = selectedLoras(generateState.modelId);
    if (index === -1) return '';
    for (var next = index + direction; next >= 0 && next < entries.length; next += direction) {
      if (loraFolder(entries[next]) !== folder) break;
      if (!selected.some(function (item, i) { return i !== replacingIndex && item.name === entries[next]; })) return entries[next];
    }
    return '';
  }

  function replaceGenerateLora(index, name) {
    var items = selectedLoras(generateState.modelId);
    if (!items[index]) throw new Error('Selected LoRA no longer exists.');
    if (items.some(function (item, i) { return i !== index && item.name.toLowerCase() === name.toLowerCase(); })) return false;
    items[index].name = name;
    renderLoras();
    return true;
  }

  function renderLoras() {
    var host = el('generate-lora-list');
    if (!host) throw new Error('Generate LoRA list is missing.');
    var items = selectedLoras(generateState.modelId);
    el('generate-lora-count').textContent = '(' + items.length + ')';
    el('generate-lora-master-enabled').checked = fixedLorasEnabled(generateState.modelId);
    host.classList.toggle('generate-loras-bypassed', !fixedLorasEnabled(generateState.modelId));
    host.innerHTML = items.length ? items.map(function (item, index) {
      var prev = generateLoraNeighbor(item.name, -1, index);
      var next = generateLoraNeighbor(item.name, 1, index);
      var entry = generateState.loraProfileCache[item.name];
      var enriched = entry && entry.profile && entry.profile.enrichment;
      var description = enriched && String(enriched.description || '').trim() || '';
      var terms = enriched && Array.isArray(enriched.trainedWords) ? enriched.trainedWords : [];
      var groups = enriched && enriched.promptOptions || {};
      var hasOptions = Object.keys(groups).some(function (key) {
        return Array.isArray(groups[key]) && groups[key].length > 1;
      });
      return '<div class="generate-lora-item">' +
        '<div class="generate-lora-row' + (item.enabled === false ? ' generate-lora-inactive' : '') + '" data-generate-lora-index="' + index + '">' +
          '<input type="checkbox" class="generate-lora-enabled" data-generate-lora-enabled="' + index + '" aria-label="Enable LoRA ' + escapeHtml(item.name) + '"' + (item.enabled !== false ? ' checked' : '') + '>' +
          '<button type="button" class="generate-lora-name" data-generate-lora-replace="' + index +
          '" title="Change LoRA: ' + escapeHtml(item.name) + '" aria-expanded="false">' + escapeHtml(item.name) + '</button>' +
          '<div class="generate-lora-arrows">' +
            '<button type="button" data-generate-lora-step="-1" data-generate-lora-for="' + index +
              '" title="' + (prev ? 'Previous: ' + escapeHtml(prev) : 'No previous LoRA in folder') + '"' +
              (prev ? '' : ' disabled') + ' aria-label="Previous LoRA">‹</button>' +
            '<button type="button" data-generate-lora-step="1" data-generate-lora-for="' + index +
              '" title="' + (next ? 'Next: ' + escapeHtml(next) : 'No next LoRA in folder') + '"' +
              (next ? '' : ' disabled') + ' aria-label="Next LoRA">›</button>' +
          '</div>' +
          '<button type="button" class="generate-lora-icon" data-generate-lora-profile="' + index +
            '" title="' + escapeHtml(description || 'Open LoRA metadata') + '" aria-label="Open LoRA metadata">ⓘ</button>' +
          '<input type="number" min="-2" max="2" step="0.05" value="' + escapeHtml(String(item.strength)) +
            '" data-generate-lora-strength="' + index + '" aria-label="LoRA strength" title="LoRA strength">' +
          '<button type="button" class="generate-lora-icon generate-lora-remove" data-generate-lora-remove="' + index +
            '" title="Remove LoRA" aria-label="Remove LoRA">×</button>' +
        '</div>' +
        ((terms.length || hasOptions) ?
          '<div class="generate-lora-extras">' +
          (terms.length ? '<button type="button" class="review-captions-btn" data-generate-lora-insert-phrases="' +
            index + '" title="Insert model key phrases at the prompt cursor">Insert phrases</button>' : '') +
          (hasOptions ? '<button type="button" class="review-captions-btn" data-generate-lora-insert-options="' +
            index + '" title="Insert model wildcard options at the prompt cursor">Insert options</button>' : '') +
          '</div>' : '') + '</div>';
    }).join('') : '';
    items.forEach(function (item) { loadGenerateLoraProfile(item.name); });
    renderSweep();
  }

  function refreshLoraCatalog() {
    closeGenerateLoraPicker();
    var button = el('generate-lora-refresh');
    if (!button) throw new Error('Generations LoRA refresh control is missing.');
    var originalLabel = button.textContent;
    button.disabled = true;
    button.textContent = 'Refreshing…';
    return requestJson('/fs/generate/capabilities').then(function (payload) {
      if (payload.available === false) throw new Error(payload.error || 'ComfyUI unavailable.');

      var freshById = {};
      (payload.models || []).forEach(function (model) {
        freshById[String(model.id || '')] = model;
      });

      var currentId = String(generateState.modelId || '');
      if (currentId && !freshById[currentId]) {
        throw new Error('Current Base Model is unavailable while refreshing LoRAs.');
      }

      generateState.models.forEach(function (model) {
        var fresh = freshById[String(model.id || '')];
        if (!fresh) return;
        model.loras = Array.isArray(fresh.loras) ? fresh.loras.slice() : [];
        model.baseLoras = Array.isArray(fresh.baseLoras) ? fresh.baseLoras.slice() : [];
      });

      generateState.loraProfileCache = {};
      renderLoras();
    }).catch(function (err) {
      reportError(err, 'LoRA refresh failed');
    }).then(function () {
      button.disabled = false;
      button.textContent = originalLabel;
    });
  }

  var generateLoraReplaceIndex = -1;
  var generateLoraPickerTarget = 'fixed';

  function generateLoraNamesMatching(query) {
    var needle = String(query || '').trim().toLowerCase();
    var sweepNames = generateLoraPickerTarget === 'sweep' ? new Set(availableSweepLoras(currentModel())) : null;
    return generateLoraOrder().filter(function (name) {
      return (!needle || name.toLowerCase().indexOf(needle) !== -1) &&
        (!sweepNames || sweepNames.has(name));
    });
  }

  function setGenerateLoraPickerActive(index) {
    var options = Array.prototype.slice.call(el('generate-lora-picker-options').querySelectorAll('[data-generate-lora-option]'));
    var next = options.length ? Math.max(0, Math.min(index, options.length - 1)) : -1;
    el('generate-lora-picker-menu').dataset.activeIndex = String(next);
    options.forEach(function (option, i) { option.classList.toggle('active', i === next); });
    if (next >= 0) options[next].scrollIntoView({ block: 'nearest' });
  }

  function renderGenerateLoraPickerMenu() {
    var picker = el('generate-lora-picker'), menu = el('generate-lora-picker-menu');
    var names = generateLoraNamesMatching(picker.value);
    var selected = generateLoraPickerTarget === 'sweep'
      ? selectedSweepLoras(currentModel())
      : selectedLoras(generateState.modelId).map(function (item) { return item.name; });
    el('generate-lora-picker-options').innerHTML = names.length ? names.map(function (name) {
      var picked = selected.some(function (item) { return item.toLowerCase() === name.toLowerCase(); });
      return '<button type="button" class="generate-lora-picker-option" data-generate-lora-option="' + escapeHtml(name) +
        '" role="option" aria-selected="' + picked + '" title="' + escapeHtml(name) + '">' +
        '<span class="generate-lora-picker-option-label">' + escapeHtml(name) + '</span>' +
        '<span class="generate-lora-picker-option-state">' + (picked ? '✓ Selected' : generateLoraReplaceIndex < 0 ? '+ Add' : 'Select') + '</span></button>';
    }).join('') : '<div class="generate-lora-picker-empty">No matching LoRAs</div>';
    menu.classList.remove('hidden');
    var anchor = menu.parentNode === el('generate-lora-picker-wrap') ? el('generate-lora-picker-trigger') :
      menu.parentNode === el('generate-sweep-picker-wrap') ? el('generate-sweep-picker-trigger') : menu.parentNode;
    var rect = anchor.getBoundingClientRect();
    var below = Math.max(0, window.innerHeight - rect.bottom - 8), above = Math.max(0, rect.top - 8);
    var opensUp = below < 190 && above > below;
    menu.classList.toggle('opens-up', opensUp);
    menu.style.maxHeight = Math.max(80, Math.min(260, Math.floor((opensUp ? above : below) - 8))) + 'px';
    picker.setAttribute('aria-expanded', 'true');
    setGenerateLoraPickerActive(0);
  }

  function closeGenerateLoraPicker() {
    var menu = el('generate-lora-picker-menu'), wrap = el('generate-lora-picker-wrap');
    menu.classList.add('hidden');
    menu.classList.remove('opens-up');
    menu.style.maxHeight = '';
    menu.dataset.activeIndex = '-1';
    el('generate-lora-picker').setAttribute('aria-expanded', 'false');
    el('generate-lora-picker-trigger').setAttribute('aria-expanded', 'false');
    el('generate-sweep-picker-trigger').setAttribute('aria-expanded', 'false');
    var active = el('generate-lora-list').querySelector('[data-generate-lora-replace][aria-expanded="true"]');
    if (active) active.setAttribute('aria-expanded', 'false');
    wrap.appendChild(menu);
    generateLoraReplaceIndex = -1;
    generateLoraPickerTarget = 'fixed';
  }

  function openGenerateLoraPicker(index, target) {
    closeGenerateLoraPicker();
    generateLoraReplaceIndex = index;
    generateLoraPickerTarget = target === 'sweep' ? 'sweep' : 'fixed';
    var menu = el('generate-lora-picker-menu');
    if (generateLoraPickerTarget === 'sweep') {
      el('generate-sweep-picker-wrap').appendChild(menu);
      el('generate-sweep-picker-trigger').setAttribute('aria-expanded', 'true');
    } else if (index >= 0) {
      var row = el('generate-lora-list').querySelector('[data-generate-lora-index="' + index + '"]');
      if (!row) throw new Error('Selected LoRA row is missing.');
      row.appendChild(menu);
      row.querySelector('[data-generate-lora-replace]').setAttribute('aria-expanded', 'true');
    } else {
      el('generate-lora-picker-trigger').setAttribute('aria-expanded', 'true');
    }
    el('generate-lora-picker').value = '';
    renderGenerateLoraPickerMenu();
    el('generate-lora-picker').focus();
  }

  function chooseGenerateLora(name) {
    var wanted = String(name || '').toLowerCase();
    var found = generateLoraNamesMatching('').find(function (candidate) { return candidate.toLowerCase() === wanted; });
    if (!found) throw new Error('Selected LoRA is no longer available.');
    if (generateLoraPickerTarget === 'sweep') {
      var model = currentModel();
      var isSelected = selectedSweepLoras(model).indexOf(found) !== -1;
      if (!noteGenerateEditorEdit(false)) return;
      var activeIndex = Number(el('generate-lora-picker-menu').dataset.activeIndex || 0);
      setSweepSelection(model, found, !isSelected);
      renderSweep();
      // Keep the shared picker open and its active option stable for multi-selection.
      renderGenerateLoraPickerMenu();
      setGenerateLoraPickerActive(activeIndex);
      el('generate-lora-picker').focus();
      return;
    }
    var selected = selectedLoras(generateState.modelId);
    var existing = selected.findIndex(function (item) { return item.name.toLowerCase() === wanted; });
    var index = generateLoraReplaceIndex;
    closeGenerateLoraPicker();
    if (existing >= 0) {
      var existingRow = el('generate-lora-list').querySelector('[data-generate-lora-replace="' + existing + '"]');
      if (existingRow) existingRow.focus();
      return;
    }
    if (!noteGenerateEditorEdit(false)) return;
    if (index >= 0) replaceGenerateLora(index, found);
    else { selected.push({name: found, strength: 0.9}); renderLoras(); }
    var button = el('generate-lora-list').querySelector('[data-generate-lora-replace="' + (index >= 0 ? index : selected.length - 1) + '"]');
    if (button) button.focus();
  }

  function handleGenerateLoraPickerKeydown(event) {
    var menu = el('generate-lora-picker-menu');
    if (event.key === 'Escape') { event.preventDefault(); closeGenerateLoraPicker(); return; }
    var options = Array.prototype.slice.call(el('generate-lora-picker-options').querySelectorAll('[data-generate-lora-option]'));
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setGenerateLoraPickerActive(Number(menu.dataset.activeIndex || 0) + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter' && options.length) {
      event.preventDefault();
      chooseGenerateLora(options[Math.max(0, Number(menu.dataset.activeIndex || 0))].dataset.generateLoraOption);
    }
  }

  function collectSettings() {
    var settings = {};
    if (fieldVisible('aspectRatio')) settings.aspectRatio = el('generate-aspect').value;
    if (fieldVisible('megapixels')) settings.megapixels = el('generate-megapixels').value;
    if (fieldVisible('duration')) settings.duration = el('generate-duration').value;
    if (fieldVisible('samplingMode')) settings.samplingMode = el('generate-sampling-mode').value;
    if (fieldVisible('dimensions')) settings.dimensions = el('generate-dimensions').value;
    if (fieldVisible('seed')) settings.seed = el('generate-seed').value;
    return settings;
  }

  // The existing form is the sole editor. Keep only two in-memory snapshots,
  // including live File objects from reference pickers (no localStorage).
  var generateEditorFieldIds = [
    'generate-aspect', 'generate-dimensions', 'generate-megapixels',
    'generate-duration', 'generate-sampling-mode', 'generate-seed'
  ];
  function captureGenerateEditorSnapshot() {
    var fields = {};
    generateEditorFieldIds.forEach(function (id) { fields[id] = el(id).value; });
    var references = {};
    ['first_frame', 'last_frame'].forEach(function (role) {
      var input = el('generate-reference-' + role);
      references[role] = input.files && input.files.length ? input.files[0] : null;
    });
    return {
      modelId: generateState.modelId,
      prompt: el('generate-prompt').value,
      promptModelId: el('generate-prompt').dataset.modelId || '',
      fields: fields,
      lorasByModel: JSON.parse(JSON.stringify(generateState.lorasByModel)),
      lorasEnabledByModel: Object.assign({}, generateState.lorasEnabledByModel),
      loraMode: generateState.loraMode,
      sweepSelections: JSON.parse(JSON.stringify(generateState.sweepSelections)),
      references: references,
      promptLibraryActiveId: generateState.promptLibrary.activeId,
      directorPreviousPrompt: generateState.director.previousPrompt
    };
  }

  function applyGenerateEditorSnapshot(saved) {
    if (!saved) throw new Error('Generation editor snapshot is missing.');
    if (!generateState.models.some(function (model) { return model.id === saved.modelId; })) {
      throw new Error('Saved editor Base Model is not available: ' + saved.modelId);
    }
    closeGenerateLoraPicker();
    generateState.modelId = saved.modelId;
    el('generate-model').value = saved.modelId;
    syncGenerateHeaderModel();
    generateState.lorasByModel = JSON.parse(JSON.stringify(saved.lorasByModel));
    generateState.lorasEnabledByModel = Object.assign({}, saved.lorasEnabledByModel || {});
    generateState.loraMode = saved.loraMode;
    generateState.sweepSelections = JSON.parse(JSON.stringify(saved.sweepSelections || {}));
    renderModelForm();
    setGeneratePromptText(saved.prompt);
    el('generate-prompt').dataset.modelId = saved.promptModelId || saved.modelId;
    generateEditorFieldIds.forEach(function (id) { el(id).value = saved.fields[id]; });
    ['first_frame', 'last_frame'].forEach(function (role) {
      var input = el('generate-reference-' + role);
      input.value = '';
      var file = saved.references[role];
      if (file) {
        var transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
      }
      syncReferenceDropzone(role);
    });
    generateState.promptLibrary.activeId = saved.promptLibraryActiveId;
    generateState.director.previousPrompt = saved.directorPreviousPrompt;
    setPromptLibraryOpen(false);
    renderDirector();
  }

  function renderGenerateEditorTabs() {
    var loaded = generateState.editorMode === 'loaded';
    var working = el('generate-editor-working');
    var take = el('generate-editor-loaded');
    working.classList.toggle('active', !loaded);
    take.classList.toggle('active', loaded);
    working.setAttribute('aria-pressed', loaded ? 'false' : 'true');
    take.setAttribute('aria-pressed', loaded ? 'true' : 'false');
    take.disabled = !generateState.loadedSnapshot;
    el('generate-editor-use-working').classList.toggle('hidden', !loaded);
    el('generate-new-btn').classList.toggle('hidden', loaded);
    syncGenerateHeaderModel();
    var label = el('generate-editor-loaded-caption');
    label.classList.toggle('hidden', !loaded);
    label.textContent = loaded ? generateState.loadedLabel : '';
  }

  // Loaded is a historical reference; an edit forks a Working draft, not the Take.
  function promoteLoadedTakeToWorking(keepSeed) {
    if (generateState.editorMode !== 'loaded') return true;
    if (generateState.workingDraftDirty && !window.confirm(
      'Working has unsent edits. Replace them with changes from this Take? Cancel preserves Working and restores the original Take.')) {
      applyGenerateEditorSnapshot(generateState.loadedSnapshot);
      renderGenerateEditorTabs();
      return false;
    }
    generateState.editorMode = 'working';
    if (!keepSeed) el('generate-seed').value = '-1';
    generateState.workingSnapshot = captureGenerateEditorSnapshot();
    generateState.workingDraftDirty = true;
    ++generateState.workingEditSerial;
    renderGenerateEditorTabs();
    return true;
  }

  function noteGenerateEditorEdit(keepSeed) {
    if (generateState.editorMode === 'loaded') return promoteLoadedTakeToWorking(keepSeed);
    generateState.workingDraftDirty = true;
    ++generateState.workingEditSerial;
    return true;
  }

  function markSubmittedWorkingDraft(mode, serial) {
    if (mode === 'working' && generateState.workingEditSerial === serial)
      generateState.workingDraftDirty = false;
  }

  function switchGenerateEditorMode(mode) {
    if (mode !== 'working' && mode !== 'loaded') throw new Error('Unknown Generations editor tab: ' + mode);
    if (generateState.director.busy) throw new Error('Finish Prompt Assistant before switching configurations.');
    ++pendingRestoreSelection;
    if (mode === generateState.editorMode) return;
    if (mode === 'loaded' && !generateState.loadedSnapshot) throw new Error('Select a Take to load it.');
    if (generateState.editorMode === 'working')
      generateState.workingSnapshot = captureGenerateEditorSnapshot();
    applyGenerateEditorSnapshot(generateState[mode + 'Snapshot']);
    generateState.editorMode = mode;
    renderGenerateEditorTabs();
  }

  function loadGenerateTakeIntoEditor(result) {
    if (generateState.director.busy) throw new Error('Finish Prompt Assistant before loading a Take.');
    if (generateState.editorMode === 'working')
      generateState.workingSnapshot = captureGenerateEditorSnapshot();
    // A new Loaded Take is a clean independent recipe. Never inherit another
    // slot's LoRAs for other models or its Sweep folder/checklist selections.
    generateState.lorasByModel = {};
    generateState.lorasEnabledByModel = {};
    generateState.loraMode = 'selected';
    generateState.sweepSelections = {};
    restoreResultConfiguration(result);
    // Loaded keeps the recorded seed; only a new Working fork starts randomized.
    generateState.editorMode = 'loaded';
    generateState.loadedSnapshot = captureGenerateEditorSnapshot();
    var missingReferences = result.references && Object.keys(result.references).length;
    generateState.loadedLabel = String(result.modelId || 'Take') +
      (result.jobId ? ' · ' + result.jobId : '') +
      (missingReferences ? ' · Reselect saved reference images before generating' : '');
    renderGenerateEditorTabs();
  }

  function useLoadedAsWorking() {
    if (generateState.editorMode !== 'loaded') throw new Error('Select the Loaded Take tab first.');
    promoteLoadedTakeToWorking(false);
  }

  function restoreResultConfiguration(result) {
    if (generateState.director.busy) throw new Error('Wait for Prompt Assistant to finish before restoring a generation configuration.');
    if (!result) throw new Error('Generation result is required.');
  
    var resultModelId = String(result.modelId || '');
    var model = generateState.models.find(function (item) { return String(item.id) === resultModelId; });
    if (model) {
      generateState.modelId = resultModelId;
      el('generate-model').value = resultModelId;
      syncGenerateHeaderModel();
      renderModelForm();
    } else if (resultModelId) {
      var unavailable = 'Saved Take uses unavailable Base Model: ' + resultModelId + '. Its settings cannot be restored.';
      if (typeof window.reportConsoleWarning === 'function') window.reportConsoleWarning('Generate', unavailable);
      setStatus(unavailable, 'error');
    }
  
    var prompt = el('generate-prompt');
    setGeneratePromptText(result.sourcePrompt || result.resolvedPrompt || '');
    prompt.dataset.modelId = resultModelId || String(generateState.modelId || '');
    if (model) {
      var settings = result.settings && typeof result.settings === 'object' ? result.settings : {};
      var fields = [
        ['aspectRatio', 'generate-aspect'],
        ['megapixels', 'generate-megapixels'],
        ['duration', 'generate-duration'],
        ['samplingMode', 'generate-sampling-mode'],
        ['dimensions', 'generate-dimensions'],
        ['seed', 'generate-seed']
      ];
      var missing = [];
      fields.forEach(function (entry) {
        if (!fieldVisible(entry[0])) return;
        var control = el(entry[1]);
        if (!control) throw new Error('Generation setting control is missing: ' + entry[1]);
        var value = Object.prototype.hasOwnProperty.call(settings, entry[0]) ? settings[entry[0]]
          : (entry[0] === 'seed' ? result.seed : undefined);
        if (value === undefined || value === null || value === '') {
          missing.push(entry[0]);
          return;
        }
        if (entry[0] === 'samplingMode') control.innerHTML = workflowModeOptions(currentModel().modes, normalizeGenerateSamplingMode(value), escapeHtml);
        else control.value = String(value);
      });
      if (missing.length && typeof window.reportConsoleWarning === 'function') {
        window.reportConsoleWarning('Generate', 'Saved Take has no values for: ' + missing.join(', ') + '. Model defaults remain in those fields.');
      }
  
      if (!Array.isArray(result.loras) && typeof window.reportConsoleWarning === 'function') {
        window.reportConsoleWarning('Generate', 'Saved Take has no LoRA metadata; cannot verify its applied LoRAs.');
      }
      generateState.lorasEnabledByModel[resultModelId] = true;
      generateState.lorasByModel[resultModelId] = Array.isArray(result.loras)
        ? result.loras.map(function (item) {
            var strength = Number(item.strength);
            return { name: String(item.name || ''), strength: isFinite(strength) ? strength : 1 };
          }).filter(function (item) { return item.name; })
        : [];
      setLoraMode('selected');
      renderLoras();
    }
  
    // Browser file inputs cannot be prepopulated. Never reuse files left from a different Take.
    ['first_frame', 'last_frame'].forEach(function (role) {
      el('generate-reference-' + role).value = '';
      syncReferenceDropzone(role);
    });
    if (result.references && Object.keys(result.references).length) {
      var message = 'This Take used saved reference images. Select those images again before generating.';
      if (typeof window.reportConsoleWarning === 'function') window.reportConsoleWarning('Generate', message);
      setStatus(message);
    }
  
    generateState.promptLibrary.activeId = '';
    generateState.director.previousPrompt = null;
    setDirectorStatus('');
    renderDirector();
  }

  function uploadReference(file) {
    var body = new FormData();
    body.append('file', file);
    return requestJson('/fs/generate/reference', { method: 'POST', body: body }).then(function (payload) {
      return payload.reference.path;
    });
  }

  function cleanupUploadedReferences(paths) {
    var values = Array.isArray(paths) ? paths.filter(Boolean) : [];
    if (!values.length) return Promise.resolve();
    return postJson('/fs/generate/reference/cleanup', { paths: values }).catch(function (err) {
      if (typeof window.reportConsoleError === 'function') {
        window.reportConsoleError(
          'Generate',
          'Could not clean abandoned Generate reference uploads: ' +
            String(err && err.message ? err.message : err)
        );
      }
    });
  }

  function syncReferenceDropzone(role) {
    var input = el('generate-reference-' + role);
    var zone = document.querySelector('[data-generate-reference-dropzone="' + role + '"]');
    var name = document.querySelector('[data-generate-reference-name="' + role + '"]');
    var clear = document.querySelector('[data-generate-reference-clear="' + role + '"]');
    if (!input || !zone || !name || !clear) throw new Error('Generate reference dropzone markup is missing for ' + role + '.');
    var file = input.files && input.files[0];
    zone.classList.toggle('has-file', !!file);
    name.textContent = file ? file.name : 'No file selected';
    clear.classList.toggle('hidden', !file);
    clear.disabled = input.disabled;
  }

  function setReferenceInputFile(input, file) {
    if (!file) return;
    if (file.type && file.type.indexOf('image/') !== 0) {
      window.alert('Reference files must be images.');
      return;
    }
    var transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function bindReferenceDropzones() {
    ['first_frame', 'last_frame'].forEach(function (role) {
      var input = el('generate-reference-' + role);
      var zone = document.querySelector('[data-generate-reference-dropzone="' + role + '"]');
      var clear = document.querySelector('[data-generate-reference-clear="' + role + '"]');
      if (!input || !zone || !clear) throw new Error('Generate reference dropzone markup is missing for ' + role + '.');

      input.addEventListener('change', function () { syncReferenceDropzone(role); });
      ['dragenter', 'dragover'].forEach(function (eventName) {
        zone.addEventListener(eventName, function (event) {
          event.preventDefault();
          if (input.disabled) return;
          zone.classList.add('is-dragover');
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        });
      });
      zone.addEventListener('dragleave', function (event) {
        if (!event.relatedTarget || !zone.contains(event.relatedTarget)) zone.classList.remove('is-dragover');
      });
      zone.addEventListener('drop', function (event) {
        event.preventDefault();
        zone.classList.remove('is-dragover');
        if (input.disabled) return;
        setReferenceInputFile(input, event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]);
      });
      clear.addEventListener('click', function () {
        input.value = '';
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      syncReferenceDropzone(role);
    });
  }

  function captureReferenceFiles(model) {
    var files = {};
    (model && Array.isArray(model.references) ? model.references : []).forEach(function (role) {
      var input = el('generate-reference-' + role);
      var file = input && input.files && input.files[0];
      if (file) files[role] = file;
    });
    return files;
  }

  function uploadReferenceFiles(referenceFiles) {
    var files = referenceFiles && typeof referenceFiles === 'object' ? referenceFiles : {};
    var references = {};
    var uploadedPaths = [];
    var chain = Promise.resolve();

    Object.keys(files).forEach(function (role) {
      var file = files[role];
      chain = chain.then(function () {
        return uploadReference(file).then(function (path) {
          references[role] = path;
          uploadedPaths.push(path);
        });
      });
    });

    return chain.then(function () {
      return references;
    }).catch(function (err) {
      return cleanupUploadedReferences(uploadedPaths).then(function () {
        throw err;
      });
    });
  }

  function collectReferences() {
    return uploadReferenceFiles(captureReferenceFiles(currentModel()));
  }

  function promptLibraryItem(promptId) {
    return generateState.promptLibrary.items.find(function (item) {
      return String(item.id || '') === String(promptId || '');
    }) || null;
  }

  function renderPromptLibraryPreview() {
    var item = promptLibraryItem(generateState.promptLibrary.selectedId);
    text(el('generate-prompt-library-preview-title'), item ? item.name : 'Select a prompt');
    text(el('generate-prompt-library-preview-content'), item ?
      String(item.prompt || '') : 'Choose a saved prompt to preview its full text.');
    el('generate-prompt-library-preview-use').disabled = !item;
  }

  function selectPromptLibraryItem(promptId) {
    if (!promptLibraryItem(promptId)) throw new Error('Saved prompt no longer exists.');
    generateState.promptLibrary.selectedId = String(promptId);
    Array.prototype.forEach.call(
      el('generate-prompt-library-list').querySelectorAll('[data-generate-prompt-preview]'),
      function (button) {
        var selected = button.dataset.generatePromptPreview === String(promptId);
        button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        button.closest('.generate-prompt-library-item').classList.toggle('is-selected', selected);
      });
    renderPromptLibraryPreview();
  }

  function renderPromptLibrary() {
    var host = el('generate-prompt-library-list');
    if (!host) throw new Error('Generate Prompt Library markup is missing.');
    var query = String(generateState.promptLibrary.query || '').trim().toLowerCase();
    var items = generateState.promptLibrary.items.filter(function (item) {
      if (!query) return true;
      return (String(item.name || '') + '\n' + String(item.prompt || '')).toLowerCase().indexOf(query) !== -1;
    });
    if (!items.some(function (item) { return String(item.id) === generateState.promptLibrary.selectedId; }))
      generateState.promptLibrary.selectedId = '';
    if (!items.length) {
      host.innerHTML = '<div class="generate-prompt-library-empty">' + (query ? 'No saved prompts match your search.' : 'No saved prompts yet.') + '</div>';
      renderPromptLibraryPreview();
      return;
    }
    host.innerHTML = items.map(function (item) {
      var selected = String(item.id) === generateState.promptLibrary.selectedId;
      var preview = String(item.prompt || '').replace(/\s+/g, ' ').trim();
      if (preview.length > 150) preview = preview.slice(0, 147) + '…';
      return '<article class="generate-prompt-library-item' + (selected ? ' is-selected' : '') + '">' +
        '<button type="button" class="generate-prompt-library-use" data-generate-prompt-preview="' + escapeHtml(item.id) +
        '" aria-pressed="' + (selected ? 'true' : 'false') + '"><strong>' + escapeHtml(item.name) +
        '</strong><span>' + escapeHtml(preview) + '</span></button>' +
        '<div class="generate-prompt-library-item-actions">' +
          '<button type="button" class="review-captions-btn" data-generate-prompt-rename="' + escapeHtml(item.id) + '">Rename</button>' +
          '<button type="button" class="review-captions-btn generate-prompt-library-delete" data-generate-prompt-delete="' + escapeHtml(item.id) + '">Delete</button>' +
        '</div></article>';
    }).join('');
    renderPromptLibraryPreview();
    syncPromptAssistantDependencies();
  }

  function refreshPromptLibrary() {
    return requestJson('/fs/generate/prompts').then(function (payload) {
      generateState.promptLibrary.items = Array.isArray(payload.prompts) ? payload.prompts : [];
      renderPromptLibrary();
      return generateState.promptLibrary.items;
    });
  }

  function setPromptLibraryOpen(open) {
    var dialog = el('generate-prompt-library');
    var button = el('generate-prompt-library-open');
    if (!dialog || !button) throw new Error('Generate Prompt Library markup is missing.');
    if (!open) {
      if (dialog.open) dialog.close();
      generateState.promptLibrary.open = false;
      button.classList.remove('active');
      button.setAttribute('aria-pressed', 'false');
      return Promise.resolve();
    }
    if (dialog.open) return Promise.resolve();
    generateState.promptLibrary.selectedId = generateState.promptLibrary.activeId || '';
    generateState.promptLibrary.open = true;
    button.classList.add('active');
    button.setAttribute('aria-pressed', 'true');
    dialog.showModal();
    return refreshPromptLibrary().then(function () {
      if (dialog.open) el('generate-prompt-library-search').focus();
    }).catch(function (err) {
      reportError(err, 'Prompt Library failed');
      text(el('generate-prompt-library-list'), 'Unable to load saved prompts.');
    });
  }

  function suggestedPromptName(prompt) {
    var firstLine = String(prompt || '').split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
    if (!firstLine) return 'Saved Prompt';
    return firstLine.length > 72 ? firstLine.slice(0, 69) + '…' : firstLine;
  }

  function saveCurrentPrompt() {
    var prompt = String(el('generate-prompt').value || '').trim();
    if (!prompt) throw new Error('Enter a prompt before saving it.');
    var current = promptLibraryItem(generateState.promptLibrary.activeId);
    var name = window.prompt('Prompt name', current ? String(current.name || '') : suggestedPromptName(prompt));
    if (name === null) return Promise.resolve();
    name = String(name || '').trim();
    if (!name) throw new Error('Prompt name is required.');
    return postJson('/fs/generate/prompt', { id: current ? current.id : '', name: name, prompt: prompt }).then(function (payload) {
      generateState.promptLibrary.activeId = String(payload.prompt && payload.prompt.id || '');
      return refreshPromptLibrary();
    }).catch(function (err) { reportError(err, 'Save prompt failed'); });
  }

  function usePromptLibraryItem(promptId) {
    var item = promptLibraryItem(promptId);
    if (!item) throw new Error('Saved prompt is missing from the Prompt Library.');
    if (!noteGenerateEditorEdit(false)) return;
    var prompt = el('generate-prompt');
    setGeneratePromptText(item.prompt || '');

    generateState.promptLibrary.activeId = String(item.id || '');
    generateState.director.previousPrompt = null;
    setDirectorStatus('');
    setPromptLibraryOpen(false);
  }

  function renamePromptLibraryItem(promptId) {
    var item = promptLibraryItem(promptId);
    if (!item) throw new Error('Saved prompt is missing from the Prompt Library.');
    var name = window.prompt('Prompt name', String(item.name || ''));
    if (name === null) return Promise.resolve();
    name = String(name || '').trim();
    if (!name) throw new Error('Prompt name is required.');
    return postJson('/fs/generate/prompt', { id: item.id, name: name, prompt: item.prompt }).then(refreshPromptLibrary).catch(function (err) {
      reportError(err, 'Rename prompt failed');
    });
  }

  function deletePromptLibraryItem(promptId) {
    var item = promptLibraryItem(promptId);
    if (!item) throw new Error('Saved prompt is missing from the Prompt Library.');
    if (!window.confirm('Delete saved prompt "' + String(item.name || 'Untitled') + '"?')) return Promise.resolve();
    return postJson('/fs/generate/prompt/delete', { id: item.id }).then(function () {
      if (String(generateState.promptLibrary.activeId || '') === String(item.id || '')) generateState.promptLibrary.activeId = '';
      if (String(generateState.promptLibrary.selectedId || '') === String(item.id || '')) generateState.promptLibrary.selectedId = '';
      return refreshPromptLibrary();
    }).catch(function (err) { reportError(err, 'Delete prompt failed'); });
  }

  function runGenerate() {
    if (generateState.director.busy) throw new Error('Wait for Prompt Assistant to finish before generating.');
    var model = currentModel();
    var prompt = String(el('generate-prompt').value || '').trim();
    if (!model) throw new Error('Choose a Base Model.');
    if (!prompt) throw new Error('Enter a generation prompt.');
    // Freeze the chosen tab's submitted values before asynchronous reference upload.
    // Switching tabs or editing the other form cannot change this job's recipe.
    var submittedMode = generateState.editorMode;
    var submittedSerial = generateState.workingEditSerial;
    var submission = {
      modelId: model.id,
      prompt: prompt,
      settings: Object.assign({}, collectSettings()),
      loras: enabledFixedLoras(model.id).map(function (item) {
        return {name:item.name, strength:item.strength};
      }),
      referenceFiles: captureReferenceFiles(model)
    };
    var button = el('generate-run-btn');
    button.dataset.generateSubmitBusy = '1';
    syncPromptAssistantDependencies();
    setStatus('Preparing generation…');

    return uploadReferenceFiles(submission.referenceFiles).then(function (references) {
      return postJson('/fs/generate', {
        modelId: submission.modelId,
        prompt: submission.prompt,
        settings: submission.settings,
        loras: submission.loras,
        references: references
      });
    }).then(function (payload) {
      markSubmittedWorkingDraft(submittedMode, submittedSerial);
      trackGenerateJob(payload.job && payload.job.jobId);
      syncGenerationPreviewCard(payload.job, true);
      reportConsoleInfo('Generate', 'Submitted job ' + String(payload.job && payload.job.jobId || 'unknown') + '.');
      var submittedStatus = String(payload.job && payload.job.status || '');
      setStatus(
        submittedStatus === 'backlog'
          ? 'Added to backlog.'
          : ('Queued' + (payload.job.queuePosition ? ' · #' + payload.job.queuePosition : '') + '.')
      );
      return typeof window.refreshInferenceQueue === 'function' ? window.refreshInferenceQueue() : null;
    }).catch(function (err) {
      reportError(err, conciseGenerateError(err, 'Generation failed'));
    }).then(function () {
      delete button.dataset.generateSubmitBusy;
      syncPromptAssistantDependencies();
    });
  }


  function frozenSweepSettings() {
    var settings = collectSettings();
    if (Object.prototype.hasOwnProperty.call(settings, 'seed')) {
      var seed = Number(settings.seed);
      if (!Number.isFinite(seed) || seed < 0) {
        var values = new Uint32Array(1);
        window.crypto.getRandomValues(values);
        settings.seed = String(values[0]);
      }
    }
    return settings;
  }

  function captureSweepSubmission() {
    if (generateState.director.busy) throw new Error('Wait for Prompt Assistant to finish before generating.');
    var model = currentModel();
    var prompt = String(el('generate-prompt').value || '').trim();
    if (!model) throw new Error('Choose a Base Model.');
    if (!prompt) throw new Error('Enter a generation prompt.');

    var names = selectedSweepLoras(model).slice();
    var includeBase = !!(el('generate-sweep-base') && el('generate-sweep-base').checked);
    var strength = Number(el('generate-sweep-strength').value);
    if (!Number.isFinite(strength)) throw new Error('Sweep LoRA strength must be numeric.');
    if (!names.length && !includeBase) throw new Error('Select at least one Sweep LoRA or include the fixed-only baseline.');

    generateState.sweepSubmissionSerial += 1;
    return {
      id: generateState.sweepSubmissionSerial,
      modelId: String(model.id || ''),
      prompt: prompt,
      settings: Object.assign({}, frozenSweepSettings()),
      fixedLoras: enabledFixedLoras(model.id).map(function (item) {
        return { name: item.name, strength: item.strength };
      }),
      strength: strength,
      items: includeBase ? [null].concat(names) : names,
      referenceFiles: captureReferenceFiles(model)
    };
  }

  function setSweepSubmissionStatus(submission, message, tone) {
    if (submission.id === generateState.sweepSubmissionSerial) setStatus(message, tone);
  }

  function runGenerateSweep() {
    var submission = captureSweepSubmission();
    var submittedMode = generateState.editorMode;
    var submittedSerial = generateState.workingEditSerial;
    var queued = 0;
    setSweepSubmissionStatus(submission, 'Queueing Sweep…');

    var chain = Promise.resolve();
    submission.items.forEach(function (name) {
      chain = chain.then(function () {
        return uploadReferenceFiles(submission.referenceFiles);
      }).then(function (references) {
        return postJson('/fs/generate', {
          modelId: submission.modelId,
          prompt: submission.prompt,
          settings: Object.assign({}, submission.settings),
          loras: submission.fixedLoras.concat(name ? [{ name: name, strength: submission.strength }] : []),
          references: references
        });
      }).then(function (payload) {
        queued += 1;
        markSubmittedWorkingDraft(submittedMode, submittedSerial);
        trackGenerateJob(payload.job && payload.job.jobId);
        syncGenerationPreviewCard(payload.job, queued === 1);
        setSweepSubmissionStatus(submission, 'Queued Sweep · ' + queued + ' / ' + submission.items.length);
      });
    });

    return chain.then(function () {
      return typeof window.refreshInferenceQueue === 'function' ? window.refreshInferenceQueue() : null;
    }).then(function () {
      setSweepSubmissionStatus(
        submission,
        'Sweep queued · ' + queued + ' generation' + (queued === 1 ? '' : 's') + '.'
      );
      reportConsoleInfo('Generate', 'Sweep submitted: ' + queued + ' jobs.');
    }).catch(function (err) {
      if (submission.id === generateState.sweepSubmissionSerial) {
        reportError(err, 'Sweep stopped · ' + queued + ' / ' + submission.items.length + ' queued');
      } else if (typeof window.reportConsoleError === 'function') {
        window.reportConsoleError('Generate', String(err && err.message ? err.message : err));
      }
    });
  }


  function setGenerateViewMode(mode) {
    mode = mode === 'library' ? 'library' : 'create';
    generateState.viewMode = mode;
    if (mode !== 'create') closeTakeDetails();
    var createView = el('generate-create-view');
    var libraryView = el('generate-library-view');
    var createButton = el('generate-create-mode-btn');
    var libraryButton = el('generate-library-mode-btn');
    if (!createView || !libraryView || !createButton || !libraryButton) {
      throw new Error('Generations view switcher markup is missing.');
    }
    createView.classList.toggle('hidden', mode !== 'create');
    libraryView.classList.toggle('hidden', mode !== 'library');
    createButton.classList.toggle('active', mode === 'create');
    libraryButton.classList.toggle('active', mode === 'library');
    createButton.setAttribute('aria-pressed', mode === 'create' ? 'true' : 'false');
    libraryButton.setAttribute('aria-pressed', mode === 'library' ? 'true' : 'false');
  }

  function setTakesCollapsed(collapsed) {
    generateState.takesCollapsed = !!collapsed;
    if (collapsed) closeTakeDetails();
    var createView = el('generate-create-view');
    var button = el('generate-takes-collapse-btn');
    if (!createView || !button) throw new Error('Generations Takes controls are missing.');
    createView.classList.toggle('takes-collapsed', generateState.takesCollapsed);
    button.textContent = generateState.takesCollapsed ? 'Show' : 'Hide';
    button.title = generateState.takesCollapsed ? 'Show Takes' : 'Collapse Takes';
    button.setAttribute('aria-expanded', generateState.takesCollapsed ? 'false' : 'true');
  }

  function formatGenerationElapsedMs(value) {
    if (value === null || value === undefined || value === '') return '';
    var ms = Number(value);
    if (!isFinite(ms) || ms < 0) return '';
    var totalSeconds = Math.max(0, Math.round(ms / 1000));
    var hours = Math.floor(totalSeconds / 3600);
    var minutes = Math.floor((totalSeconds % 3600) / 60);
    var seconds = totalSeconds % 60;
    if (hours) return hours + 'h ' + minutes + 'm';
    if (minutes) return minutes + 'm ' + String(seconds).padStart(2, '0') + 's';
    return seconds + 's';
  }

  function generationElapsed(job) {
    var startedAt = Number(job && job.startedAt || 0);
    if (!startedAt) return '';
    return formatGenerationElapsedMs(Date.now() - (startedAt * 1000));
  }

  function resultSummary(result) {
    var settings = result && result.settings || {};
    var summary = [];
    if (settings.dimensions) summary.push(String(settings.dimensions).trim());
    if (settings.aspectRatio) summary.push(String(settings.aspectRatio));
    if (settings.duration) summary.push(String(settings.duration) + 's');
    if (result && result.modelId === 'minimax_h3') {
      var submitted = result.submittedSampling;
      if (submitted && submitted.mode) {
        summary.push(takeSamplingMode(result) + (submitted.steps != null ? ' · ' + submitted.steps + ' steps' : '') +
          (submitted.turboStrength != null ? ' · Workflow LoRA ' + submitted.turboStrength : ''));
      } else {
        summary.push(takeSamplingMode(result) || 'Legacy');
      }
    }
    if (result && result.seed !== undefined && result.seed !== null) summary.push('Seed ' + result.seed);
    var loraNames = (Array.isArray(result && result.loras) ? result.loras : []).map(function (item) {
      var name = String(item && item.name || '').replace(/\\/g, '/').split('/').pop().replace(/\.safetensors$/i, '');
      if (!name || !item || item.strength === null || item.strength === undefined) return name;
      var strength = Number(item.strength);
      return name + ':' + (Number.isFinite(strength) && Number.isInteger(strength) ? strength.toFixed(1) : String(item.strength));
    }).filter(Boolean);
    if (loraNames.length) summary.push((loraNames.length === 1 ? 'LoRA: ' : 'LoRAs: ') + loraNames.join(', '));
    var elapsed = formatGenerationElapsedMs(result && result.elapsedMs);
    if (elapsed) summary.push(elapsed);
    return summary.join(' · ');
  }

  function resultMediaElement(result, controls) {
    var src = result.mediaUrl || '/fs/generate/media?path=' + encodeURIComponent(result.mediaPath || '');
    if (result.mediaKind === 'video') {
      var video = document.createElement('video');
      video.controls = !!controls;
      video.muted = !controls;
      video.preload = 'metadata';
      video.src = src;
      return video;
    }
    var image = document.createElement('img');
    image.loading = controls ? 'eager' : 'lazy';
    image.src = src;
    image.alt = '';
    return image;
  }

  function generationPromptVariants(result) {
    var source = String(result && result.sourcePrompt || '');
    var resolved = String(result && result.resolvedPrompt || '');
    var captured = !!(result && result.resolvedPromptCaptured);
    return {
      source: source,
      result: captured && resolved ? resolved : (source || resolved),
      distinct: captured && !!source && !!resolved && source !== resolved
    };
  }

  function buildPromptViewer(result, className) {
    var variants = generationPromptVariants(result);
    var wrap = document.createElement('div');
    wrap.className = className || 'generate-prompt-viewer';

    if (variants.distinct) {
      var toggle = document.createElement('div');
      toggle.className = 'generate-prompt-toggle';
      ['result', 'source'].forEach(function (mode) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'review-captions-btn' + (mode === 'result' ? ' active' : '');
        button.dataset.generatePromptMode = mode;
        button.textContent = mode === 'result' ? 'Result' : 'Source';
        toggle.appendChild(button);
      });
      wrap.appendChild(toggle);
    }

    var prompt = document.createElement('p');
    prompt.dataset.generatePromptText = '1';
    prompt.dataset.promptResult = variants.result;
    prompt.dataset.promptSource = variants.source || variants.result;
    prompt.textContent = variants.result;
    prompt.title = prompt.textContent;
    wrap.appendChild(prompt);
    return wrap;
  }

  function setPromptViewerMode(container, mode) {
    var viewer = container && container.closest('.generate-prompt-viewer, .generate-result-prompt-viewer');
    if (!viewer) throw new Error('Generation prompt viewer is missing.');
    var prompt = viewer.querySelector('[data-generate-prompt-text]');
    if (!prompt) throw new Error('Generation prompt text is missing.');
    var selected = mode === 'source' ? 'source' : 'result';
    prompt.textContent = selected === 'source' ? prompt.dataset.promptSource : prompt.dataset.promptResult;
    prompt.title = prompt.textContent;
    viewer.querySelectorAll('[data-generate-prompt-mode]').forEach(function (button) {
      button.classList.toggle('active', button.dataset.generatePromptMode === selected);
    });
  }

  function renderActiveResult(result) {
    var host = el('generate-active-preview');
    var summary = el('generate-stage-summary');
    if (!host || !summary) throw new Error('Generations active preview markup is missing.');
    var key = resultKey(result);
    if (!key) throw new Error('Generate result is missing its stable identity.');
    generateState.activeResultKey = key;
    generateState.inspectedResult = result;
    generateState.activePendingJobId = '';
    generateState.freshDraft = false;
    summary.textContent = [String(result.modelId || 'Generated'), resultSummary(result)].filter(Boolean).join(' · ');
  
    syncActiveTakeState();
    if (String(host.dataset.resultKey || '') === key) return;
    host.innerHTML = '';
    host.dataset.resultKey = key;
    host.removeAttribute('data-generation-job-id');
  
    var media = document.createElement('div');
    media.className = 'generate-stage-media';
    media.appendChild(resultMediaElement(result, true));
  
    var caption = document.createElement('div');
    caption.className = 'generate-stage-caption';
    caption.appendChild(buildPromptViewer(result, 'generate-prompt-viewer'));
  
    host.appendChild(media);
    host.appendChild(caption);
  }

  function syncGenerationJobAction(button, job) {
    var status = String(job.status || '');
    var jobId = String(job.jobId || '');
    var operation = ['queued', 'backlog'].indexOf(status) !== -1 ? 'cancel'
      : ['starting', 'running'].indexOf(status) !== -1 ? 'stop' : '';
    var requested = generateState.pendingJobActions[jobId] || '';
    button.dataset.generateJobAction = operation;
    button.dataset.jobId = jobId;
    var compact = button.classList.contains('generate-take-job-action');
    button.textContent = compact
      ? (status === 'stopping' || requested ? '…' : operation === 'cancel' ? '×' : operation === 'stop' ? '■' : '')
      : status === 'stopping' ? 'Stopping…'
      : requested ? (requested === 'cancel' ? 'Cancelling…' : 'Stopping…')
      : operation === 'cancel' ? 'Cancel' : operation === 'stop' ? 'Stop' : '';
    button.disabled = !operation || !!requested;
    button.classList.toggle('hidden', !operation && status !== 'stopping');
    button.title = status === 'stopping' ? 'Take is stopping'
      : operation === 'cancel' ? 'Cancel this queued Take' : 'Stop this running Take';
    button.setAttribute('aria-label', button.title);
  }

  function requestGenerationJobAction(operation, jobId) {
    if (generateState.pendingJobActions[jobId]) return Promise.resolve();
    generateState.pendingJobActions[jobId] = operation;
    var current = generateState.pendingJobsById[jobId];
    if (current) syncGenerationPreviewCard(current);
    return postJson('/fs/inference', { operation: operation, jobId: jobId }).then(function (payload) {
      if (payload.job) syncGenerationPreviewCard(payload.job);
      return window.refreshInferenceQueue();
    }).catch(function (err) {
      reportError(err, operation === 'cancel' ? 'Could not cancel Take' : 'Could not stop Take');
    }).then(function () {
      delete generateState.pendingJobActions[jobId];
      var remaining = generateState.pendingJobsById[jobId];
      if (remaining) syncGenerationPreviewCard(remaining);
    });
  }

  function handleGenerationJobAction(event) {
    var button = event.target.closest('[data-generate-job-action]');
    if (!button) return false;
    requestGenerationJobAction(button.dataset.generateJobAction, button.dataset.jobId);
    return true;
  }

  function renderPendingStage(job) {
    var host = el('generate-active-preview');
    var summary = el('generate-stage-summary');
    if (!host || !summary) throw new Error('Generations active preview markup is missing.');
    var jobId = String(job && job.jobId || '');
    if (!jobId) throw new Error('Generate inference job is missing its job ID.');
    generateState.activePendingJobId = jobId;
    generateState.activeResultKey = '';
    generateState.freshDraft = false;
    summary.textContent = [String(job.modelId || 'Generate'), generationPreviewStatus(job)].filter(Boolean).join(' · ');
    syncActiveTakeState();

    if (String(host.dataset.generationJobId || '') !== jobId) {
      host.innerHTML = '';
      host.removeAttribute('data-result-key');
      host.dataset.generationJobId = jobId;
      var pending = document.createElement('div');
      pending.className = 'generate-stage-pending';
      pending.innerHTML = '<div class="generate-result-pending-indicator" aria-hidden="true"></div><strong data-generation-stage-status></strong><span>Your Take will appear here when it is ready.</span>';
      var action = document.createElement('button');
      action.type = 'button';
      action.className = 'review-captions-btn generate-stage-job-action';
      action.dataset.generateJobAction = '';
      pending.appendChild(action);
      host.appendChild(pending);
    }
    var statusNode = host.querySelector('[data-generation-stage-status]');
    if (statusNode) statusNode.textContent = generationPreviewStatus(job);
    var actionButton = host.querySelector('[data-generate-job-action]');
    if (!actionButton) throw new Error('Generations preview Take action is missing.');
    syncGenerationJobAction(actionButton, job);
  }

  function renderStageEmpty() {
    var host = el('generate-active-preview');
    var summary = el('generate-stage-summary');
    if (!host || !summary) throw new Error('Generations active preview markup is missing.');
    if (generateState.activePendingJobId || generateState.activeResultKey) return;
    host.innerHTML = '<div class="generate-stage-empty"><strong>Ready to create</strong><span>Generate something or choose a Take.</span></div>';
    host.removeAttribute('data-result-key');
    host.removeAttribute('data-generation-job-id');
    summary.textContent = 'Your active Take appears here.';
  }

  function syncActiveTakeState() {
    var host = el('generate-takes');
    if (!host) throw new Error('Generations Takes markup is missing.');
    host.querySelectorAll('[data-generate-take-key]').forEach(function (card) {
      var open = card.querySelector('.generate-take-card');
      if (open) open.classList.toggle('active', String(card.dataset.generateTakeKey || '') === String(generateState.activeResultKey || ''));
    });
    host.querySelectorAll('.generate-take-card.is-pending[data-generation-job-id]').forEach(function (card) {
      card.classList.toggle('active', String(card.dataset.generationJobId || '') === String(generateState.activePendingJobId || ''));
    });
  }

  function takeSamplingMode(result) {
    if (result.workflowLabel) return result.workflowLabel;
    var submitted = result.submittedSampling || {};
    var mode = submitted.mode || (result.settings || {}).samplingMode;
    var steps = submitted.steps ?? result.samplingSteps;
    // Pre-MVP records were tied to exact stock recipes. New records are not.
    var legacy = !result.effectiveWorkflow && !(submitted.loras || []).some(function (item) { return item.role; });
    if (mode === 'quality' || mode === 'no_turbo') return 'Quality';
    if (mode === 'lightx2v') return legacy ? 'LightX2V v1.2' : 'LightX2V';
    if (mode === 'classic') return 'Classic';
    if (mode === 'pika_flex') return 'Pika Flex';
    if (mode === 'pika') return 'Pika';
    if (mode === 'current') return 'Legacy Turbo';
    if (mode === 'turbo' && legacy && Number(steps) === 4) return 'PDMD';
    if (mode === 'turbo' || mode === 'single') return 'Turbo';
    return mode || '';
  }

  function takeSummary(result) {
    var elapsed = formatGenerationElapsedMs(result.elapsedMs);
    var mode = takeSamplingMode(result);
    var steps = (result.submittedSampling || {}).steps ?? result.samplingSteps;
    return [elapsed ? elapsed + ' elapsed' : 'Time not recorded', mode || (steps != null && steps + ' steps')].filter(Boolean).join(' · ');
  }

  function closeTakeDetails(restoreFocus) {
    if (!takeDetailsPopover) return;
    var panel = takeDetailsPopover;
    takeDetailsPopover = null;
    panel.hidePopover();
    panel.takeTrigger.setAttribute('aria-expanded', 'false');
    panel.remove();
    if (restoreFocus) panel.takeTrigger.focus({preventScroll: true});
  }

  function buildTakeDetails(result) {
    var panel = document.createElement('div');
    panel.className = 'generate-take-details-popover';
    panel.setAttribute('popover', 'auto');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Take details');

    var heading = document.createElement('div');
    heading.className = 'generate-take-details-heading';
    var title = document.createElement('strong');
    title.textContent = 'Take details';
    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'review-captions-btn';
    close.textContent = 'Close';
    close.addEventListener('click', function () { closeTakeDetails(true); });
    heading.appendChild(title);
    heading.appendChild(close);
    panel.appendChild(heading);

    var meta = document.createElement('dl');
    meta.className = 'generate-take-details-meta';
    function detail(label, value) {
      if (value === null || value === undefined || value === '') return;
      var term = document.createElement('dt');
      var description = document.createElement('dd');
      term.textContent = label;
      description.textContent = String(value);
      meta.appendChild(term);
      meta.appendChild(description);
    }
    var settings = result.settings || {};
    var submitted = result.submittedSampling || {};
    var elapsed = formatGenerationElapsedMs(result.elapsedMs);
    detail('Generation time', elapsed || 'Not recorded');
    detail('Model', result.modelId);
    detail('Mode', takeSamplingMode(result));
    detail('Steps', submitted.steps ?? result.samplingSteps);
    detail('Sampler', submitted.sampler);
    detail('Scheduler', submitted.scheduler);
    detail('Seed', result.seed ?? settings.seed);
    if (Number(result.createdAt) > 0) detail('Generated', new Date(Number(result.createdAt)).toLocaleString());
    detail('Aspect ratio', settings.aspectRatio);
    detail('Dimensions', settings.dimensions);
    if (settings.duration != null) detail('Duration', settings.duration + 's');
    var loras = Array.isArray(submitted.loras) ? submitted.loras : result.loras;
    if (Array.isArray(loras) && loras.length) {
      function loraText(items) {
        return items.map(function (item) {
          return String(item.name || '') + (item.strength != null ? ' · ' + item.strength : '');
        }).join('\n');
      }
      if (loras.some(function (item) { return item.role; })) {
        detail(submitted.scope === 'submittedGraph' ? 'Configured workflow LoRAs' : 'Workflow LoRAs', loraText(loras.filter(function (item) { return item.role === 'workflow'; })));
        detail('Content LoRAs', loraText(loras.filter(function (item) { return item.role === 'content'; })));
      } else {
        detail('LoRAs', loraText(loras));
      }
    }
    detail('Workflow', result.workflowFile);
    var promptHeading = document.createElement('div');
    promptHeading.className = 'generate-take-details-heading';
    var promptLabel = document.createElement('strong');
    promptLabel.textContent = 'Prompt';
    var copyButton = document.createElement('button');
    copyButton.type = 'button';
    copyButton.className = 'review-captions-btn';
    copyButton.textContent = 'Copy prompt';
    promptHeading.appendChild(promptLabel);
    promptHeading.appendChild(copyButton);
    panel.appendChild(promptHeading);
    var viewer = buildPromptViewer(result);
    var prompt = viewer.querySelector('[data-generate-prompt-text]');
    prompt.removeAttribute('title');
    copyButton.disabled = !prompt.textContent;
    viewer.addEventListener('click', function (event) {
      var mode = event.target.closest('[data-generate-prompt-mode]');
      if (!mode) return;
      setPromptViewerMode(mode, mode.dataset.generatePromptMode);
      prompt.removeAttribute('title');
      copyButton.textContent = 'Copy prompt';
    });
    copyButton.addEventListener('click', async function () {
      try {
        await navigator.clipboard.writeText(prompt.textContent);
        copyButton.textContent = 'Copied';
      } catch (err) {
        reportError(err, 'Could not copy prompt');
        copyButton.textContent = 'Copy failed';
      }
    });
    panel.appendChild(viewer);
    panel.appendChild(meta);

    var actions = document.createElement('div');
    actions.className = 'generate-take-details-actions';
    var load = document.createElement('button');
    load.type = 'button';
    load.className = 'review-captions-btn';
    load.textContent = 'Load Take';
    load.dataset.generateTakeSelect = resultKey(result);
    actions.appendChild(load);
    var organize = document.createElement('button');
    organize.type = 'button';
    organize.className = 'review-captions-btn';
    organize.textContent = 'Organize';
    organize.dataset.generateTakeOrganizePath = String(result.mediaPath || '');
    actions.appendChild(organize);
    panel.appendChild(actions);
    return panel;
  }

  function openTakeDetails(button, result) {
    if (takeDetailsPopover && takeDetailsPopover.takeTrigger === button) {
      closeTakeDetails(true);
      return;
    }
    closeTakeDetails();
    var panel = buildTakeDetails(result);
    panel.takeTrigger = button;
    takeDetailsPopover = panel;
    button.closest('.generate-take-entry').appendChild(panel);
    button.setAttribute('aria-expanded', 'true');
    panel.addEventListener('toggle', function (event) {
      if (event.newState === 'closed' && takeDetailsPopover === panel) closeTakeDetails();
    });
    panel.showPopover({source: button});
    var anchor = button.getBoundingClientRect();
    var bounds = panel.getBoundingClientRect();
    panel.style.left = Math.max(12, Math.min(anchor.left - bounds.width - 8, window.innerWidth - bounds.width - 12)) + 'px';
    panel.style.top = Math.max(12, Math.min(anchor.top, window.innerHeight - bounds.height - 12)) + 'px';
    panel.querySelector('button').focus({preventScroll: true});
  }

  function buildTakeCard(result) {
    var key = resultKey(result);
    var entry = document.createElement('div');
    entry.className = 'generate-take-entry';
    entry.dataset.generateTakeKey = key;
  
    var card = document.createElement('button');
    card.type = 'button';
    card.className = 'generate-take-card';
    card.dataset.generateTakeSelect = key;
    card.title = 'Load Take';
  
    var media = document.createElement('span');
    media.className = 'generate-take-media';
    media.appendChild(resultMediaElement(result, false));
  
    var copy = document.createElement('span');
    copy.className = 'generate-take-copy';
    var model = document.createElement('strong');
    model.textContent = String(result.modelId || 'Generated');
    var details = document.createElement('small');
    details.textContent = takeSummary(result);
    copy.appendChild(model);
    copy.appendChild(details);
    card.appendChild(media);
    card.appendChild(copy);
    entry.appendChild(card);

    var inspect = document.createElement('button');
    inspect.type = 'button';
    inspect.className = 'generate-take-details-button';
    inspect.dataset.generateTakeDetails = key;
    inspect.textContent = 'Details';
    inspect.setAttribute('aria-haspopup', 'dialog');
    inspect.setAttribute('aria-expanded', 'false');
    entry.appendChild(inspect);

    var organize = document.createElement('button');
    organize.type = 'button';
    organize.className = 'generate-take-organize';
    organize.dataset.generateTakeOrganizePath = String(result.mediaPath || '');
    organize.textContent = 'Organize';
    organize.title = 'Rate, tag or collect this Take in Media Explorer';
    organize.setAttribute('aria-label', 'Organize this Take in Media Explorer');
    entry.appendChild(organize);

    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'generate-take-delete';
    remove.dataset.generateDeleteStorageId = String(result.storageId || '');
    remove.textContent = '×';
    remove.title = 'Permanently delete this Take';
    remove.setAttribute('aria-label', remove.title);
    entry.appendChild(remove);
    return entry;
  }

  function renderTakes(results) {
    var host = el('generate-takes');
    var summary = el('generate-takes-summary');
    if (!host || !summary) throw new Error('Generations Takes markup is missing.');
    var allItems = Array.isArray(results) ? results : [];
    var items = allItems.slice(0, generateState.takesVisibleCount);
    summary.textContent = allItems.length ? String(allItems.length) + ' recent' : 'No Takes yet';

    var desired = {};
    items.forEach(function (result) {
      desired[resultKey(result)] = result;
    });
    host.querySelectorAll('.generate-take-entry[data-generate-take-key]').forEach(function (card) {
      if (!desired[String(card.dataset.generateTakeKey || '')]) {
        if (takeDetailsPopover && takeDetailsPopover.parentElement === card) closeTakeDetails();
        card.remove();
      }
    });

    var pendingEntries = host.querySelectorAll('.generate-take-pending-entry');
    var anchor = pendingEntries.length ? pendingEntries[pendingEntries.length - 1].nextSibling : host.firstChild;
    items.forEach(function (result) {
      var key = resultKey(result);
      if (!key) return;
      var card = Array.prototype.find.call(
        host.querySelectorAll('.generate-take-entry[data-generate-take-key]'),
        function (candidate) { return String(candidate.dataset.generateTakeKey || '') === key; }
      );
      if (!card) card = buildTakeCard(result);
      if (card !== anchor) host.insertBefore(card, anchor);
      anchor = card.nextSibling;
    });

    var loadMore = host.querySelector('[data-generate-takes-more]');
    var remaining = allItems.length - items.length;
    if (remaining > 0) {
      if (!loadMore) {
        loadMore = document.createElement('button');
        loadMore.type = 'button';
        loadMore.className = 'review-captions-btn';
        loadMore.dataset.generateTakesMore = '1';
      }
      loadMore.textContent = 'Load ' + Math.min(TAKE_BATCH_SIZE, remaining) + ' more';
      host.appendChild(loadMore);
    } else if (loadMore) {
      loadMore.remove();
    }

    syncActiveTakeState();
  }

  function generationPreviewStatus(job) {
    return formatInferenceJobStatus(job);
  }

  function generationPreviewCard(jobId) {
    var host = el('generate-takes');
    if (!host) throw new Error('Generations Takes markup is missing.');
    var wanted = String(jobId || '');
    var entries = host.querySelectorAll('.generate-take-pending-entry[data-generation-job-id]');
    for (var index = 0; index < entries.length; index += 1) {
      if (String(entries[index].dataset.generationJobId || '') === wanted) return entries[index];
    }
    return null;
  }

  function removeGenerationPreviewCard(jobId, completed) {
    var entry = generationPreviewCard(jobId);
    if (entry) entry.remove();
    delete generateState.pendingJobsById[String(jobId || '')];
    if (String(generateState.activePendingJobId || '') === String(jobId || '') && !completed) {
      generateState.activePendingJobId = '';
      generateState.activeResultKey = '';
      renderStageEmpty();
    }
  }

  function syncGenerationPreviewCard(job, focusStage) {
    var host = el('generate-takes');
    var jobId = String(job && job.jobId || '');
    if (!host) throw new Error('Generations Takes markup is missing.');
    if (!jobId) throw new Error('Generate inference job is missing its job ID.');
  
    var status = String(job.status || '');
    if (['backlog', 'queued', 'starting', 'running', 'stopping'].indexOf(status) === -1) {
      if (status === 'completed' && generateState.activePendingJobId === jobId) renderPendingStage(job);
      removeGenerationPreviewCard(jobId, status === 'completed');
      return;
    }
    generateState.pendingJobsById[jobId] = job;
  
    var entry = generationPreviewCard(jobId);
    if (!entry) {
      entry = document.createElement('div');
      entry.className = 'generate-take-entry generate-take-pending-entry';
      entry.dataset.generationJobId = jobId;
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'generate-take-card is-pending';
      card.dataset.generationJobId = jobId;
  
      var mediaHost = document.createElement('span');
      mediaHost.className = 'generate-take-media generate-result-pending-media';
      var indicator = document.createElement('span');
      indicator.className = 'generate-result-pending-indicator';
      indicator.setAttribute('aria-hidden', 'true');
      mediaHost.appendChild(indicator);
  
      var copy = document.createElement('span');
      copy.className = 'generate-take-copy';
      var model = document.createElement('strong');
      model.dataset.generationPreviewModel = '1';
      var details = document.createElement('small');
      details.dataset.generationPreviewStatus = '1';
      copy.appendChild(model);
      copy.appendChild(details);
  
      card.appendChild(mediaHost);
      card.appendChild(copy);
      entry.appendChild(card);
      var action = document.createElement('button');
      action.type = 'button';
      action.className = 'generate-take-job-action';
      action.dataset.generateJobAction = '';
      entry.appendChild(action);
      host.insertBefore(entry, host.firstChild);
    }

    var card = entry.querySelector('.generate-take-card');
    var actionButton = entry.querySelector('[data-generate-job-action]');
    if (!card || !actionButton) throw new Error('Generations pending Take controls are missing.');
    syncGenerationJobAction(actionButton, job);
    var statusNode = card.querySelector('[data-generation-preview-status]');
    var modelNode = card.querySelector('[data-generation-preview-model]');
    if (statusNode) statusNode.textContent = generationPreviewStatus(job);
    if (modelNode) modelNode.textContent = String(job.modelId || 'Generate');
  
    // Only submitting a new job may auto-select it. Polling must never steal the preview.
    if (focusStage || generateState.activePendingJobId === jobId) renderPendingStage(job);
    else syncActiveTakeState();
  }

  function refreshTrackedGenerateJobs(queue) {
    adoptGenerateJobsFromQueue(queue);
    var ids = (generateState.trackedJobIds || []).slice();
    if (!ids.length) return Promise.resolve([]);

    var activeById = {};
    if (queue && Array.isArray(queue.jobs)) {
      queue.jobs.forEach(function (job) {
        activeById[String(job.jobId || '')] = job;
      });
    }

    return Promise.all(ids.map(function (jobId) {
      if (activeById[jobId]) return Promise.resolve(activeById[jobId]);
      return requestJson('/fs/inference?job=' + encodeURIComponent(jobId) + '&consume=1').then(function (payload) {
        return payload.job || null;
      }).catch(function (err) {
        return { jobId: jobId, status: 'missing', error: String(err && err.message ? err.message : err) };
      });
    })).then(function (jobs) {
      var refreshResultsNeeded = false;
      jobs.forEach(function (job) {
        if (!job) return;
        var jobId = String(job.jobId || '');
        var status = String(job.status || '');
        syncGenerationPreviewCard(job);
        if (['completed', 'failed', 'interrupted', 'cancelled', 'stopped', 'missing'].indexOf(status) === -1) return;

        untrackGenerateJob(jobId);
        if (status === 'completed') {
          window.recordActivityCompletion({
            id: jobId,
            kind: 'generate',
            lane: 'inference',
            status: 'completed',
            label: 'Generation',
            modelId: String(job.modelId || ''),
            finishedAt: job.finishedAt
          });
          refreshResultsNeeded = true;
          if (generateState.open) setStatus('Generation complete.');
          return;
        }
        if (status === 'failed' || status === 'interrupted') {
          var generationError = new Error(
            'Generation ' + status + (job.error ? ': ' + job.error : '.')
          );
          reportError(generationError, conciseGenerateError(generationError, status === 'failed' ? 'Generation failed' : 'Generation interrupted'));
          return;
        }
        if (status === 'missing') {
          var warning = 'Tracked generation job ' + jobId + ' is no longer available in the execution queue.';
          if (typeof window.reportConsoleWarning === 'function') window.reportConsoleWarning('Generate', warning);
          else console.warn('[Generate]', warning);
          return;
        }
        if (generateState.open) setStatus('Generation ' + status + '.');
      });
      return refreshResultsNeeded ? refreshResults() : jobs;
    });
  }

  function resultKey(result) {
    return String(result && (result.jobId || result.mediaPath || result.manifestPath) || '');
  }

  function buildResultCard(result) {
    var card = document.createElement('article');
    card.className = 'generate-result-card';
    card.dataset.resultKey = resultKey(result);

    var mediaHost = document.createElement('div');
    mediaHost.className = 'generate-result-media';
    var src = result.mediaUrl || '/fs/generate/media?path=' + encodeURIComponent(result.mediaPath || '');
    if (result.mediaKind === 'video') {
      var video = document.createElement('video');
      video.controls = true;
      video.preload = 'metadata';
      video.src = src;
      mediaHost.appendChild(video);
    } else {
      var image = document.createElement('img');
      image.loading = 'lazy';
      image.src = src;
      image.alt = '';
      mediaHost.appendChild(image);
    }

    var settings = result.settings || {};
    var summary = [];
    if (settings.dimensions) summary.push(String(settings.dimensions).trim());
    if (settings.aspectRatio) summary.push(settings.aspectRatio);
    if (settings.duration) summary.push(settings.duration + 's');
    if (result.seed !== undefined && result.seed !== null) summary.push('Seed ' + result.seed);
    var elapsed = formatGenerationElapsedMs(result && result.elapsedMs);
    if (elapsed) summary.push(elapsed + ' render');

    var footer = document.createElement('div');
    footer.className = 'generate-result-footer';

    var primary = document.createElement('div');
    primary.className = 'generate-result-primary';
    var model = document.createElement('strong');
    model.textContent = String(result.modelId || 'Generated');
    var utility = document.createElement('div');
    utility.className = 'generate-result-utility';

    var rating = document.createElement('div');
    rating.className = 'generate-result-rating';
    rating.setAttribute('aria-label', 'Rate this generation');
    var currentRating = Math.max(0, Math.min(5, Number(result && result.rating || 0)));
    for (var value = 1; value <= 5; value += 1) {
      var star = document.createElement('button');
      star.type = 'button';
      star.className = 'generate-result-star' + (value <= currentRating ? ' active' : '');
      star.dataset.generateRatingValue = String(value);
      star.dataset.generateRatingStorageId = String(result.storageId || '');
      star.title = 'Rate ' + value + ' star' + (value === 1 ? '' : 's');
      star.setAttribute('aria-label', star.title);
      star.textContent = value <= currentRating ? '★' : '☆';
      rating.appendChild(star);
    }

    var openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'review-captions-btn generate-result-open';
    openButton.textContent = 'Open';
    openButton.dataset.generateOpenResultKey = resultKey(result);

    utility.appendChild(rating);
    utility.appendChild(openButton);
    var exploreButton = document.createElement('button'); exploreButton.type = 'button';
    exploreButton.className = 'review-captions-btn'; exploreButton.textContent = 'Organize';
    exploreButton.title = 'Organize this render in Media Explorer'; exploreButton.setAttribute('aria-label', 'Organize this render in Media Explorer');
    exploreButton.dataset.generateExplorePath = result.mediaPath;
    utility.appendChild(exploreButton);
    primary.appendChild(model);
    primary.appendChild(utility);

    var details = document.createElement('span');
    details.textContent = summary.join(' · ');
    var prompt = buildPromptViewer(result, 'generate-result-prompt-viewer generate-prompt-viewer');

    var deleteButton = document.createElement('button');
    deleteButton.type = 'button';
    deleteButton.className = 'generate-result-delete';
    deleteButton.textContent = '×';
    deleteButton.title = 'Permanently delete this generation';
    deleteButton.setAttribute('aria-label', deleteButton.title);
    deleteButton.dataset.generateDeleteStorageId = String(result.storageId || '');

    footer.appendChild(primary);
    footer.appendChild(details);
    footer.appendChild(prompt);
    card.appendChild(mediaHost);
    card.appendChild(deleteButton);
    card.appendChild(footer);
    return card;
  }

  function syncGenerateResultRating(storageId, rating) {
    var value = Math.max(0, Math.min(5, Number(rating || 0)));
    document.querySelectorAll('[data-generate-rating-storage-id]').forEach(function (star) {
      if (String(star.dataset.generateRatingStorageId || '') !== String(storageId || '')) return;
      var active = Number(star.dataset.generateRatingValue || 0) <= value;
      star.classList.toggle('active', active);
      star.textContent = active ? '★' : '☆';
      star.disabled = false;
    });
  }

  function renderResults(results) {
    var host = el('generate-results');
    var librarySummary = el('generate-library-summary');
    if (!host || !librarySummary) throw new Error('Generations Library markup is missing.');
    var items = Array.isArray(results) ? results : [];
    generateState.results = items;
    librarySummary.textContent = items.length ? String(items.length) + ' generated item' + (items.length === 1 ? '' : 's') : 'No generated media yet';
  
    var desired = {};
    items.forEach(function (result) { desired[resultKey(result)] = result; });
    host.querySelectorAll('.generate-result-card[data-result-key]').forEach(function (card) {
      if (!desired[String(card.dataset.resultKey || '')]) card.remove();
    });
  
    var existingKeys = {};
    host.querySelectorAll('.generate-result-card[data-result-key]').forEach(function (card) {
      existingKeys[String(card.dataset.resultKey || '')] = true;
    });
    var empty = host.querySelector('.generate-results-empty');
    if (items.length && empty) empty.remove();
  
    items.slice().reverse().forEach(function (result) {
      var key = resultKey(result);
      if (!key || existingKeys[key]) return;
      host.insertBefore(buildResultCard(result), host.firstChild);
      existingKeys[key] = true;
    });
    if (!items.length && !host.querySelector('.generate-result-card') && !host.querySelector('.generate-results-empty')) {
      empty = document.createElement('div');
      empty.className = 'generate-results-empty';
      empty.textContent = 'Generated media will appear here.';
      host.appendChild(empty);
    }
  
    renderTakes(items);
    if (generateState.activePendingJobId) {
      var completed = items.find(function (result) { return String(result.jobId || '') === generateState.activePendingJobId; });
      if (completed) renderActiveResult(completed);
    } else if (generateState.activeResultKey) {
      var selected = items.find(function (result) { return resultKey(result) === generateState.activeResultKey; });
      if (selected) renderActiveResult(selected);
      else if (generateState.inspectedResult && resultKey(generateState.inspectedResult) === generateState.activeResultKey) {
        renderActiveResult(generateState.inspectedResult);
      } else if (items.length) {
        renderActiveResult(items[0]);
      } else {
        generateState.activeResultKey = '';
        generateState.inspectedResult = null;
        renderStageEmpty();
      }
    } else if (items.length && !generateState.freshDraft) {
      renderActiveResult(items[0]);
    } else {
      renderStageEmpty();
    }
    syncPromptAssistantDependencies();
  }

  // Pending Take configuration is requested only on an explicit click.
  // Never let a late response overwrite a newly selected Take or draft.
  var pendingRestoreSelection = 0;
  function selectPendingGeneration(jobId) {
    var job = generateState.pendingJobsById[jobId];
    if (!job) throw new Error('Pending generation request is missing.');
    var selection = ++pendingRestoreSelection;
    var navigationVersion = generateState.navigationVersion;
    renderPendingStage(job);
    return requestJson('/fs/inference?job=' + encodeURIComponent(jobId) + '&configuration=1').then(function (payload) {
      if (selection !== pendingRestoreSelection || navigationVersion !== generateState.navigationVersion ||
          !generateState.open ||
          (generateState.activePendingJobId !== jobId && generateState.activeResultKey !== jobId)) return;
      var saved = payload && payload.job;
      if (!saved || String(saved.jobId || '') !== jobId || saved.client !== 'generate')
        throw new Error('Could not retrieve the selected pending generation.');
      var configuration = saved.generationConfiguration;
      if (!configuration || !String(configuration.sourcePrompt || '').trim())
        throw new Error('Pending generation has no restorable submitted configuration.');
      loadGenerateTakeIntoEditor({
        jobId: jobId,
        modelId: saved.modelId,
        sourcePrompt: configuration.sourcePrompt,
        settings: configuration.settings,
        loras: configuration.loras,
        references: configuration.references
      });
    });
  }

  function selectGenerationResult(result) {
    ++pendingRestoreSelection;
    loadGenerateTakeIntoEditor(result);
    renderActiveResult(result);
  }

  function startNewGeneration() {
    if (generateState.director.busy) throw new Error('Wait for Prompt Assistant to finish before starting a new generation.');
    ++pendingRestoreSelection;
    switchGenerateEditorMode('working');
    closeGenerateLoraPicker();
    resetGeneratePromptScratch();
    var model = currentModel() || generateState.models[0];
    if (model) {
      generateState.modelId = String(model.id);
      el('generate-model').value = generateState.modelId;
      syncGenerateHeaderModel();
      renderModelForm();
    }
    generateState.activePendingJobId = '';
    generateState.activeResultKey = '';
    generateState.inspectedResult = null;
    generateState.freshDraft = true;
    generateState.workingDraftDirty = false;
    generateState.workingSnapshot = captureGenerateEditorSnapshot();
    renderStageEmpty();
    syncActiveTakeState();
    setGenerateViewMode('create');
  }

  function deleteGenerationResult(storageId, button) {
    if (!storageId) throw new Error('Generation result is missing its storage identity.');
    if (!window.confirm('Permanently delete this generation and all of its artifacts?')) return;
    button.disabled = true;
    return postJson('/fs/generate/result/delete', { storageId: storageId }).then(function () {
      if (generateState.inspectedResult && String(generateState.inspectedResult.storageId || '') === storageId) {
        generateState.inspectedResult = null;
        generateState.activeResultKey = '';
      }
      return refreshResults();
    }).catch(function (err) {
      button.disabled = false;
      reportError(err, 'Delete failed');
    });
  }

  function refreshResults() {
    return requestJson('/fs/generate/results?limit=60').then(function (payload) {
      renderResults(payload.results || []);
      return payload.results || [];
    }).catch(function (err) {
      reportError(err);
      return generateState.results;
    });
  }

  function directorJobRequest(jobId) {
    return requestJson('/fs/director/job?job=' + encodeURIComponent(jobId) + '&consume=1').then(function (payload) {
      if (!payload.job) throw new Error('Prompt Assistant job response is missing its job.');
      trackTransientLlmJob(payload.job);
      if (['completed', 'failed', 'cancelled', 'stopped', 'interrupted'].indexOf(String(payload.job.status || '')) !== -1) {
        reportTransientLlmTiming(payload.job);
      }
      return payload.job;
    });
  }

  function directorJobPollDelay(job) {
    return String(job && job.status || '') === 'queued' ? 3000 : 1500;
  }

  function waitForDirectorJob(job) {
    if (!job || !job.jobId) throw new Error('Prompt Assistant did not return a queued job.');
    function poll(current) {
      var status = String(current.status || '');
      if (status === 'completed') return Promise.resolve(current.result || {});
      if (['failed', 'cancelled', 'stopped', 'interrupted'].indexOf(status) !== -1) {
        var terminalError = new Error(current.error || ('Prompt Assistant job ' + status + '.'));
        terminalError.jobStatus = status;
        throw terminalError;
      }
      return new Promise(function (resolve) { setTimeout(resolve, directorJobPollDelay(current)); }).then(function () {
        return directorJobRequest(current.jobId);
      }).then(poll);
    }
    return poll(job);
  }

  function queueDirectorRequest(payload) {
    return postJson('/fs/generate/director', payload).then(function (response) {
      trackTransientLlmJob(response.job);
      generateState.director.jobId = String(response.job && response.job.jobId || '');
      generateState.director.requestDiagnostic = response.job && response.job.request || null;
      return waitForDirectorJob(response.job);
    });
  }

  function generateDirectorRequestDiagnosticLabel(request) {
    request = request && typeof request === 'object' ? request : null;
    if (!request) return '';
    var count = Number(request.messageCount) || 0;
    var chars = Number(request.contentChars) || 0;
    return 'Prompt sent · ' + (count === 1 ? '1 msg' : String(count) + ' msgs') + ' · ' + chars.toLocaleString() + ' chars · Inspect';
  }

  function directorActivityForCurrentJob(activity, queue) {
    var jobId = String(generateState.director.jobId || '');
    if (!jobId || !queue || !Array.isArray(queue.jobs)) return activity;
    var job = queue.jobs.find(function (candidate) {
      return String(candidate.jobId || '') === jobId;
    });
    if (!job) return Object.assign({}, activity || {}, { jobId: jobId });
    if (String(job.status || '') === 'queued' && String(queue.activeJobId || '') !== jobId) {
      return Object.assign({}, activity || {}, {
        active: true,
        phase: 'queued',
        model: job.modelId || '',
        operation: job.operation || '',
        startedAt: job.createdAt,
        jobId: jobId,
        jobStatus: 'queued'
      });
    }
    return Object.assign({}, activity || {}, {
      jobId: jobId,
      jobStatus: String(job.status || '')
    });
  }

  function stopDirectorJob() {
    var button = el('generate-director-stop');
    var jobId = String(generateState.director.jobId || '');
    if (!button || !jobId || button.disabled) return;
    button.disabled = true;
    button.textContent = 'Stopping…';
    resetLlmExecution().then(function () {
      return refreshDirectorActivity();
    }).catch(function (err) {
      button.disabled = false;
      button.textContent = 'Stop';
      reportError(err, 'Stop failed');
    });
  }

  function directorPhaseLabel(phase) {
    var labels = {
      queued: 'Queued…',
      preparing: 'Preparing…',
      freeing_comfy: 'Preparing GPU…',
      loading_model: 'Loading model…',
      generating: 'Generating response…',
      complete: 'Complete',
      stopped: 'Stopped',
      error: 'Failed'
    };
    return labels[String(phase || '')] || 'Working…';
  }

  function directorMemoryGiB(mib) {
    var value = Number(mib);
    return isFinite(value) && value >= 0 ? (value / 1024).toFixed(1) + ' GiB' : '';
  }

  function directorBytesGiB(bytes) {
    var value = Number(bytes);
    return isFinite(value) && value >= 0 ? (value / (1024 * 1024 * 1024)).toFixed(1) + ' GiB' : '';
  }

  function directorTokenCount(value) {
    var count = Number(value);
    if (!isFinite(count) || count < 0) return '';
    if (count < 1000) return String(Math.round(count));
    if (count < 10000) return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return Math.round(count / 1000) + 'k';
  }

  function directorLiveStats(activity) {
    var slot = activity && activity.slot && typeof activity.slot === 'object' ? activity.slot : null;
    if (!slot || String(activity.phase || '') !== 'generating') {
      generateState.director.activitySlotSample = null;
      return [];
    }

    var now = Date.now();
    var generated = Number(slot.generatedTokens);
    var promptTokens = Number(slot.promptTokens);
    var promptProcessed = Number(slot.promptProcessed);
    var contextSize = Number(slot.contextSize || activity.contextSize);
    var maxTokens = Number(slot.maxTokens);
    var parts = [];

    if (isFinite(generated) && generated >= 0) {
      var previous = generateState.director.activitySlotSample;
      var processed = isFinite(promptProcessed) ? promptProcessed : 0;
      var changed = !previous || generated !== previous.tokens || processed !== previous.promptProcessed;
      var lastChangeTime = previous ? previous.lastChangeTime : now;
      if (previous && generated > previous.tokens && now > previous.time) {
        var speed = (generated - previous.tokens) / ((now - previous.time) / 1000);
        if (isFinite(speed) && speed > 0) parts.push((speed >= 10 ? speed.toFixed(0) : speed.toFixed(1)) + ' tok/s');
      }
      if (changed) lastChangeTime = now;
      generateState.director.activitySlotSample = {
        tokens: generated,
        promptProcessed: processed,
        time: now,
        lastChangeTime: lastChangeTime
      };
      parts.unshift(directorTokenCount(generated) + ' generated');
      var stalledSeconds = Math.floor((now - lastChangeTime) / 1000);
      if (stalledSeconds >= 30) parts.push('no token progress ' + String(stalledSeconds) + 's');
    }

    if (isFinite(promptTokens) && promptTokens > 0) {
      if (isFinite(promptProcessed) && promptProcessed >= 0 && promptProcessed < promptTokens) {
        parts.push(directorTokenCount(promptProcessed) + '/' + directorTokenCount(promptTokens) + ' prompt');
      } else {
        parts.push(directorTokenCount(promptTokens) + ' prompt');
      }
    }

    if (isFinite(contextSize) && contextSize > 0) {
      var used = (isFinite(promptTokens) ? promptTokens : 0) + (isFinite(generated) ? generated : 0);
      parts.push(directorTokenCount(used) + '/' + directorTokenCount(contextSize) + ' ctx');
    }
    if (isFinite(maxTokens)) parts.push(maxTokens < 0 ? 'output Auto' : ('max ' + directorTokenCount(maxTokens) + ' out'));
    return parts;
  }

  function directorMemorySample(system) {
    var gpu = system && system.gpu;
    var primary = gpu && gpu.available && Array.isArray(gpu.gpus) ? gpu.gpus[0] : null;
    var ram = system && system.ram;
    var ramBytes = ram && ram.available ? Number(ram.used) : NaN;
    var vramMiB = primary ? Number(primary.memoryUsed) : NaN;
    if (!isFinite(ramBytes) || !isFinite(vramMiB)) return null;
    return {
      ramBytes: ramBytes,
      vramBytes: vramMiB * 1024 * 1024
    };
  }

  function updateDirectorModelLoad(activity, system) {
    var meter = el('generate-director-model-load');
    var label = el('generate-director-model-load-label');
    var fill = el('generate-director-model-load-fill');
    if (!meter || !label || !fill) return;

    var phase = String(activity && activity.phase || '');
    var sample = directorMemorySample(system);
    if (phase !== 'loading_model') {
      meter.classList.add('hidden');
      if (sample) generateState.director.activityLastMemory = sample;
      if (phase === 'preparing' || phase === 'queued' || phase === 'freeing_comfy') {
        generateState.director.activityLoadBaseline = null;
        generateState.director.activityLoadModelId = '';
      }
      return;
    }

    var modelId = String(activity && activity.model || '');
    if (generateState.director.activityLoadModelId !== modelId) {
      generateState.director.activityLoadModelId = modelId;
      generateState.director.activityLoadBaseline = generateState.director.activityLastMemory || sample;
    } else if (!generateState.director.activityLoadBaseline && sample) {
      generateState.director.activityLoadBaseline = generateState.director.activityLastMemory || sample;
    }

    var track = meter.querySelector('.director-model-load-track');
    var modelSizeBytes = Number(activity && activity.modelSizeBytes);
    var baseline = generateState.director.activityLoadBaseline;
    meter.classList.remove('hidden');

    if (!sample || !baseline) {
      label.textContent = 'Waiting for memory sample…';
      fill.style.width = '0%';
      if (track) track.removeAttribute('aria-valuenow');
      meter.title = 'Waiting for a RAM / VRAM sample before estimating Director model residency.';
      return;
    }

    if (!isFinite(modelSizeBytes) || modelSizeBytes <= 0) {
      label.textContent = 'Model size unavailable';
      fill.style.width = '0%';
      if (track) track.removeAttribute('aria-valuenow');
      meter.title = 'llama.cpp did not expose a usable size for the selected model. WebCap does not scan the model directory to estimate it.';
      return;
    }

    var ramDelta = Math.max(0, sample.ramBytes - baseline.ramBytes);
    var vramDelta = Math.max(0, sample.vramBytes - baseline.vramBytes);
    var residentBytes = Math.max(0, ramDelta + vramDelta);
    var displayBytes = Math.min(modelSizeBytes, residentBytes);
    var percent = Math.max(0, Math.min(100, residentBytes / modelSizeBytes * 100));
    label.textContent = '≈ ' + directorBytesGiB(displayBytes) + ' / ' + directorBytesGiB(modelSizeBytes) + ' · ~' + Math.round(percent) + '%';
    fill.style.width = percent.toFixed(1) + '%';
    if (track) track.setAttribute('aria-valuenow', String(Math.round(percent)));
    meter.title = 'Approximate model residency from RAM + VRAM growth since loading began. mmap, caching, and GPU offload can make this differ from the GGUF file size.';
  }

  function directorTrendPath(history, key) {
    var path = '';
    var cutoff = Date.now() - 60000;
    history.forEach(function (sample, index) {
      var value = sample[key];
      if (!isFinite(value)) return;
      var x = Math.max(0, Math.min(120, (sample.time - cutoff) / 60000 * 120));
      var y = 28 - Math.max(0, Math.min(100, value)) * 0.26;
      path += (path ? ' L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    });
    return path;
  }

  function updateDirectorTrend(activity, system) {
    var graph = el('generate-director-activity-trend');
    if (!graph) throw new Error('Prompt Assistant system history markup is missing.');
    var remote = String(activity && activity.runtimeMode || '') === 'remote';
    graph.classList.toggle('is-remote', remote);
    var legend = graph.querySelector('.director-activity-trend-legend');
    var plot = graph.querySelector('svg');
    if (legend) legend.classList.toggle('hidden', remote);
    if (plot) plot.classList.toggle('hidden', remote);
    if (remote) {
      generateState.director.activityHistory = [];
      graph.setAttribute('aria-label', 'Remote runtime telemetry');
      return;
    }
    var gpu = system && system.gpu;
    var primary = gpu && gpu.available && Array.isArray(gpu.gpus) ? gpu.gpus[0] : null;
    var ram = system && system.ram;
    var vramPercent = primary ? Number(primary.memoryUsed) / Number(primary.memoryTotal) * 100 : NaN;
    var ramPercent = ram && ram.available ? Number(ram.used) / Number(ram.total) * 100 : NaN;
    var gpuPercent = primary ? Number(primary.utilization) : NaN;
    var gpuTemperature = primary ? Number(primary.temperature) : NaN;
    if (isFinite(vramPercent) || isFinite(ramPercent) || isFinite(gpuPercent) || isFinite(gpuTemperature)) {
      generateState.director.activityHistory.push({
        time: Date.now(),
        ram: ramPercent,
        vram: vramPercent,
        gpu: gpuPercent,
        thermal: gpuTemperature
      });
      if (generateState.director.activityHistory.length > 40) generateState.director.activityHistory.shift();
    }
    var cutoff = Date.now() - 60000;
    while (generateState.director.activityHistory.length && generateState.director.activityHistory[0].time < cutoff) generateState.director.activityHistory.shift();
    var history = generateState.director.activityHistory;
    graph.querySelector('.director-activity-trend-ram-line').setAttribute('d', directorTrendPath(history, 'ram'));
    graph.querySelector('.director-activity-trend-vram-line').setAttribute('d', directorTrendPath(history, 'vram'));
    graph.querySelector('.director-activity-trend-gpu-line').setAttribute('d', directorTrendPath(history, 'gpu'));
    graph.querySelector('.director-activity-trend-thermal-line').setAttribute('d', directorTrendPath(history, 'thermal'));
    var latest = history[history.length - 1];
    var latestParts = [];
    if (latest) {
      if (isFinite(latest.ram)) latestParts.push('RAM ' + Math.round(latest.ram) + '%');
      if (isFinite(latest.vram)) latestParts.push('VRAM ' + Math.round(latest.vram) + '%');
      if (isFinite(latest.gpu)) latestParts.push('GPU ' + Math.round(latest.gpu) + '%');
      if (isFinite(latest.thermal)) latestParts.push('GPU temperature ' + Math.round(latest.thermal) + '°C');
    }
    graph.setAttribute('aria-label', latestParts.length
      ? 'System history for the last minute. Latest: ' + latestParts.join(', ') + '. ' + history.length + ' samples.'
      : 'System history, waiting for samples');
  }
  function positionDirectorActivity() {
    var card = el('generate-director-activity');
    var panel = card && card.closest('.generate-prompt-panel');
    var target = el('generate-prompt');
    if (!card || !panel || !target || card.classList.contains('hidden')) return;
    var panelRect = panel.getBoundingClientRect();
    var targetRect = target.getBoundingClientRect();
    var inset = 7;
    card.style.left = Math.round(targetRect.left - panelRect.left + inset) + 'px';
    card.style.top = Math.round(targetRect.top - panelRect.top + inset) + 'px';
    card.style.width = Math.round(Math.max(260, targetRect.width - inset * 2)) + 'px';
    card.style.height = Math.round(Math.max(110, targetRect.height - inset * 2)) + 'px';
  }

  function renderDirectorActivity(activity, system) {
    var card = el('generate-director-activity');
    var phase = el('generate-director-activity-phase');
    var detail = el('generate-director-activity-detail');
    var stop = el('generate-director-stop');
    var copy = el('generate-director-prompt-copy');
    if (!card || !phase || !detail || !stop || !copy) throw new Error('Prompt Assistant activity markup is missing.');

    var phaseName = String(activity && activity.phase || '');
    var terminal = activity && ['complete', 'error', 'stopped'].indexOf(phaseName) !== -1;
    var visible = directorActivityActive() || (activity && activity.active) || terminal;
    card.classList.toggle('hidden', !visible);
    var jobId = String(activity && activity.jobId || generateState.director.jobId || '');
    var jobStatus = String(activity && activity.jobStatus || '');
    var canStop = !!jobId && ['completed', 'failed', 'cancelled', 'stopped', 'interrupted'].indexOf(jobStatus) === -1;
    stop.classList.toggle('hidden', !canStop);
    stop.disabled = jobStatus === 'stopping';
    stop.textContent = jobStatus === 'stopping' ? 'Stopping…' : 'Stop';
    var requestLabel = generateDirectorRequestDiagnosticLabel(generateState.director.requestDiagnostic);
    copy.classList.toggle('hidden', !requestLabel);
    copy.textContent = requestLabel;
    copy.title = requestLabel ? 'Copy the exact messages WebCap sent to the LLM' : '';
    if (!visible) return;

    positionDirectorActivity();
    updateDirectorTrend(activity, system);
    updateDirectorModelLoad(activity, String(activity && activity.runtimeMode || '') === 'remote' ? null : system);
    phase.textContent = directorPhaseLabel(activity && activity.phase);
    var startedAt = Number(activity && activity.startedAt) || generateState.director.activityStartedAt;
    var parts = [];
    if (startedAt) {
      parts.push('<span>' + escapeHtml(String(Math.max(0, Math.round(Date.now() / 1000 - startedAt))) + 's elapsed') + '</span>');
    }
    directorLiveStats(activity).forEach(function (stat) {
      parts.push('<span>' + escapeHtml(stat) + '</span>');
    });

    var isRemote = String(activity && activity.runtimeMode || '') === 'remote';
    if (isRemote) {
      var provider = String(activity && activity.runtimeProvider || '').trim();
      parts.push('<span>' + escapeHtml(provider === 'ollama' ? 'Remote Ollama' : 'Remote') + '</span>');
      var showRemoteModelTelemetry = phaseName !== 'queued';
      var remoteModelSizeBytes = showRemoteModelTelemetry ? Number(activity && activity.modelSizeBytes) : NaN;
      if (isFinite(remoteModelSizeBytes) && remoteModelSizeBytes > 0) {
        parts.push('<span>Model ' + escapeHtml(directorBytesGiB(remoteModelSizeBytes)) + '</span>');
      }
      var remoteVramBytes = showRemoteModelTelemetry ? Number(activity && activity.remoteModelVramBytes) : NaN;
      if (isFinite(remoteVramBytes) && remoteVramBytes > 0) {
        parts.push('<span title="Model bytes reported resident on the remote GPU">GPU-resident ' + escapeHtml(directorBytesGiB(remoteVramBytes)) + '</span>');
      }
      var remoteContextSize = showRemoteModelTelemetry ? Number(activity && activity.contextSize) : NaN;
      if (isFinite(remoteContextSize) && remoteContextSize > 0) {
        parts.push('<span>' + escapeHtml(directorTokenCount(remoteContextSize)) + ' ctx</span>');
      }
    }

    var gpu = !isRemote && system && system.gpu;
    var primary = gpu && gpu.available && Array.isArray(gpu.gpus) ? gpu.gpus[0] : null;
    if (primary) {
      var utilization = Number(primary.utilization);
      if (isFinite(utilization)) {
        parts.push('<span title="GPU utilization">GPU ' + Math.round(utilization) + '%</span>');
      }
      var memoryUsed = Number(primary.memoryUsed);
      var memoryTotal = Number(primary.memoryTotal);
      var used = directorMemoryGiB(memoryUsed);
      var total = directorMemoryGiB(memoryTotal);
      var vramPercent = memoryTotal > 0 ? memoryUsed / memoryTotal * 100 : NaN;
      if (isFinite(vramPercent)) {
        var vramTitle = used && total ? used + ' used of ' + total : '';
        parts.push('<span' + (vramTitle ? ' title="' + escapeHtml(vramTitle) + '"' : '') + '>VRAM ' + Math.round(vramPercent) + '%</span>');
      }
    }

    var ram = !isRemote && system && system.ram;
    if (ram && ram.available) {
      var ramUsedBytes = Number(ram.used);
      var ramTotalBytes = Number(ram.total);
      var ramUsed = directorBytesGiB(ramUsedBytes);
      var ramTotal = directorBytesGiB(ramTotalBytes);
      var ramPercent = ramTotalBytes > 0 ? ramUsedBytes / ramTotalBytes * 100 : NaN;
      if (isFinite(ramPercent)) {
        var ramTitle = ramUsed && ramTotal ? ramUsed + ' used of ' + ramTotal : '';
        parts.push('<span' + (ramTitle ? ' title="' + escapeHtml(ramTitle) + '"' : '') + '>RAM ' + Math.round(ramPercent) + '%</span>');
      }
    }
    detail.innerHTML = parts.join(' · ');
  }

  function directorActivityActive() {
    return generateState.director.busy;
  }

  function refreshDirectorActivity() {
    if (!directorActivityActive()) return Promise.resolve();
    return Promise.all([
      requestJson('/fs/director/activity'),
      requestJson('/fs/system_status').catch(function () { return null; })
    ]).then(function (values) {
      observeTransientLlmActivity(values[0]);
      renderDirectorActivity(directorActivityForCurrentJob(values[0], values[0] && values[0].queue), values[1]);
    }).catch(function () {
      renderDirectorActivity({ phase: 'preparing', active: true }, null);
    }).then(function () {
      if (!directorActivityActive()) return;
      if (generateState.director.activityTimer) clearTimeout(generateState.director.activityTimer);
      generateState.director.activityTimer = setTimeout(refreshDirectorActivity, 2500);
    });
  }

  function startDirectorActivity() {
    var assistant = el('generate-prompt-assistant');
    if (assistant) assistant.open = true;
    generateState.director.activityStartedAt = Date.now() / 1000;
    generateState.director.activityHistory = [];
    generateState.director.requestDiagnostic = null;
    generateState.director.activitySlotSample = null;
    renderDirectorActivity({ phase: 'preparing', active: true, startedAt: generateState.director.activityStartedAt }, null);
    refreshDirectorActivity();
  }

  function finishDirectorActivity() {
    if (generateState.director.activityTimer) clearTimeout(generateState.director.activityTimer);
    generateState.director.activityTimer = 0;
    requestJson('/fs/director/activity').then(function (activity) {
      renderDirectorActivity(activity, null);
    }).catch(function () {
      renderDirectorActivity({ phase: 'complete', active: false }, null);
    }).then(function () {
      setTimeout(function () {
        var card = el('generate-director-activity');
        if (!directorActivityActive() && card) card.classList.add('hidden');
      }, 2200);
    });
  }

  function setDirectorStatus(message) {
    generateState.director.status = String(message || '');
    var status = el('generate-director-status');
    if (status) status.textContent = generateState.director.status;
  }

  function syncPromptAssistantDependencies() {
    var runButton = el('generate-run-btn');
    if (!runButton) throw new Error('Generate action markup is missing.');
    var assistantBusy = generateState.director.busy;
    syncGenerateRunLabel();

    [
      'generate-model',
      'app-header-generate-model',
      'generate-prompt',
      'generate-director-instruction',
      'generate-aspect',
      'generate-megapixels',
      'generate-duration',
      'generate-sampling-mode',
      'generate-dimensions',
      'generate-seed',
      'generate-reference-first_frame',
      'generate-reference-last_frame'
    ].forEach(function (id) {
      var control = el(id);
      if (control) control.disabled = assistantBusy;
    });
    ['first_frame', 'last_frame'].forEach(syncReferenceDropzone);

    document.querySelectorAll('[data-generate-prompt-use], [data-generate-open-result-key]').forEach(function (button) {
      button.disabled = assistantBusy;
    });
  }

  function renderDirector() {
    var select = el('generate-director-model');
    var status = el('generate-director-status');
    var restore = el('generate-director-restore');
    var expand = el('generate-director-write');
    var refine = el('generate-director-refine');
    var refresh = el('generate-director-refresh');
    if (!select || !status || !restore || !expand || !refine || !refresh) return;

    syncPromptAssistantDependencies();
    refresh.disabled = generateState.director.busy;

    restore.classList.toggle('hidden', generateState.director.previousPrompt === null);
    if (!generateState.director.available) {
      select.innerHTML = '<option value="">Prompt Assistant unavailable</option>';
      selectDirectorModelOption(select, generateState.director.modelId);
      select.disabled = true;
      expand.disabled = true;
      refine.disabled = true;
      status.textContent = generateState.director.status;
      return;
    }

    var preferred = getDirectorModelPreference();
    var chosen = renderDirectorModelOptions(select, generateState.director.models, preferred, true);
    generateState.director.modelId = chosen;
    if (!preferred && chosen) setDirectorModelPreference('webcap.generate.directorModel', chosen);
    select.value = chosen;
    select.disabled = generateState.director.busy || !chosen;
    expand.disabled = generateState.director.busy || !chosen;
    refine.disabled = generateState.director.busy || !chosen;
    restore.disabled = generateState.director.busy;
    status.textContent = chosen ? generateState.director.status : 'No Prompt Assistant models';
  }

  function refreshDirector() {
    return requestJson('/fs/generate/director').then(function (payload) {
      generateState.director.available = !!payload.available;
      generateState.director.models = payload.models || [];
      renderDirector();
      return payload;
    }).catch(function (err) {
      generateState.director.available = false;
      renderDirector();
      reportError(err);
    });
  }

  function restoreDirectorPrompt() {
    if (generateState.director.busy || generateState.director.previousPrompt === null) return;
    if (!noteGenerateEditorEdit(false)) return;
    var prompt = el('generate-prompt');
    setGeneratePromptText(generateState.director.previousPrompt);
    generateState.director.previousPrompt = null;

    setDirectorStatus('Previous prompt restored.');
    renderDirector();
  }

  function stageForGenerateModel(modelId) {
    if (modelId === 'minimax_h3') return 'h3';
    if (modelId === 'krea2_raw') return 'krea2';
    return '';
  }

  function planGenerateLoras(operation) {
    var stage = stageForGenerateModel(generateState.modelId);
    if (!stage) throw new Error('LoRA planning is not configured for this generation model.');
    var originalModelId = generateState.modelId;
    var originalPrompt = el('generate-prompt').value;
    var originalInstruction = el('generate-director-instruction').value;
    generateState.director.busy = true;
    setDirectorStatus('Finding relevant enriched LoRAs…');
    renderDirector();
    startDirectorActivity();
    var continueWithoutMatches = false;
    var approvedPhrases = [];
    return postJson('/fs/lora_library/plan', {
      stage: stage,
      intent: [originalPrompt, operation === 'refine_prompt' ? originalInstruction : ''].filter(Boolean).join('\\n'),
      existing: {storyWide: selectedLoras(originalModelId).map(function (item) {
        return {name: item.name, strength: item.strength};
      })},
      directorModel: generateState.director.modelId
    }).then(function (response) {
      if (response.empty) return {proposal: {storyWide: []}, empty: true};
      trackTransientLlmJob(response.job);
      generateState.director.jobId = String(response.job && response.job.jobId || '');
      return waitForDirectorJob(response.job);
    }).then(function (result) {
      if (generateState.modelId !== originalModelId ||
          el('generate-prompt').value !== originalPrompt ||
          el('generate-director-instruction').value !== originalInstruction) {
        throw new Error('Generate inputs changed during LoRA planning. Review was discarded.');
      }
      if (result.empty) {
        setDirectorStatus('No enriched LoRA suggestions; continuing prompt authoring.');
        continueWithoutMatches = true;
        return;
      }
      return requestJson('/fs/lora_library').then(function (library) {
        var options = (library.items || []).filter(function (item) {
          return item.stage === stage && item.enriched;
        }).map(function (item) {
          return Object.assign({name:item.name}, item.enrichment || {});
        });
        var selected = (result.proposal || {}).storyWide || [];
        if (!selected.length) {
          continueWithoutMatches = true;
          setDirectorStatus('Director found no additional LoRAs.');
          return;
        }
        window.openDirectorLoraReview({items:selected, catalogue:options, apply:function (choices) {
          if (generateState.modelId !== originalModelId || el('generate-prompt').value !== originalPrompt) {
            throw new Error('Generation context changed; request new suggestions.');
          }
          return postJson('/fs/lora_library/resolve', {
            stage:stage, names:choices.map(function (item) { return item.name; })
          }).then(function (resolved) {
            if (generateState.modelId !== originalModelId ||
                el('generate-prompt').value !== originalPrompt) {
              throw new Error('Generate context changed during LoRA resolution.');
            }
            var selectedLoraList = selectedLoras(originalModelId);
            choices.forEach(function (item) {
              var name = resolved.names[item.name];
              if (!name) throw new Error('ComfyUI did not resolve LoRA: ' + item.name);
              var found = selectedLoraList.find(function (current) { return current.name === name; });
              if (found) found.strength = item.strength;
              else selectedLoraList.push({name:name, strength:item.strength});
            });
          var phrases = choices.reduce(function (all, item) { return all.concat(item.phrases || []); }, []);
          approvedPhrases = phrases.slice();
          var missing = phrases.filter(function (phrase) {
            return originalPrompt.toLowerCase().indexOf(phrase.toLowerCase()) === -1;
          });
          if (missing.length) setGeneratePromptText(originalPrompt +
            (originalPrompt.trim() ? ', ' : '') + missing.join(', '));
          noteGenerateEditorEdit(false);
          renderLoras();
          generateState.director.busy = false;
          renderDirector();
          return runDirector(operation, true, approvedPhrases);
          });
        }});
        setDirectorStatus('Review LoRA suggestions before applying.');
      });
    }).catch(function (error) {
      setDirectorStatus('LoRA planning failed; current prompt and selections are unchanged.');
      reportError(error, 'Director LoRA planning failed');
    }).then(function () {
      generateState.director.busy = false;
      generateState.director.jobId = '';
      renderDirector();
      finishDirectorActivity();
      if (continueWithoutMatches) return runDirector(operation, true);
    });
  }

  function runDirector(operation, skipPlanning, approvedVocabulary) {
    if (generateState.director.busy) return;
    if (generateState.editorMode === 'loaded' && !promoteLoadedTakeToWorking(false)) return;
    if (!skipPlanning && el('generate-director-lora-enable').checked) return planGenerateLoras(operation);
    if (!generateState.director.modelId) throw new Error('Choose a Prompt Assistant model.');
    var promptNode = el('generate-prompt');
    var prompt = String(promptNode.value || '').trim();
    var instruction = String(el('generate-director-instruction').value || '').trim();
    promptAssistantInstructionHistory.remember(instruction, el('generate-director-instruction'));
    var previousPrompt = promptNode.value;
    var requestModelId = String(generateState.modelId || '');
    generateState.director.busy = true;
    setDirectorStatus('Prompt Assistant working…');
    renderDirector();
    startDirectorActivity();
    return queueDirectorRequest({
      operation: operation,
      directorModel: generateState.director.modelId,
      modelId: requestModelId,
      prompt: prompt,
      instruction: instruction,
      settings: collectSettings(),
      referenceRoles: ['first_frame', 'last_frame'].filter(function (role) {
        var input = el('generate-reference-' + role);
        return !!(input && input.files && input.files[0]);
      })
    }).then(function (payload) {
      var rewritten = String(payload.result || '');
      (approvedVocabulary || []).forEach(function (phrase) {
        if (!rewritten.toLowerCase().includes(phrase.toLowerCase())) {
          rewritten += (rewritten.trim() ? ', ' : '') + phrase;
        }
      });
      setGeneratePromptText(rewritten);
      noteGenerateEditorEdit(false);
      generateState.director.previousPrompt = previousPrompt;

      if (operation === 'refine_prompt') el('generate-director-instruction').value = '';
      setDirectorStatus(operation === 'write_prompt' ? 'Prompt expanded.' : 'Prompt refined.');
    }).catch(function (err) {
      if (err && ['stopped', 'cancelled'].indexOf(String(err.jobStatus || '')) !== -1) {
        setDirectorStatus('Prompt Assistant stopped.');
      } else {
        setDirectorStatus('Prompt Assistant failed.');
        reportError(err);
      }
    }).then(function () {
      generateState.director.busy = false;
      generateState.director.jobId = '';
      renderDirector();
      finishDirectorActivity();
    });
  }

  function refreshCapabilities() {
    setStatus('Loading generation capabilities…');
    return requestJson('/fs/generate/capabilities').then(function (payload) {
      generateState.models = payload.models || [];
      generateState.unavailableModels = payload.unavailableModels || [];
      // Before the first capabilities response, the DOM still contains empty controls.
      // Only preserve an editor that has actually been initialized from model defaults.
      var editing = generateState.formInitialized ? captureGenerateEditorSnapshot() : null;
      populateModelSelector();
      if (editing && generateState.models.some(function (item) { return item.id === editing.modelId; }))
        applyGenerateEditorSnapshot(editing);
      if (generateState.models.length) generateState.formInitialized = true;

      if (payload.available === false) {
        setStatus(String(payload.error || 'ComfyUI unavailable.'));
        return;
      }

      if (!generateState.models.length) {
        var unavailable = generateState.unavailableModels.map(function (model) {
          return model.label + ': ' + model.error;
        }).join(' · ');
        throw new Error(unavailable || 'No generation models are available.');
      }

      if (generateState.unavailableModels.length && typeof window.reportConsoleWarning === 'function') {
        generateState.unavailableModels.forEach(function (model) {
          window.reportConsoleWarning('Generate', model.label + ' unavailable: ' + model.error);
        });
      }
      setStatus('Ready.');
    }).catch(function (err) {
      reportError(err, 'Settings unavailable');
    });
  }

  function resetGeneratePromptScratch() {
    var prompt = el('generate-prompt');
    if (!prompt) throw new Error('Generate prompt editor is missing.');
    if (generateState.open) setGeneratePromptText('');
    else prompt.value = ''; // Initial startup has no working draft to checkpoint.
    prompt.removeAttribute('data-model-id');
    generateState.modelId = getGenerateModelPreference();
    generateState.lorasByModel = {};
    generateState.lorasEnabledByModel = {};
    generateState.loraMode = 'selected';
    generateState.sweepSelections = {};
    generateState.promptLibrary.activeId = '';
    generateState.promptLibrary.query = '';
    var promptSearch = el('generate-prompt-library-search');
    if (!promptSearch) throw new Error('Generate prompt library search is missing.');
    promptSearch.value = '';
    setPromptLibraryOpen(false);
    generateState.director.previousPrompt = null;
    var instruction = el('generate-director-instruction');
    if (!instruction) throw new Error('Generate Director instruction input is missing.');
    instruction.value = '';
    ['first_frame', 'last_frame'].forEach(function (role) {
      var input = el('generate-reference-' + role);
      if (!input) throw new Error('Generate reference input is missing for ' + role + '.');
      input.value = '';
      syncReferenceDropzone(role);
    });
    setDirectorStatus('');
  }

  function openGenerateActivity(target) {
    if (window.closeMediaExplorerActivity) window.closeMediaExplorerActivity();
    target = target && typeof target === 'object' ? target : {};
    var navigationVersion = ++generateState.navigationVersion;
    var targetJobId = String(target.jobId || '');
    if (targetJobId) {
      trackGenerateJob(targetJobId);
      generateState.activePendingJobId = targetJobId;
      generateState.activeResultKey = '';
    }
    var frame = el('app-frame');
    var workspace = el('generate-workspace');
    if (!frame || !workspace) throw new Error('Generate workspace markup is missing.');
    if (typeof window.closeTestBenchActivity === 'function') window.closeTestBenchActivity();
    if (typeof window.closeStoryboardActivity === 'function') window.closeStoryboardActivity();
    generateState.open = true;
    generateState.director.modelId = getDirectorModelPreference('webcap.generate.directorModel');
    frame.classList.add('workspace-generate-open');
    workspace.classList.remove('hidden');
    setGenerateViewMode(targetJobId ? 'create' : generateState.viewMode);
    setTakesCollapsed(generateState.takesCollapsed);
    syncCancelQueuedButton();
    if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
    if (typeof window.syncShellLocationRoute === 'function') window.syncShellLocationRoute();
    return refreshCapabilities().then(function () {
      return Promise.all([refreshDirector(), refreshTrackedGenerateJobs(), refreshResults()]);
    }).then(function () {
      if (!generateState.open || navigationVersion !== generateState.navigationVersion) return;
      if (!target.storageId && !targetJobId && generateState.activeResultKey) {
        var selected = generateState.results.find(function (item) { return resultKey(item) === generateState.activeResultKey; });
        if (selected) renderActiveResult(selected);
      }
      if (!target.storageId) return;
      return requestJson('/fs/generate/result?storageId=' + encodeURIComponent(target.storageId)).then(function (payload) {
        if (!generateState.open || navigationVersion !== generateState.navigationVersion) return;
        selectGenerationResult(payload.result);
        setGenerateViewMode('create');
      });
    }).catch(reportError);
  }

  function closeGenerateActivity() {
    closeTakeDetails();
    generateState.navigationVersion++;
    var frame = el('app-frame');
    var workspace = el('generate-workspace');
    generateState.open = false;
    if (workspace) workspace.classList.add('hidden');
    if (frame) frame.classList.remove('workspace-generate-open');
    if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
    if (typeof window.syncShellLocationRoute === 'function') window.syncShellLocationRoute();
  }

  function bindUi() {
    var workspace = el('generate-workspace');
    if (!workspace) throw new Error('Generate workspace markup is missing.');
    promptAssistantInstructionHistory = createSessionPromptHistory();
    promptAssistantInstructionHistory.bind(el('generate-director-instruction'));
    bindReferenceDropzones();
    renderGenerateEditorTabs();

    // Catch the first actual edit after the browser has applied it. Do not
    // recreate the prompt element: its caret and first keystroke must survive.
    function onGenerateFieldEdit(event) {
      var target = event.target, id = target.id || '';
      if (id === 'generate-prompt' || generateEditorFieldIds.indexOf(id) !== -1 ||
          id === 'generate-lora-master-enabled' || id === 'generate-sweep-base' ||
          id === 'generate-sweep-strength' || id === 'generate-sweep-folder' ||
          id === 'generate-reference-first_frame' || id === 'generate-reference-last_frame' ||
          target.hasAttribute('data-generate-lora-enabled') ||
          target.hasAttribute('data-generate-lora-strength')) {
        noteGenerateEditorEdit(id === 'generate-seed');
      }
    }
    workspace.addEventListener('input', onGenerateFieldEdit);
    workspace.addEventListener('change', onGenerateFieldEdit);

    // Button-driven LoRA/ Sweep mutations happen before bubbling, so promote
    // on capture to avoid ever applying them to the immutable Loaded reference.
    workspace.addEventListener('click', function (event) {
      var button = event.target.closest(
        '[data-generate-lora-step], [data-generate-lora-remove], ' +
        '[data-generate-lora-insert-phrases], [data-generate-lora-insert-options], ' +
        '[data-generate-sweep-remove], #generate-sweep-clear, ' +
        '#generate-lora-selected-tab, #generate-lora-sweep-tab');
      if (!button) return;
      if (button.id === 'generate-lora-selected-tab' && generateState.loraMode === 'selected') return;
      if (button.id === 'generate-lora-sweep-tab' && generateState.loraMode === 'sweep') return;
      if (!noteGenerateEditorEdit(false)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);

    el('generate-editor-working').onclick = function () {
      try { switchGenerateEditorMode('working'); } catch (err) { reportError(err, 'Could not switch to Working'); }
    };
    el('generate-editor-loaded').onclick = function () {
      try { switchGenerateEditorMode('loaded'); } catch (err) { reportError(err, 'Could not switch to Loaded Take'); }
    };
    el('generate-editor-use-working').onclick = function () {
      try { useLoadedAsWorking(); } catch (err) { reportError(err, 'Could not copy Loaded into Working'); }
    };

    el('generate-create-mode-btn').onclick = function () {
      setGenerateViewMode('create');
    };
    el('generate-new-btn').onclick = function () {
      try { startNewGeneration(); } catch (err) { reportError(err, 'Could not reset Working'); }
    };
    el('generate-library-mode-btn').onclick = function () {
      setGenerateViewMode('library');
    };
    el('generate-takes-explore-btn').onclick = function () {
      window.openMediaExplorerActivity({source: 'generate', id: ''});
    };
    el('generate-cancel-queued-btn').onclick = function () {
      cancelQueuedGenerateJobs();
    };
    el('generate-takes-collapse-btn').onclick = function () {
      setTakesCollapsed(!generateState.takesCollapsed);
    };
    el('generate-active-preview').addEventListener('click', function (event) {
      handleGenerationJobAction(event);
    });
    el('generate-takes').addEventListener('click', function (event) {
      if (handleGenerationJobAction(event)) return;
      var detailsButton = event.target.closest('[data-generate-take-details]');
      if (detailsButton) {
        var inspected = generateState.results.find(function (item) {
          return resultKey(item) === detailsButton.dataset.generateTakeDetails;
        });
        if (!inspected) throw new Error('Selected Take no longer exists.');
        openTakeDetails(detailsButton, inspected);
        return;
      }
      var organizeButton = event.target.closest('[data-generate-take-organize-path]');
      if (organizeButton) {
        closeTakeDetails();
        window.openMediaExplorerActivity({source: 'generate',
          id: 'generate:' + organizeButton.dataset.generateTakeOrganizePath});
        return;
      }
      var deleteButton = event.target.closest('[data-generate-delete-storage-id]');
      if (deleteButton) {
        closeTakeDetails();
        deleteGenerationResult(String(deleteButton.dataset.generateDeleteStorageId || '').trim(), deleteButton);
        return;
      }
      var pending = event.target.closest('.generate-take-card.is-pending[data-generation-job-id]');
      if (pending) {
        try {
          selectPendingGeneration(String(pending.dataset.generationJobId || '')).catch(function (err) {
            reportError(err, 'Configuration restore blocked');
          });
        } catch (err) { reportError(err, 'Configuration restore blocked'); }
        return;
      }
      var loadMore = event.target.closest('[data-generate-takes-more]');
      if (loadMore) {
        generateState.takesVisibleCount += TAKE_BATCH_SIZE;
        renderTakes(generateState.results);
        return;
      }
      var card = event.target.closest('[data-generate-take-select]');
      if (!card) return;
      var key = String(card.dataset.generateTakeSelect || '');
      var result = generateState.results.find(function (item) { return resultKey(item) === key; });
      if (!result) throw new Error('Selected Take no longer exists.');
      closeTakeDetails();
      try { selectGenerationResult(result); } catch (err) { reportError(err, 'Configuration restore blocked'); }
    });

    function changeGenerateModel(modelId) {
      if (modelId === generateState.modelId) return;
      if (!noteGenerateEditorEdit(false)) return;
      generateState.modelId = modelId;
      generateState.promptLibrary.activeId = '';
      generateState.director.previousPrompt = null;
      setDirectorStatus('');
      el('generate-model').value = modelId;
      syncGenerateHeaderModel();
      if (generateState.editorMode === 'working') setGenerateModelPreference(modelId);
      renderModelForm();
      renderDirector();
    }
    el('app-header-generate-model').addEventListener('change', function () {
      changeGenerateModel(this.value);
    });
    el('generate-prompt-save').onclick = function () {
      try { saveCurrentPrompt(); } catch (err) { reportError(err, 'Save prompt failed'); }
    };
    el('generate-prompt-library-open').onclick = function () { setPromptLibraryOpen(!generateState.promptLibrary.open); };
    el('generate-prompt-library-back').onclick = function () { setPromptLibraryOpen(false); };
    el('generate-prompt-library').addEventListener('close', function () {
      generateState.promptLibrary.open = false;
      var button = el('generate-prompt-library-open');
      button.classList.remove('active');
      button.setAttribute('aria-pressed', 'false');
    });
    el('generate-prompt-library-search').addEventListener('input', function () {
      generateState.promptLibrary.query = this.value;
      renderPromptLibrary();
    });
    el('generate-prompt-library-list').addEventListener('click', function (event) {
      var previewButton = event.target.closest('[data-generate-prompt-preview]');
      if (previewButton) { selectPromptLibraryItem(previewButton.dataset.generatePromptPreview); return; }
      var renameButton = event.target.closest('[data-generate-prompt-rename]');
      if (renameButton) { renamePromptLibraryItem(renameButton.dataset.generatePromptRename); return; }
      var deleteButton = event.target.closest('[data-generate-prompt-delete]');
      if (deleteButton) deletePromptLibraryItem(deleteButton.dataset.generatePromptDelete);
    });
    el('generate-prompt-library-preview-use').onclick = function () {
      try { usePromptLibraryItem(generateState.promptLibrary.selectedId); }
      catch (err) { reportError(err, 'Use prompt failed'); }
    };
    el('generate-lora-master-enabled').addEventListener('change', function () {
      generateState.lorasEnabledByModel[generateState.modelId] = this.checked;
      el('generate-lora-list').classList.toggle('generate-loras-bypassed', !this.checked);
    });
    el('generate-lora-refresh').onclick = refreshLoraCatalog;
    var fixedLoraPicker = el('generate-lora-picker');
    el('generate-lora-picker-trigger').onclick = function () {
      if (fixedLoraPicker.getAttribute('aria-expanded') === 'true' && generateLoraPickerTarget === 'fixed' && generateLoraReplaceIndex < 0) closeGenerateLoraPicker();
      else openGenerateLoraPicker(-1, 'fixed');
    };
    el('generate-sweep-picker-trigger').onclick = function () {
      if (fixedLoraPicker.getAttribute('aria-expanded') === 'true' && generateLoraPickerTarget === 'sweep') closeGenerateLoraPicker();
      else openGenerateLoraPicker(-1, 'sweep');
    };
    fixedLoraPicker.addEventListener('input', renderGenerateLoraPickerMenu);
    fixedLoraPicker.addEventListener('keydown', handleGenerateLoraPickerKeydown);
    el('generate-lora-picker-menu').addEventListener('click', function (event) {
      var option = event.target.closest('[data-generate-lora-option]');
      if (option) chooseGenerateLora(option.dataset.generateLoraOption);
    });
    document.addEventListener('pointerdown', function (event) {
      if (el('generate-lora-picker-menu').classList.contains('hidden')) return;
      if (event.target.closest('#generate-lora-picker-menu, #generate-lora-picker-trigger, #generate-sweep-picker-trigger, [data-generate-lora-replace]')) return;
      closeGenerateLoraPicker();
    });
    el('generate-lora-selected-tab').onclick = function () { setLoraMode('selected'); };
    el('generate-lora-sweep-tab').onclick = function () { setLoraMode('sweep'); };
el('generate-sweep-folder').addEventListener('change', function () {
      if (this.value === '__add_folder__') return;
      addSweepFolder(currentModel(), this.value);
    });
    el('generate-sweep-clear').onclick = clearSweepSelections;
    el('generate-sweep-list').addEventListener('click', function (event) {
      var button = event.target.closest('[data-generate-sweep-remove]');
      if (!button) return;
      setSweepSelection(currentModel(), String(button.dataset.generateSweepRemove || ''), false);
      renderSweep();
    });
    el('generate-sweep-base').addEventListener('change', syncGenerateRunLabel);
    el('generate-run-btn').onclick = function () {
      try {
        if (generateState.loraMode === 'sweep') runGenerateSweep();
        else runGenerate();
      } catch (err) {
        reportError(err, conciseGenerateError(err, generateState.loraMode === 'sweep' ? 'Sweep blocked' : 'Generation blocked'));
      }
    };
    el('generate-director-write').onclick = function () {
      try { runDirector('write_prompt'); } catch (err) { reportError(err); }
    };
    el('generate-director-refine').onclick = function () {
      try { runDirector('refine_prompt'); } catch (err) { reportError(err); }
    };
    el('generate-director-restore').onclick = function () {
      restoreDirectorPrompt();
    };
    el('generate-director-refresh').onclick = function () {
      var button = this;
      button.disabled = true;
      refreshDirector().then(function () {
        button.disabled = generateState.director.busy;
      });
    };
    el('generate-director-stop').onclick = function () {
      stopDirectorJob();
    };
    el('generate-director-prompt-copy').onclick = function () {
      var button = this;
      var requestDiagnostic = generateState.director.requestDiagnostic;
      openDirectorRequestInspector(requestDiagnostic, 'Generate Director Request');
    };
    window.addEventListener('resize', function () {
      if (directorActivityActive()) positionDirectorActivity();
    });

    el('generate-director-model').addEventListener('change', function () {
      generateState.director.modelId = this.value;
      setDirectorStatus('');
      setDirectorModelPreference('webcap.generate.directorModel', this.value);
      renderDirector();
    });
    window.addEventListener('webcap:director-model-changed', function (event) {
      var selected = String(event && event.detail && event.detail.modelId || '');
      if (!selected || selected === generateState.director.modelId) return;
      generateState.director.modelId = selected;
      var modelSelect = el('generate-director-model');
      if (modelSelect) selectDirectorModelOption(modelSelect, selected);
    });
    el('generate-lora-list').addEventListener('change', function (event) {
      var toggle = event.target.closest('[data-generate-lora-enabled]');
      if (!toggle) return;
      var item = selectedLoras(generateState.modelId)[Number(toggle.dataset.generateLoraEnabled)];
      if (!item) throw new Error('Selected LoRA no longer exists.');
      item.enabled = toggle.checked;
      toggle.closest('.generate-lora-row').classList.toggle('generate-lora-inactive', !toggle.checked);
    });
    el('generate-lora-list').addEventListener('input', function (event) {
      var input = event.target.closest('[data-generate-lora-strength]');
      if (!input) return;
      var index = Number(input.dataset.generateLoraStrength);
      var items = selectedLoras(generateState.modelId);
      if (!items[index]) return;
      items[index].strength = Number(input.value);
      });
    el('generate-lora-list').addEventListener('click', function (event) {
      var replaceButton = event.target.closest('[data-generate-lora-replace]');
      if (replaceButton) {
        var replaceIndex = Number(replaceButton.dataset.generateLoraReplace);
        if (el('generate-lora-picker').getAttribute('aria-expanded') === 'true' && generateLoraReplaceIndex === replaceIndex) closeGenerateLoraPicker();
        else openGenerateLoraPicker(replaceIndex);
        return;
      }
      var stepButton = event.target.closest('[data-generate-lora-step]');
      if (stepButton) {
        var stepIndex = Number(stepButton.dataset.generateLoraFor);
        var item = selectedLoras(generateState.modelId)[stepIndex];
        if (!item) throw new Error('Selected LoRA no longer exists.');
        var nextName = generateLoraNeighbor(item.name, Number(stepButton.dataset.generateLoraStep), stepIndex);
        if (nextName) {
          closeGenerateLoraPicker();
          replaceGenerateLora(stepIndex, nextName);
          var nextButton = el('generate-lora-list').querySelector('[data-generate-lora-for="' + stepIndex + '"][data-generate-lora-step="' + stepButton.dataset.generateLoraStep + '"]');
          if (nextButton && !nextButton.disabled) nextButton.focus();
        }
        return;
      }
      var metadata = event.target.closest('[data-generate-lora-profile]');
      if (metadata) {
        var item = selectedLoras(generateState.modelId)[Number(metadata.dataset.generateLoraProfile)];
        if (item) window.openLoraMetadataEditor(item.name, stageForGenerateModel(generateState.modelId));
        return;
      }
      var optionsButton = event.target.closest('[data-generate-lora-insert-options]');
      if (optionsButton) {
        var chosen = selectedLoras(generateState.modelId)[Number(optionsButton.dataset.generateLoraInsertOptions)];
        var found = chosen && generateState.loraProfileCache[chosen.name];
        var groups = found && found.profile && found.profile.enrichment &&
          found.profile.enrichment.promptOptions || {};
        var fragments;
        try {
          fragments = Object.keys(groups).map(function (key) {
            var values = groups[key];
            if (!Array.isArray(values) || values.length < 2) return '';
            if (values.some(function (value) { return /[{}|]/.test(value); })) {
              throw new Error('Wildcard group ' + key + ' has unsupported syntax characters.');
            }
            return '{' + values.join('|') + '}';
          }).filter(Boolean);
        } catch (err) { reportError(err, 'Cannot insert wildcard options'); return; }
        if (!fragments.length) return;
        var field = el('generate-prompt');
        var before = field.value.slice(0, field.selectionStart);
        var after = field.value.slice(field.selectionEnd);
        var insertText = (before.trim() && !/[\s,]$/.test(before) ? ', ' : '') + fragments.join(', ');
        var cursor = before.length + insertText.length;
        setGeneratePromptText(before + insertText + after);
        field.dispatchEvent(new Event('input', {bubbles: true}));
        field.focus();
        field.setSelectionRange(cursor, cursor);
        return;
      }
      var insert = event.target.closest('[data-generate-lora-insert-phrases]');
      if (insert) {
        var selected = selectedLoras(generateState.modelId)[Number(insert.dataset.generateLoraInsertPhrases)];
        var profile = selected && generateState.loraProfileCache[selected.name];
        var words = profile && profile.profile && profile.profile.enrichment &&
          profile.profile.enrichment.trainedWords || [];
        if (!words.length) return;
        var prompt = el('generate-prompt');
        var start = prompt.selectionStart;
        var end = prompt.selectionEnd;
        var before = prompt.value.slice(0, start);
        var text = (before.trim() && !/[\s,]$/.test(before) ? ', ' : '') + words.join(', ');
        setGeneratePromptText(before + text + prompt.value.slice(end));
        prompt.dispatchEvent(new Event('input', {bubbles: true}));
        prompt.focus();
        prompt.setSelectionRange(start + text.length, start + text.length);
        return;
      }
      var button = event.target.closest('[data-generate-lora-remove]');
      if (!button) return;
      closeGenerateLoraPicker();
      selectedLoras(generateState.modelId).splice(Number(button.dataset.generateLoraRemove), 1);
      renderLoras();
    });
    window.addEventListener('webcap:inference-queue-snapshot', function (event) {
      var queue = event && event.detail && event.detail.queue;
      syncCancelQueuedButton(queue);
      refreshTrackedGenerateJobs(queue).catch(function (err) {
        reportError(err, 'Generation queue sync failed');
      });
    });
    el('generate-active-preview').addEventListener('click', function (event) {
      var promptMode = event.target.closest('[data-generate-prompt-mode]');
      if (promptMode) setPromptViewerMode(promptMode, promptMode.dataset.generatePromptMode);
    });
    el('generate-results').addEventListener('click', function (event) {
      var promptMode = event.target.closest('[data-generate-prompt-mode]');
      if (promptMode) {
        setPromptViewerMode(promptMode, promptMode.dataset.generatePromptMode);
        return;
      }
      var ratingButton = event.target.closest('[data-generate-rating-value]');
      if (ratingButton) {
        var ratingStorageId = String(ratingButton.dataset.generateRatingStorageId || '').trim();
        var ratingValue = Number(ratingButton.dataset.generateRatingValue || 0);
        if (!ratingStorageId) throw new Error('Generation result is missing its storage identity.');
        var ratingRow = ratingButton.closest('.generate-result-rating');
        if (ratingRow) {
          ratingRow.querySelectorAll('[data-generate-rating-value]').forEach(function (star) {
            star.disabled = true;
          });
        }
        postJson('/fs/generate/result/rating', {
          storageId: ratingStorageId,
          rating: ratingValue
        }).then(function (payload) {
          syncGenerateResultRating(ratingStorageId, payload && payload.rating);
          generateState.results.forEach(function (result) {
            if (String(result.storageId || '') === ratingStorageId) result.rating = payload.rating;
          });
        }).catch(function (err) {
          if (ratingRow) {
            ratingRow.querySelectorAll('[data-generate-rating-value]').forEach(function (star) {
              star.disabled = false;
            });
          }
          reportError(err, 'Rating failed');
        });
        return;
      }

      var deleteButton = event.target.closest('[data-generate-delete-storage-id]');
      if (deleteButton) {
        var storageId = String(deleteButton.dataset.generateDeleteStorageId || '').trim();
        deleteGenerationResult(storageId, deleteButton);
        return;
      }

      var explore = event.target.closest('[data-generate-explore-path]');
      if (explore) {
        window.openMediaExplorerActivity({source: 'generate', id: 'generate:' + explore.dataset.generateExplorePath}); return;
      }
      var openButton = event.target.closest('[data-generate-open-result-key]');
      if (!openButton) return;
      var key = String(openButton.dataset.generateOpenResultKey || '');
      var result = generateState.results.find(function (item) { return resultKey(item) === key; });
      if (!result) return;
      try {
        selectGenerationResult(result);
        setGenerateViewMode('create');
      } catch (err) {
        reportError(err, 'Configuration restore blocked');
      }
    });
  }

  window.openGenerateActivity = openGenerateActivity;
  window.closeGenerateActivity = closeGenerateActivity;
  bindUi();
  resetGeneratePromptScratch();
  if (typeof window.getInferenceQueueSnapshot === 'function') {
    refreshTrackedGenerateJobs(window.getInferenceQueueSnapshot()).catch(function (err) {
      reportError(err, 'Generation queue sync failed');
    });
  }
})();
