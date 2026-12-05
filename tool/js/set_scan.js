(function () {
  'use strict';

  var setScanState = {
    open: false,
    running: false,
    stopRequested: false,
    folder: '',
    files: [],
    scopeRequestToken: 0,
    visionModel: '',
    previewFileName: '',
    reviewFile: '',
    reviewMediaItem: null,
    reviewData: null,
    reviewRequestToken: 0,
    submission: null,
    activityStartedAt: 0,
    reportSignature: '',
    currentRawResponse: null,
    rawResponses: [],
    rawResponseIndex: -1,
    hasRun: false,
    sightItems: [],
    inspectionMissingFile: '',
    followLatest: true,
    phase: 'idle',
    coverage: {
      known: false,
      total: 0,
      openCurrent: 0
    }
  };

  function el(id) {
    return document.getElementById(id);
  }

  function getSetIntelligenceScopeFiles() {
    var entireSet = el('set-scan-entire-set');
    if (!entireSet) throw new Error('Set Intelligence scope control is missing.');
    return entireSet.checked ? getCurrentSetMediaFileNames() : getVisibleMediaSelectionForTraining();
  }

  function requestJson(url, options) {
    return fetch(url, options || {}).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error((payload && payload.error) || (response.statusText || 'Set Intelligence request failed.'));
        }
        return payload;
      });
    });
  }

  function setCoverage(total, current) {
    setScanState.coverage = {
      known: true,
      total: Math.max(0, Number(total) || 0),
      openCurrent: Math.max(0, Number(current) || 0)
    };
  }

  function applyCoveragePayload(payload, scopedTotal) {
    setScanState.sightItems = (payload && payload.open && payload.open.items || []).slice();
    var items = payload && payload.open && Array.isArray(payload.open.items) ? payload.open.items : [];
    setCoverage(scopedTotal, items.filter(function (item) { return !!(item && item.structured); }).length);
  }

  function setEvidenceCard(card, badge, count, detail, stateName, badgeText, countText, detailText) {
    ['current', 'partial', 'stale', 'missing', 'running', 'checking'].forEach(function (name) {
      card.classList.toggle('is-' + name, name === stateName);
      badge.classList.toggle('is-' + name, name === stateName);
    });
    badge.textContent = stateName === 'current' ? '✓' : badgeText;
    badge.title = badgeText;
    badge.setAttribute('aria-label', badgeText);
    count.textContent = countText;
    detail.textContent = detailText;
  }

  function itemsCountNeedingAttention(items) {
    return items.filter(function (item) { return !!item.issue || !item.structured; }).length;
  }

  function renderActiveSightModel() {
    var active = el('set-scan-active-model');
    var model = setScanState.running ? setScanState.visionModel : getCaptionVisionModelId();
    active.textContent = setScanState.running ? (model ? 'Sight · ' + model : 'Preparing Sight') : (model ? 'Sight' : 'Vision unavailable');
  }

  var setSightTimingTimer = 0;

  function formatSetSightDuration(seconds) {
    var value = Math.max(0, Math.floor(Number(seconds) || 0));
    if (value < 60) return value + 's';
    var minutes = Math.floor(value / 60);
    if (minutes < 60) return minutes + 'm ' + String(value % 60).padStart(2, '0') + 's';
    return Math.floor(minutes / 60) + 'h ' + String(minutes % 60).padStart(2, '0') + 'm';
  }

  function updateSetSightTiming() {
    var timing = el('set-scan-timing');
    if (!timing) throw new Error('Set Sight timing display is missing.');
    var label = setScanState.running && setScanState.activityStartedAt
      ? 'Oldest outstanding job · ' + formatSetSightDuration(Date.now() / 1000 - setScanState.activityStartedAt) : '';
    timing.textContent = label;
    timing.hidden = !label;
    el('set-scan-focus-timing').textContent = label;
  }

  function clearSightReportTimer() {
    if (setSightTimingTimer) window.clearTimeout(setSightTimingTimer);
    setSightTimingTimer = 0;
  }

  function renderSetIntelligence() {
    var modal = el('set-scan-modal');
    var stopBtn = el('set-scan-stop-btn');
    var progressFill = el('set-scan-progress-fill');
    var inspection = el('set-scan-inspection-disclosure');
    var inspectionContext = el('set-scan-inspection-context');
    var details = el('set-scan-details');
    var responseSelect = el('set-scan-response-select');
    var output = el('set-scan-raw-output');
    var reportCount = el('set-scan-report-count');
    var rescanBtn = el('set-scan-rescan-btn');
    var forceBtn = el('set-scan-force-btn');
    var itemView = el('set-scan-item-view');
    var qualitySummary = el('set-scan-quality-summary');
    var scopeToggle = el('set-scan-entire-set');
    var scopeSummary = el('set-scan-scope-summary');
    var issues = el('set-scan-issues');
    var issueCount = el('set-scan-issue-count');
    var itemSelect = el('set-scan-item-select');
    var itemRetry = el('set-scan-item-retry');
    var badRetry = el('set-scan-bad-retry');
    var openCard = el('set-scan-open-card');
    var openBadge = el('set-scan-open-badge');
    var openCount = el('set-scan-open-count');
    var openDetail = el('set-scan-open-detail');
    if (
      !modal || !stopBtn || !progressFill || !inspection || !inspectionContext || !details || !responseSelect || !output ||
      !reportCount || !rescanBtn || !forceBtn || !itemView || !qualitySummary || !scopeToggle || !scopeSummary || !issues || !issueCount || !itemSelect || !itemRetry || !badRetry || !openCard || !openBadge || !openCount || !openDetail
    ) {
      throw new Error('Set Intelligence UI is incomplete.');
    }

    modal.classList.toggle('hidden', !setScanState.open);
    renderActiveSightModel();
    scopeToggle.disabled = setScanState.running;
    var scopeCount = setScanState.running ? setScanState.files.length : getSetIntelligenceScopeFiles().length;
    scopeSummary.textContent = String(scopeCount) + ' / ' + String(getCurrentSetMediaFileNames().length) + ' media';
    stopBtn.classList.toggle('hidden', !setScanState.running);
    stopBtn.classList.toggle('set-scan-primary', setScanState.running);
    stopBtn.disabled = setScanState.stopRequested || !!(setScanState.submission && setScanState.submission.admitting);

    var coverage = setScanState.coverage;
    var totalCoverage = coverage.known ? coverage.total : 0;
    var openMissing = coverage.known ? Math.max(0, totalCoverage - coverage.openCurrent) : 0;
    var actionLabel = '';
    if (!setScanState.running) {
      if (!setScanState.hasRun || !coverage.known) {
        actionLabel = 'Run Set Intelligence';
      } else if (openMissing) {
        actionLabel = 'Resume ' + String(openMissing) + ' Sight';
      } else {
        actionLabel = 'Sight current';
      }
    }
    var modelAvailable = !!getCaptionVisionModelId();
    forceBtn.disabled = setScanState.running || !scopeCount || !modelAvailable;
    var issueCountTotal = itemsCountNeedingAttention(setScanState.sightItems);
    // Sight actions stay here; vocabulary has its own entry in the annotation panel.
    var shouldRetry = !setScanState.running && !!issueCountTotal;
    var shouldScan = !setScanState.running && setScanState.phase !== 'checking-cache' &&
      !shouldRetry && (!coverage.known || !!openMissing);
    rescanBtn.classList.toggle('hidden', !shouldScan);
    rescanBtn.disabled = !scopeCount || !modelAvailable;
    badRetry.disabled = !modelAvailable;
    rescanBtn.textContent = actionLabel || 'Run Set Intelligence';
    badRetry.classList.toggle('hidden', !shouldRetry);
    badRetry.textContent = 'Retry ' + String(issueCountTotal) + ' needing attention';
    badRetry.classList.toggle('set-scan-primary', shouldRetry);
    rescanBtn.classList.toggle('set-scan-primary', shouldScan);
    stopBtn.parentElement.classList.toggle('hidden', !setScanState.running && !shouldRetry && !shouldScan);
    qualitySummary.innerHTML = '';
    var flaggedTotal = setScanState.sightItems.filter(function (item) { return !!item.issue; }).length;
    var missingTotal = setScanState.sightItems.filter(function (item) { return !item.structured; }).length;
    if (setScanState.coverage.known) {
      [['flagged', flaggedTotal, 'flagged'], ['missing', missingTotal, 'missing']].filter(function (entry) { return entry[1] > 0; }).forEach(function (entry) {
        var label = document.createElement('span');
        label.className = entry[0];
        label.textContent = entry[1] + ' ' + entry[2];
        qualitySummary.appendChild(label);
      });
    }
    var previousSelection = itemSelect.value;
    var items = setScanState.sightItems;
    var flagged = items.filter(function (item) { return !!item.issue || !item.structured; });
    issues.classList.toggle('hidden', !items.length);
    issueCount.textContent = flagged.length ? flagged.length + ' need attention' : '';
    itemSelect.innerHTML = '';
    items.forEach(function (item) {
      var option = document.createElement('option');
      option.value = item.file;
      option.textContent = item.file + (item.issue ? ' · ' + item.issue : (!item.structured ? ' · Missing Sight' : ''));
      itemSelect.appendChild(option);
    });
    if (items.some(function (item) { return item.file === previousSelection; })) itemSelect.value = previousSelection;
    else if (flagged.length) itemSelect.value = flagged[0].file;
    itemSelect.disabled = setScanState.running;
    itemView.disabled = !items.length;
    itemRetry.disabled = setScanState.running || !items.length || !modelAvailable;
    badRetry.disabled = setScanState.running || !flagged.length || !modelAvailable;
    inspectionContext.textContent = setScanState.running ? 'Live' : '';


    // This is saved evidence coverage, not an inferred batch completion percentage.
    var percent = totalCoverage ? Math.round(coverage.openCurrent / totalCoverage * 100) : 0;
    progressFill.parentElement.setAttribute('aria-label', 'Saved Sight coverage');
    progressFill.parentElement.classList.toggle('hidden', !setScanState.running);
    progressFill.style.width = String(percent) + '%';
    progressFill.parentElement.setAttribute('aria-valuenow', String(percent));
    updateSetSightTiming();
    if (inspection.open) {
      el('set-scan-focus-progress').classList.toggle('hidden', !setScanState.running);
      el('set-scan-focus-meter').value = percent;
      el('set-scan-focus-meter').setAttribute('aria-label', 'Saved Sight coverage');
      el('set-scan-focus-status').textContent = el('set-scan-stage').textContent + ' · ' + el('set-scan-status').textContent;
      el('set-scan-focus-stop').disabled = stopBtn.disabled;
    }

    if (!coverage.known) {
      var checking = setScanState.phase === 'checking-cache' || setScanState.running;
      setEvidenceCard(openCard, openBadge, openCount, openDetail, 'checking', checking ? 'Checking' : 'Not checked', '—', 'Looking for saved Sight…');
    } else {
      var openState = totalCoverage > 0 && coverage.openCurrent >= totalCoverage && !flaggedTotal
        ? 'current'
        : (coverage.openCurrent ? 'partial' : 'missing');
      if (setScanState.phase === 'scanning-open') openState = 'running';
      setEvidenceCard(
        openCard,
        openBadge,
        openCount,
        openDetail,
        openState,
        openState === 'current' ? 'Current' : (openState === 'running' ? 'Queued / running' : (!totalCoverage ? 'Empty' : (flaggedTotal && !openMissing ? 'Flagged' : (coverage.openCurrent ? 'Partial' : 'Missing')))),
        String(coverage.openCurrent) + ' / ' + String(totalCoverage),
        coverage.openCurrent >= totalCoverage
          ? 'All media have saved reusable Sight.'
          : String(openMissing) + ' media still need Sight. Saved results will be reused.'
      );
    }

    openDetail.classList.toggle('hidden', !coverage.known || !openMissing || setScanState.running);
    var responses = Array.isArray(setScanState.rawResponses) ? setScanState.rawResponses : [];
    var currentRaw = responses[setScanState.rawResponseIndex] || null;
    setScanState.currentRawResponse = currentRaw;
    details.classList.toggle('hidden', !responses.length && !setScanState.inspectionMissingFile);
    reportCount.textContent = String(responses.length) + ' saved response' + (responses.length === 1 ? '' : 's');
    responseSelect.innerHTML = '';
    responses.forEach(function (response, index) {
      var option = document.createElement('option');
      option.value = String(index);
      option.textContent = String(response.file || 'Vision response');
      option.selected = index === setScanState.rawResponseIndex;
      responseSelect.appendChild(option);
    });
    if (currentRaw) {
      output.textContent = String(currentRaw.text || '');
    } else {
      output.textContent = setScanState.inspectionMissingFile
        ? 'No saved Sight response for ' + setScanState.inspectionMissingFile + '.' : '';
    }
    // While scanning, this card follows completed Sight only. The current
    // in-flight item is already identified in the progress status above.
    var file = setScanState.previewFileName || (setScanState.running ? '' : itemSelect.value) || '';
    el('set-scan-preview-name').textContent = file ||
      (setScanState.running ? 'Waiting for completed Sight' : 'Select a media item');
    el('set-scan-preview-review').disabled = !file;
    // Media preview is on demand; don't load hidden media just to draw the dashboard.
    if (inspection.open) updateSightPreviewMedia(el('set-scan-preview-image'), el('set-scan-preview-video'), setScanState.folder, file);
    var observed = responses.slice().reverse().find(function (row) { return row.media === file; });
    var saved = items.find(function (row) { return row.file === file; });
    el('set-scan-preview-text').textContent = observed
      ? String(observed.description || observed.text || 'No observation returned.')
      : saved && saved.sight && saved.sight.description ? saved.sight.description
        : setScanState.running ? 'The first completed Sight will appear here while the next item is processing.' : 'No saved Sight for the selected model.';
  }

  function updateSightPreviewMedia(image, video, folder, file) {
    var url = file ? '/caption/media?folder=' + encodeURIComponent(folder) +
      '&media=' + encodeURIComponent(file) : '';
    var isVideo = /\.(mp4|webm|ogg|mov|mkv|avi|m4v)$/i.test(file || '');
    var target = isVideo ? video : image;
    var other = isVideo ? image : video;
    target.hidden = !url;
    other.hidden = true;
    if (other.getAttribute('src')) {
      if (other === video) video.pause();
      other.removeAttribute('src');
    }
    if (url && target.getAttribute('src') !== url) target.src = url;
    if (!url) target.removeAttribute('src');
  }

  function setSetIntelligenceStatus(title, message, quietCompletion) {
    var stageEl = el('set-scan-stage');
    var statusEl = el('set-scan-status');
    if (!stageEl || !statusEl) throw new Error('Set Intelligence status controls are missing.');
    stageEl.textContent = String(title || '');
    statusEl.textContent = String(message || '');
    stageEl.parentElement.classList.toggle('hidden', !!quietCompletion);
    renderSetIntelligence();
  }

  function viewSelectedSightResponse() {
    var itemSelect = el('set-scan-item-select');
    var file = String(itemSelect.value || '');
    setScanState.previewFileName = file;
    setScanState.followLatest = false;
    var index = setScanState.rawResponses.findIndex(function (row) { return row.file === file || row.file.indexOf(file + ' · ') === 0; });
    if (index < 0) {
      // Inspecting missing evidence never starts inference.
      setScanState.inspectionMissingFile = file;
      setScanState.rawResponseIndex = -1;
    } else {
      setScanState.inspectionMissingFile = '';
      setScanState.rawResponseIndex = index;
    }
    renderSetIntelligence();
    el('set-scan-inspection-disclosure').open = true;
  }

  function selectRawResponse() {
    var select = el('set-scan-response-select');
    var index = Number(select && select.value);
    if (!Number.isInteger(index) || index < 0 || index >= setScanState.rawResponses.length) return;
    setScanState.rawResponseIndex = index;
    setScanState.followLatest = false;
    setScanState.inspectionMissingFile = '';
    setScanState.currentRawResponse = setScanState.rawResponses[index];
    setScanState.previewFileName = String(setScanState.currentRawResponse.media || '');
    renderSetIntelligence();
  }

  function setIntelligenceVisionContext() {
    var primer = statsGetPrimerOptionsFromDom();
    return {
      groups: (Array.isArray(checklistItems) ? checklistItems : []).map(function (group) {
        return {
          group: String(group || ''),
          alias: getRequirementGroupAlias(group),
          terms: getChecklistKeywordTermsForRequirement(group)
        };
      }).filter(function (row) { return !!row.group; }),
      captionTemplate: String(primer && primer.template || '')
    };
  }

  function setCachedReportResponses(payload) {
    var items = payload.open.items;
    var responses = [];
    items.forEach(function (item) {
      var attempt = item.attempt;
      if (item.structured && item.sight) {
        responses.push({
          media: item.file, file: item.file + ' · ' + (item.issue || 'Sight'),
          text: attempt && attempt.text || JSON.stringify(item.sight, null, 2),
          description: item.sight.description
        });
      } else if (attempt && attempt.text) {
        responses.push({media: item.file, file: item.file + ' · ' + (item.issue || 'Sight attempt'), text: attempt.text});
      }
    });
    setScanState.rawResponses = responses;
    var newest = items.filter(function (item) { return item.structured; }).sort(function (a, b) {
      return Number(b.sightUpdatedAt || 0) - Number(a.sightUpdatedAt || 0);
    })[0];
    if (setScanState.followLatest !== false || !setScanState.previewFileName ||
        !items.some(function (item) { return item.file === setScanState.previewFileName; })) {
      setScanState.previewFileName = newest ? newest.file : '';
    }
    setScanState.rawResponseIndex = responses.findIndex(function (row) { return row.media === setScanState.previewFileName; });
    if (setScanState.rawResponseIndex < 0 && setScanState.followLatest !== false && !setScanState.running && responses.length) {
      setScanState.rawResponseIndex = responses.length - 1;
    }
    setScanState.currentRawResponse = responses[setScanState.rawResponseIndex] || null;
    if (setScanState.followLatest !== false || setScanState.currentRawResponse) setScanState.inspectionMissingFile = '';
  }

  // One publication path for status, Activity and interactive Sight.
  function requestCachedIntelligenceReport(folder, files, model) {
    var loadSequence = folderLoadSequence;
    if (String(state.folder || '') !== folder) return Promise.resolve(null);
    return requestJson('/fs/vision_schema', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operation: 'intelligence_report',
        folder: folder,
        visionModel: model,
        files: files
      })
    }).then(function (payload) {
      if (String(state.folder || '') !== folder || folderLoadSequence !== loadSequence) return null;
      applyActiveSightRows(folder, payload.open.items, payload.metadataRevision);
      return payload;
    });
  }

  function currentSightView(folder, token) {
    return setScanState.open && setScanState.scopeRequestToken === token &&
      String(state.folder || '') === folder;
  }

  function restoreCachedIntelligence(folder, files, requestToken) {
    return loadCaptionVisionCapabilities().then(function () {
      if (!currentSightView(folder, requestToken)) return null;
      var model = String(getCaptionVisionModelId() || '').trim();
      if (!model) return false;
      setScanState.visionModel = model;
      return refreshSightView(folder, files, model, requestToken);
    });
  }

  function refreshSightView(folder, files, model, token) {
    if (!currentSightView(folder, token)) return Promise.resolve(null);
    clearSightReportTimer();
    return requestCachedIntelligenceReport(folder, files, model).then(function (payload) {
      if (!payload || !currentSightView(folder, token)) return null;
      applySightReport(payload, folder, files);
      if (setScanState.running) {
        setSightTimingTimer = window.setTimeout(function () {
          refreshSightView(folder, files, model, token).catch(function (err) {
            if (!currentSightView(folder, token)) return;
            setScanState.running = false;
            setScanState.stopRequested = false;
            setScanState.phase = 'idle';
            setSetIntelligenceStatus('Sight status unavailable', String(err.message || err));
            reportConsoleError('Set Intelligence status', err);
          });
        }, 3000);
      }
      return true;
    });
  }

  function applySightReport(payload, folder, files) {
    var jobs = payload.sightJobs;
    var wasRunning = setScanState.running;
    setScanState.running = jobs.length > 0;
    if (!setScanState.running) setScanState.stopRequested = false;
    setScanState.activityStartedAt = jobs.length ? Math.min.apply(null, jobs.map(function (job) {
      return job.createdAt;
    })) : 0;
    var signature = JSON.stringify([payload.open.items, jobs.map(function (job) {
      return [job.jobId, job.status];
    }), setScanState.stopRequested]);
    if (signature === setScanState.reportSignature && wasRunning === setScanState.running &&
        setScanState.phase !== 'preparing') {
      updateSetSightTiming();
      return;
    }
    setScanState.reportSignature = signature;
    setScanState.hasRun = payload.open.structured > 0;
    applyCoveragePayload(payload, files.length);
    setCachedReportResponses(payload);
    if (setScanState.running) {
      setScanState.phase = 'scanning-open';
      var active = jobs.find(function (job) { return job.status !== 'queued'; });
      var waiting = jobs.filter(function (job) { return job.status === 'queued'; }).length;
      setSetIntelligenceStatus(setScanState.stopRequested ? 'Stopping Sight' : 'Sight queued',
        (active ? active.source + ' · ' + active.status + ' · ' : '') + waiting + ' waiting in LLM queue');
    } else {
      setScanState.phase = setScanState.coverage.openCurrent >= files.length ? 'complete' : 'idle';
      var flagged = itemsCountNeedingAttention(setScanState.sightItems);
      var complete = files.length > 0 && setScanState.phase === 'complete' && !flagged;
      setSetIntelligenceStatus(complete ? 'Saved Sight current' : 'Sight needs attention',
        complete ? 'All selected media have saved Sight.' : flagged + ' media need Sight or attention. See the report or retry.',
        complete);
    }
  }

  function applyActiveSightRows(folder, rows, revision) {
    if (String(state.folder || '') !== folder) return;
    var changed = false;
    var byFile = new Map((state.items || []).map(function (item) { return [item.fileName, item]; }));
    rows.forEach(function (row) {
      var block = row.activeSight || null;
      var item = byFile.get(row.file);
      if (!item) return;
      [item, state.currentItem !== item && state.currentItem && state.currentItem.fileName === row.file ? state.currentItem : null]
        .filter(Boolean).forEach(function (target) {
          if (!isCurrentSightMetadataSnapshot(target, revision)) return;
          target.sightEvidenceRevision = revision;
          var current = target.metadata && target.metadata.vision_sight || null;
          if (JSON.stringify(current) === JSON.stringify(block)) return;
          if (!target.metadata) target.metadata = {};
          if (block) target.metadata.vision_sight = block;
          else delete target.metadata.vision_sight;
          changed = true;
        });
    });
    if (changed) qaInputsUpdated();
  }

  // Activity already observes terminal LLM jobs even with Set Prep closed.
  // Rehydrate saved evidence only for the folder currently being viewed.
  function refreshQueuedSightEvidence(jobs) {
    var folder = String(state.folder || '');
    var matching = jobs.filter(function (job) { return job.folder === folder; });
    if (!matching.length) return;
    var files = matching.map(function (job) { return job.source; });
    return requestCachedIntelligenceReport(folder, files, matching[0].modelId)
      .catch(function (err) { reportConsoleError('Set Sight metadata', err); });
  }

  async function queueCaptionPreparation(items, options) {
    var opts = options || {};
    var folder = String(state.folder || '');
    var inputs = items.map(function (item) {
      return captureCaptionPreparationInput(item, opts.savedOnly !== false);
    }).filter(Boolean);
    var model = String(getCaptionVisionModelId() || '').trim();
    var groups = setIntelligenceVisionContext().groups;
    if (!inputs.length) return {jobs:[], folder:folder, inputs:inputs};
    await loadCaptionVisionCapabilities();
    if (opts.isCancelled && opts.isCancelled()) return {jobs:[], folder:folder, inputs:[]};
    model = model || String(getCaptionVisionModelId() || '').trim();
    if (!model) throw new Error('Select a Vision model before preparing captions.');
    inputs.forEach(function (input) { input.visionModel = model; });
    var payload = await requestJson('/caption/prepare', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operation:'queue',folder:folder,items:inputs,
        visionModel:model,groups:groups,owner:opts.owner || ''})
    });
    return Object.assign(payload, {folder:folder, inputs:inputs});
  }

  function runPrepareCaptions() {
    var folder=String(state.folder || '');
    var files=new Set(getSetIntelligenceScopeFiles());
    var items=(state.items || []).filter(function(item){return files.has(item.fileName);});
    if(!folder || !items.length) { setStatus('Select media to prepare captions.'); return; }
    var button=el('set-dashboard-prepare-captions');
    button.disabled=true;
    return queueCaptionPreparation(items).then(function(payload){
      reportConsoleInfo('Prepare Captions',folder+': '+payload.jobs.length+' queued or already running; existing drafts preserved.');
      window.refreshActivityMonitor();
      setStatus(payload.jobs.length ? 'Caption preparation queued.' : 'Captions already prepared or drafts preserved.');
    }).catch(function(err){reportConsoleError('Prepare Captions',err);setStatus(String(err.message || err));})
      .finally(function(){button.disabled=false;});
  }

  function runSetIntelligence(forceMode, explicitFiles) {
    var selectedMode = typeof forceMode === 'string' ? forceMode : '';
    if (selectedMode && selectedMode !== 'open') throw new Error('Invalid Sight refresh selection.');
    if (setScanState.running) return;
    var folder = String(state.folder || '');
    var scope = getSetIntelligenceScopeFiles();
    var files = explicitFiles ? scope.filter(function (file) { return explicitFiles.indexOf(file) !== -1; }) : scope;
    var model = String(getCaptionVisionModelId() || '').trim();
    if (!folder || !isSetFolderContext(folder, state.items)) {
      window.setStatus('Open a Set before using Set Intelligence.');
      return;
    }
    if (!files.length || !model) {
      window.setStatus(!files.length ? 'Select media for Sight.' : 'Select an available Vision model before running Set Intelligence.');
      return;
    }
    var groups = setIntelligenceVisionContext().groups;
    var token = ++setScanState.scopeRequestToken;
    clearSightReportTimer();
    setScanState.folder = folder;
    setScanState.files = scope.slice();
    setScanState.visionModel = model;
    setScanState.running = true;
    setScanState.stopRequested = false;
    setScanState.followLatest = true;
    setScanState.activityStartedAt = 0;
    setScanState.reportSignature = '';
    setScanState.phase = 'preparing';
    var submission = {cancelled: false};
    setScanState.submission = submission;
    setSetIntelligenceStatus('Preparing Sight', 'Checking supporting Set metadata…');

    // Preserve supporting Set analysis before admission. Its failure does not
    // invalidate independently useful Sight, and navigation does not cancel admission.
    return refreshMediaResolutionCache({
      includeFaceFocus: true,
      includeSelectionPose: true,
      folderLoadSequence: folderLoadSequence,
      successStatus: 'Supporting Set analysis is current.'
    }).then(function (result) {
      if (!result || (result.ok === false && !result.stale)) {
        throw new Error((result && result.error) || 'Supporting Set analysis failed.');
      }
    }).catch(function (err) { reportConsoleError('Set Intelligence supporting analysis', err); }).then(function () {
      if (submission.cancelled) return null;
      // Once admission starts the existing queue owns the jobs.
      submission.admitting = true;
      if (currentSightView(folder, token)) {
        setSetIntelligenceStatus('Submitting Sight', 'Queueing ' + files.length + ' media…');
      }
      return requestJson('/fs/vision_schema', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({operation: 'queue_sight', folder: folder, visionModel: model,
          files: files, existingGroups: groups, force: !!selectedMode || !!explicitFiles})
      });
    }).then(function (payload) {
      if (!payload) return null;
      if (setScanState.submission === submission) setScanState.submission = null;
      reportConsoleInfo('Set Intelligence', folder + ': ' + payload.submitted + ' Sight jobs submitted.');
      window.refreshActivityMonitor();
      return refreshSightView(folder, scope, model, token);
    }).catch(function (err) {
      reportConsoleError('Set Intelligence submission', err);
      if (setScanState.submission === submission) setScanState.submission = null;
      if (!currentSightView(folder, token)) return;
      setScanState.running = false;
      setScanState.phase = 'idle';
      setSetIntelligenceStatus('Sight submission failed', String(err.message || err));
    });
  }

  function stopSetIntelligence() {
    if (!setScanState.running || setScanState.stopRequested) return;
    if (setScanState.submission) {
      if (setScanState.submission.admitting) return;
      setScanState.submission.cancelled = true;
      setScanState.submission = null;
      setScanState.running = false;
      setScanState.phase = 'idle';
      setSetIntelligenceStatus('Sight submission stopped', 'Completed evidence remains cached.');
      return;
    }
    var folder = setScanState.folder, model = setScanState.visionModel;
    var files = setScanState.files.slice(), token = ++setScanState.scopeRequestToken;
    clearSightReportTimer();
    setScanState.stopRequested = true;
    setSetIntelligenceStatus('Stopping Sight', 'Completed evidence remains cached.');
    return requestJson('/fs/vision_schema', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({operation: 'stop_sight', folder: folder, visionModel: model, files: files})
    }).then(function () {
      window.refreshActivityMonitor();
      return refreshSightView(folder, files, model, token);
    }).catch(function (err) {
      reportConsoleError('Set Intelligence stop', err);
      if (currentSightView(folder, token)) {
        setScanState.stopRequested = false;
        setSetIntelligenceStatus('Sight stop failed', String(err.message || err));
        return refreshSightView(folder, files, model, token).catch(function (refreshError) {
          reportConsoleError('Set Intelligence status', refreshError);
        });
      }
    });
  }

  function openSetIntelligence() {
    var folder = String(state.folder || '');
    var files = getSetIntelligenceScopeFiles();
    if (!folder || !isSetFolderContext(folder, state.items)) {
      window.setStatus('Open a Set before using Set Intelligence.');
      return;
    }
    clearSightReportTimer();
    setScanState.open = true;
    var requestToken = ++setScanState.scopeRequestToken;
    setScanState.folder = folder;
    setScanState.files = files.slice();
    setScanState.hasRun = false;
    setScanState.running = false;
    setScanState.stopRequested = false;
    setScanState.followLatest = true;
    setScanState.submission = null;
    setScanState.activityStartedAt = 0;
    setScanState.reportSignature = '';
    setScanState.phase = 'checking-cache';
    setScanState.coverage.known = false;
    setScanState.rawResponses = [];
    setScanState.rawResponseIndex = -1;
    setScanState.currentRawResponse = null;
    setScanState.sightItems = [];
    setScanState.inspectionMissingFile = '';
    setScanState.previewFileName = '';
    if (!files.length) {
      setCoverage(0, 0);
      setScanState.phase = 'idle';
      setSetIntelligenceStatus('Empty selection', 'No media match the current filters. Adjust filters or scan the entire Set.');
      return;
    }
    setSetIntelligenceStatus('Checking selection', 'Checking saved Sight for ' + files.length + ' selected media…', true);
    restoreCachedIntelligence(folder, files, requestToken).then(function (restored) {
      if (!currentSightView(folder, requestToken) || restored !== false) return;
      setScanState.phase = 'idle';
      setSetIntelligenceStatus('Vision model unavailable', 'Select an available Vision model before scanning.');
    }).catch(function (err) {
      reportConsoleError('Set Intelligence cached report', err);
      if (!currentSightView(folder, requestToken)) return;
      setScanState.running = false;
      setScanState.phase = 'idle';
      setSetIntelligenceStatus('Saved Sight could not be checked', String(err.message || err));
    });
  }

  function closeSetIntelligence() {
    clearSightReportTimer();
    setScanState.scopeRequestToken += 1;
    setScanState.open = false;
    setScanState.submission = null;
    setScanState.running = false;
    setScanState.stopRequested = false;
    el('set-scan-inspection-disclosure').open = false;
    el('set-scan-preview-video').pause();
    renderSetIntelligence();
  }

  function continueToVocabulary() {
    window.closeSetDashboard();
    openVisionSchemaAssist();
  }

  function vlWorkspaceVisibleMedia() {
    return getFilteredMediaItems(false).filter(function (item) {
      return item && isCaptionVisionSupportedMedia(item.fileName);
    });
  }

  function vlWorkspacePosition() {
    var items = vlWorkspaceVisibleMedia();
    var current = setScanState.reviewMediaItem;
    return {items: items, index: items.findIndex(function (item) {
      return !!current && item.key === current.key;
    })};
  }

  function syncVlWorkspaceNavigation() {
    var position = vlWorkspacePosition();
    var index = position.index;
    el('vl-workspace-prev').disabled = index <= 0;
    el('vl-workspace-next').disabled = index < 0 || index >= position.items.length - 1;
    el('vl-workspace-position').textContent = index >= 0
      ? String(index + 1) + ' / ' + String(position.items.length)
      : 'Outside visible selection';
  }

  function navigateVlWorkspace(direction) {
    if (direction !== -1 && direction !== 1) throw new Error('Unknown VL Workspace navigation direction.');
    var position = vlWorkspacePosition();
    var index = position.index + direction;
    if (position.index < 0 || index < 0 || index >= position.items.length) return false;
    var tab = el('saved-intelligence-modal').dataset.vlTab || 'sight';
    openSavedIntelligenceForMedia(position.items[index], tab);
    return true;
  }

  function closeSavedIntelligence() {
    setScanState.reviewRequestToken += 1;
    el('saved-intelligence-modal').classList.add('hidden');
    closeAskVisionQuestion();
    closeVisionImageCaption();
  }

  function selectVlWorkspaceTab(tab) {
    if (['sight', 'ask', 'describe'].indexOf(tab) < 0) throw new Error('Unknown VL Workspace tab: ' + tab);
    var modal = el('saved-intelligence-modal');
    modal.dataset.vlTab = tab;
    ['sight', 'ask', 'describe'].forEach(function (name) {
      el('vl-workspace-tab-' + name).setAttribute('aria-pressed', name === tab ? 'true' : 'false');
    });
    el('vl-workspace-sight').classList.toggle('hidden', tab !== 'sight');
    el('saved-intelligence-status').classList.toggle('hidden', tab !== 'sight');
    el('vl-workspace-describe-run').classList.toggle('hidden', tab !== 'describe');
    if (tab === 'ask') {
      openAskVisionQuestion(setScanState.reviewMediaItem);
    }
    if (tab === 'describe') {
      var media = setScanState.reviewMediaItem;
      if (visionImageCaptionState.mediaKey !== String(media.key || '')) {
        closeVisionImageCaption();
        visionImageCaptionState.mediaKey = String(media.key || '');
        visionImageCaptionState.text = '';
        visionImageCaptionState.model = getCaptionVisionModelId();
      }
      visionImageCaptionState.open = true;
    }
    syncAskVisionUi();
    syncVisionImageCaptionModal();
    el('vl-workspace-describe-run').disabled = !!visionImageCaptionState.pending;
  }

  function renderSightReview() {
    var data = setScanState.reviewData;
    if (!data) return;
    var model = el('sight-review-model').value;
    var sight = (data.models || {})[model] || null;
    var attempt = (data.attempts || {})[model] || null;
    var active = !!model && model === data.activeModel;
    el('saved-intelligence-status').textContent = data.activeModel
      ? 'Active evidence: ' + data.activeModel : 'No active Sight selected.';
    el('sight-review-description').textContent = sight && sight.description
      ? sight.description : 'No structured Sight saved for this model.';
    var issue = attempt && attempt.issue || '';
    var finish = attempt && attempt.finishReason || '';
    var stale = !!sight && (Number(sight.mtime) !== Number(data.mediaMtime) ||
      Number(sight.size) !== Number(data.mediaSize));
    var unstructured = !!sight && !sight.inventory;
    el('sight-review-issue').textContent = (active ? 'Currently used by Caption Assist and QA. ' : '') +
      (stale ? 'Image has changed since this Sight was saved. ' : '') +
      (unstructured ? 'Legacy prose Sight; some workflows require structured inventory. ' : '') +
      (issue ? 'Latest attempt: ' + issue : finish && /length|max_tokens/i.test(finish)
        ? 'Latest attempt reached an output limit.' : 'Review the saved observation before using.');
    el('saved-intelligence-output').textContent = JSON.stringify({
      sight: sight ? {description:sight.description, inventory:sight.inventory} : null,
      latestAttempt: attempt ? {
        finishReason: attempt.finishReason || '', issue: attempt.issue || '', text: attempt.text || ''
      } : null
    }, null, 2);
    var button = el('sight-review-activate');
    button.disabled = !sight || active || setScanState.running;
    button.textContent = active ? 'Active Sight' : 'Use this Sight for Caption Assist and QA';
  }

  function openSavedIntelligenceForMedia(mediaItem, initialTab) {
    if (!mediaItem || !mediaItem.fileName) throw new Error('Select a media item to review Sight.');
    if (!isCaptionVisionSupportedMedia(mediaItem.fileName)) throw new Error('VL Workspace needs an image or video.');
    var folder = String(state.folder || '');
    var file = String(mediaItem.fileName);
    var modal = el('saved-intelligence-modal');
    if (setScanState.reviewMediaItem && setScanState.reviewMediaItem.key !== mediaItem.key)
      syncVisionImageCaptionSelection(mediaItem.key);
    setScanState.reviewFile = file;
    setScanState.reviewMediaItem = mediaItem;
    setScanState.reviewData = null;
    syncVlWorkspaceNavigation();
    var token = ++setScanState.reviewRequestToken;
    el('saved-intelligence-file').textContent = file;
    el('saved-intelligence-file').title = file;
    el('saved-intelligence-status').textContent = 'Loading saved VL observations…';
    el('sight-review-description').textContent = '';
    el('sight-review-issue').textContent = '';
    el('sight-review-activate').disabled = true;
    updateSightPreviewMedia(el('sight-review-image'), el('sight-review-video'), folder, file);
    modal.classList.remove('hidden');
    selectVlWorkspaceTab(initialTab || 'sight');
    el('saved-intelligence-close-btn').focus();
    requestJson('/fs/vision_schema', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operation:'sight_review', folder:folder, media:file})
    }).then(function (data) {
      if (token !== setScanState.reviewRequestToken || String(state.folder || '') !== folder) return;
      setScanState.reviewData = data;
      var models = Object.keys(data.models || {});
      Object.keys(data.attempts || {}).forEach(function (model) {
        if (models.indexOf(model) < 0) models.push(model);
      });
      var select = el('sight-review-model');
      select.replaceChildren();
      models.forEach(function (model) {
        var option = document.createElement('option');
        option.value = model;
        option.textContent = model + (model === data.activeModel ? ' · active' : '');
        select.appendChild(option);
      });
      if (models.length) select.value = data.activeModel && models.indexOf(data.activeModel) >= 0
        ? data.activeModel : models[0];
      if (!models.length) {
        el('saved-intelligence-status').textContent = 'No saved VL observations for this image.';
        el('sight-review-description').textContent = 'Run Sight from Prepare Set to collect evidence.';
        return;
      }
      renderSightReview();
    }).catch(function (error) {
      if (token !== setScanState.reviewRequestToken) return;
      el('saved-intelligence-status').textContent = 'Could not load saved Sight: ' + error.message;
      reportConsoleError('Sight Review', error);
    });
  }

  function openSightReviewForFile(file) {
    var item = (state.items || []).find(function (row) { return row && row.fileName === file; });
    if (!item) throw new Error('Sight review could not find the media item: ' + file);
    openSavedIntelligenceForMedia(item);
  }

  function activateSightReviewModel() {
    var data = setScanState.reviewData;
    var model = el('sight-review-model').value;
    var folder = String(state.folder || '');
    if (!data || !model || !data.models[model]) throw new Error('Choose saved Sight to activate.');
    var token = setScanState.reviewRequestToken;
    var button = el('sight-review-activate');
    button.disabled = true;
    requestJson('/fs/vision_schema', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({operation:'activate_sight',folder:folder,media:data.file,visionModel:model})
    }).then(function () {
      return requestCachedIntelligenceReport(folder, [data.file], model);
    }).then(function (payload) {
      if (!payload || token !== setScanState.reviewRequestToken || String(state.folder || '') !== folder) return;
      var row = payload.open.items.find(function (item) { return item.file === data.file; });
      data.activeModel = row && row.activeSight ? row.activeSight.model : model;
      el('sight-review-model').querySelectorAll('option').forEach(function(option){
        option.textContent = option.value + (option.value === data.activeModel ? ' · active' : '');
      });
      renderSightReview();
      window.setStatus('Active Sight: ' + data.activeModel + ' for ' + data.file + '.');
    }).catch(function (error) {
      if (token !== setScanState.reviewRequestToken) return;
      button.disabled = false;
      el('sight-review-issue').textContent = 'Could not activate Sight: ' + error.message;
      reportConsoleError('Sight Review activate', error);
    });
  }

  function bindSetIntelligence() {
    var openBtn = el('set-intelligence-open-btn');
    var closeBtn = el('set-scan-close-btn');
    var stopBtn = el('set-scan-stop-btn');
    var rescanBtn = el('set-scan-rescan-btn');
    var forceBtn = el('set-scan-force-btn');
    var itemView = el('set-scan-item-view');
    var entireSetToggle = el('set-scan-entire-set');
    var responseSelect = el('set-scan-response-select');
    var primaryBtn = el('set-intelligence-primary-btn');
    var modal = el('set-scan-modal');
    var savedModal = el('saved-intelligence-modal');
    var savedCloseBtn = el('saved-intelligence-close-btn');
    if (!savedModal || !savedCloseBtn) throw new Error('Saved Intelligence controls are missing.');
    if (!openBtn || !closeBtn || !stopBtn || !rescanBtn || !forceBtn || !itemView || !entireSetToggle || !responseSelect || !primaryBtn || !modal) {
      throw new Error('Set Intelligence controls are missing.');
    }

    openBtn.onclick = function () { window.openSetDashboard('analyze'); };
    closeBtn.onclick = function () { window.closeSetDashboard(); };
    stopBtn.onclick = stopSetIntelligence;
    rescanBtn.onclick = function () { runSetIntelligence(); };
    el('set-dashboard-prepare-captions').onclick = runPrepareCaptions;
    forceBtn.onclick = function () { runSetIntelligence('open'); };
    itemView.onclick = function () { openSightReviewForFile(el('set-scan-item-select').value); };
    ['sight', 'ask', 'describe'].forEach(function (name) {
      el('vl-workspace-tab-' + name).onclick = function () { selectVlWorkspaceTab(name); };
    });
    el('vl-workspace-describe-run').onclick = function () {
      var button = el('vl-workspace-describe-run');
      if (button.disabled) return Promise.resolve(false);
      button.disabled = true;
      return runVisionImageCaption(setScanState.reviewMediaItem);
    };
    el('set-scan-preview-review').onclick = function () { openSightReviewForFile(setScanState.previewFileName); };
    var inspection = el('set-scan-inspection-disclosure');
    var focusOverlay = el('set-scan-focus-overlay');
    var focusClose = el('set-scan-focus-close');
    var focusWasOpen = false;
    focusClose.onclick = function () { inspection.open = false; };
    el('set-scan-focus-stop').onclick = stopSetIntelligence;
    focusOverlay.addEventListener('click', function (event) { if (event.target === focusOverlay) inspection.open = false; });
    inspection.addEventListener('toggle', function () {
      if (!this.open) {
        el('set-scan-preview-video').pause();
        if (focusWasOpen && setScanState.open) inspection.querySelector('summary').focus();
        focusWasOpen = false;
        return;
      }
      focusWasOpen = true;
      if (setScanState.open) renderSetIntelligence();
      focusClose.focus();
    });
    el('sight-review-model').onchange = renderSightReview;
    el('sight-review-activate').onclick = activateSightReviewModel;
    el('set-scan-item-retry').onclick = function () {
      var file = el('set-scan-item-select').value;
      if (file) runSetIntelligence('open', [file]);
    };
    el('set-scan-bad-retry').onclick = function () {
      var files = setScanState.sightItems.filter(function (item) { return !!item.issue || !item.structured; }).map(function (item) { return item.file; });
      if (files.length) runSetIntelligence('open', files);
    };
    window.addEventListener('webcap:vision-capabilities-refreshed', function () {
      if (setScanState.open) renderSetIntelligence();
    });
    window.addEventListener('webcap:vision-model-changed', function () {
      if (setScanState.open) openSetIntelligence();
    });
    entireSetToggle.onchange = openSetIntelligence;
    responseSelect.onchange = selectRawResponse;
    primaryBtn.onclick = continueToVocabulary;

    el('vl-workspace-prev').onclick = function () { navigateVlWorkspace(-1); };
    el('vl-workspace-next').onclick = function () { navigateVlWorkspace(1); };
    savedCloseBtn.onclick = closeSavedIntelligence;
    savedModal.addEventListener('click', function (event) {
      if (event.target === savedModal) closeSavedIntelligence();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !savedModal.classList.contains('hidden')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeSavedIntelligence();
        return;
      }
      if (!inspection.open || !setScanState.open || !savedModal.classList.contains('hidden')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        inspection.open = false;
      } else if (event.key === 'Tab') {
        var focusable = Array.from(focusOverlay.querySelectorAll('button:not(:disabled),select:not(:disabled),input:not(:disabled),video[controls],[tabindex="0"]')).filter(function (node) { return node.getClientRects().length > 0; });
        if (!focusable.length) return;
        var first = focusable[0], last = focusable[focusable.length - 1];
        if (!focusOverlay.contains(document.activeElement) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    }, true);

  }

  function isSetIntelligenceRunning() {
    return !!setScanState.running;
  }

  // Explicit item-level refresh, independent of the full-Set workflow.
  // Each valid observation is saved immediately; failed reads keep older evidence.
  var itemSightRefresh = null;

  function cancelOwnedSight(task) {
    if (!task.jobId || task.joined) return Promise.resolve(false);
    var jobId = task.jobId;
    task.jobId = '';
    return cancelCaptionAssistJob(jobId).catch(function (err) {
      reportConsoleError('Sight cancellation', err);
      throw err;
    });
  }

  function refreshSetIntelligenceItem(mediaItem, options) {
    var opts = options || {};
    if (opts.isCancelled && opts.isCancelled()) return Promise.resolve(false);
    if (!mediaItem || !mediaItem.fileName) return Promise.reject(new Error('Select a media item to refresh Sight.'));
    if (itemSightRefresh) return Promise.reject(new Error('An item Sight refresh is already running.'));
    if (opts.open === false) return Promise.resolve(true);
    var folder = String(state.folder || '');
    var loadSequence = folderLoadSequence;
    var file = String(mediaItem.fileName);
    var model = String(getCaptionVisionModelId() || '').trim();
    if (!folder || !model) return Promise.reject(new Error('Select a Set and Vision model first.'));
    var task = {cancelled: false, jobId: '', joined: false};
    itemSightRefresh = task;
    function cancelled() {
      return task.cancelled || String(state.folder || '') !== folder || folderLoadSequence !== loadSequence ||
        !!(opts.isCancelled && opts.isCancelled());
    }
    return requestJson('/fs/vision_schema', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({operation: 'scan_sight', folder: folder, media: file,
        visionModel: model, existingGroups: setIntelligenceVisionContext().groups,
        force: opts.open !== 'missing'})
    }).then(function (payload) {
      var job = payload.job;
      if (job) {
        task.jobId = job.jobId;
        task.joined = !!job.joined;
        if (cancelled()) return cancelOwnedSight(task).then(function () { return null; });
        return waitForCaptionAssistJob(job, {consume: false, isCancelled: cancelled});
      }
      // Missing-only requests may already have saved evidence.
      return null;
    }).then(function (job) {
      if (cancelled()) return cancelOwnedSight(task).then(function () { return false; });
      if (job && (!job.result || !job.result.sight)) {
        throw new Error(job.result && job.result.structureWarning || 'Sight returned no structured observation.');
      }
      if (job && job.result.structureWarning) reportConsoleWarning('Sight refresh ' + file, job.result.structureWarning);
      return requestCachedIntelligenceReport(folder, [file], model).then(function (report) {
        if (!report || cancelled()) return false;
        var row = report.open.items.find(function (entry) { return entry.file === file; });
        if (!row || !row.structured) throw new Error('Saved Sight is unavailable for ' + file + '.');
        if (job && !opts.silent) window.setStatus('Sight refreshed for ' + file + '.');
        return true;
      });
    }).catch(function (err) {
      if (cancelled()) return false;
      reportConsoleError('Sight refresh ' + file, err);
      if (!opts.allowOpenFailure) throw err;
      if (!opts.silent) window.setStatus('Sight unavailable for ' + file + '; continuing without it (see Console).');
      return true;
    }).finally(function () {
      itemSightRefresh = null;
    });
  }

  function cancelItemSightRefresh() {
    if (!itemSightRefresh) return Promise.resolve(false);
    itemSightRefresh.cancelled = true;
    // Joining a bulk job only owns the wait, not the underlying job.
    return cancelOwnedSight(itemSightRefresh);
  }

  window.queueCaptionPreparation = queueCaptionPreparation;
  window.refreshPreparedCaptionSight = function(folder,file) {
    var model=String(getCaptionVisionModelId() || '').trim();
    return requestCachedIntelligenceReport(folder,[file],model);
  };
  window.refreshQueuedSightEvidence = refreshQueuedSightEvidence;
  window.cancelItemSightRefresh = cancelItemSightRefresh;
  window.refreshSetIntelligenceItem = refreshSetIntelligenceItem;
  window.openSavedIntelligenceForMedia = openSavedIntelligenceForMedia;
  window.openVlWorkspace = openSavedIntelligenceForMedia;
  window.closeVlWorkspace = closeSavedIntelligence;
  window.openSetIntelligence = openSetIntelligence;
  window.closeSetIntelligence = closeSetIntelligence;
  window.refreshSetIntelligenceScope = function () {
    if (!setScanState.open) return;
    if (setScanState.phase === 'preparing') return;
    var files = getSetIntelligenceScopeFiles();
    if (files.length !== setScanState.files.length || files.some(function (file, i) { return file !== setScanState.files[i]; })) openSetIntelligence();
  };
  window.isSetIntelligenceOpen = function () { return setScanState.open; };
  window.stopSetIntelligence = stopSetIntelligence;
  window.isSetIntelligenceRunning = isSetIntelligenceRunning;

  bindSetIntelligence();
})();
