(function () {
  var supportedTestModelIds = [];
  var supportedTestModels = {};
  var testModelsLoaded = false;
  var pollTimer = null;
  var pendingElapsedTimer = null;
  var lastActivityRefreshAt = 0;
  var lastSessionsRefreshAt = 0;
  var sessionsMutationVersion = 0;
  var sessionsRefreshVersion = 0;
  var pollVersion = 0;
  var sessionSelectionVersion = 0;
  var pendingSessionSelection = '';
  var lastSessionDetailsMarkup = null;
  var prepared = null;
  var launchFolder = '';
  var preparedContext = '';
  var openGeneration = 0;
  var preparedFingerprint = '';
  var currentSession = '';
  var currentSessionFolder = '';
  var currentSessionModel = '';
  var currentStatus = {};
  var lastPublishedPreviewKey = '';
  var resultsView = 'grid';
  var previewSort = 'original';
  var previewColumns = 2;
  var compareIndex = 0;
  var compareSelection = null;
  var reviewSession = '';
  var reviewKey = '';
  var reviewRatingPending = false;
  var reviewSaveSerial = 0;
  var candidateSummarySerial = 0;
  var reviewCatalogPending = false;
  var reviewCatalogRequest = 0;
  var reviewHistory = [];
  var reviewRevisiting = false;
  var reviewBrowseCompleted = false;
  var reviewDimensionId = 'overall';
  var reviewDimensions = [];
  var reviewSessionQueue = [];
  var reviewSessionCursor = -1;
  var reviewSessionLoading = false;
  var reviewSessionLoadFailed = false;
  var reviewScope = null;
  var reviewDialogHome = null;
  var matrixRatingPending = new Set();
  var pendingActivityFolder = '';
  var testActivity = {};
  var selectedCandidates = null;
  var candidateStrengths = null;
  var defaultCandidateStrength = null;
  var sweepMode = false;
  var candidateSort = 'rating';
  var sweepWeights = '0.6, 0.8, 1.0, 1.2';
  var pendingActivitySession = '';
  var pendingActivityCampaign = '';
  var queuedTestJobs = [];
  var trackedTestInferenceSessions = Object.create(null);
  var pendingTestCompletionChecks = Object.create(null);
  var showSessionError = false;
  var missingWorkingModelContextReported = false;
  var reportedFailureKeys = new Set();
  var debouncedWorkspacePromptSaves = Object.create(null);
  var pendingWorkspacePromptWrites = Object.create(null);
  var debouncedTestBenchStateSave = debounceCreate(500);
  var wildcardDirector = {
    models: [],
    modelId: '',
    available: false,
    busy: false,
    jobId: '',
    requestDiagnostic: null,
    modalOpen: false,
    previewSelections: [],
    requestFolder: '',
    analysis: null,
    contextKey: '',
    scopeKey: '',
    contextSequence: 0,
    snapshot: null,
    stopRequested: false,
    taskModelReady: false,
    activityStartedAt: 0,
    activityTimer: 0,
    activityHistory: [],
    activityLastMemory: null,
    activityLoadBaseline: null,
    activityLoadModelId: ''
  };

  // Group bindings belong to the exact authored prompt, not its matched words.
  var wildcardIntent = null;

  // VL assessments belong to Test sessions; scoring remains derived in the UI.
  var testVl = { scope: '', entries: Object.create(null), disabledGroups: new Set(), running: false, token: 0, jobId: '', done: 0, total: 0, question: '', loadedScope: '', loadedEvidence: '' };
  // Session-scoped browser controllers. Every request uses the existing LLM queue.
  var testVlRuns = Object.create(null);
  var testVlElapsedTimer = setInterval(refreshTestVlElapsedButtons, 1000);

  function testVlScope(status) {
    return String(launchFolder || '') + '|' + String(status && status.session || '');
  }

  function restoreTestVl(status) {
    var scope = testVlScope(status);
    var running = testVlRuns[scope];
    if (running) {
      testVl.scope = scope;
      testVl.loadedScope = scope;
      testVl.entries = running.entries;
      testVl.disabledGroups = running.disabledGroups;
      testVl.running = true;
      testVl.jobId = running.jobId;
      testVl.done = running.done;
      testVl.total = running.total;
      testVl.question = running.question;
      return;
    }
    // Automatic VL saves may arrive for the already selected session.
    var saved = status && status.testVision || {};
    var evidence = JSON.stringify(saved);
    if (testVl.loadedScope === scope && !testVl.running && testVl.loadedEvidence === evidence) return;
    testVl.loadedScope = scope;
    testVl.loadedEvidence = evidence;
    testVl.scope = scope;
    testVl.running = false;
    testVl.jobId = '';
    testVl.entries = Object.create(null);
    testVl.disabledGroups = new Set();
    testVl.disabledGroups = new Set(saved.disabledGroups || []);
    var byMedia = saved.byMedia || {};
    Object.keys(byMedia).forEach(function (file) {
      var savedEntry = byMedia[file];
      testVl.entries[file] = {
        status: 'done', text: savedEntry.text, question: savedEntry.question,
        modelId: savedEntry.modelId || '', comparison: savedEntry.comparison,
        elapsedMs: savedEntry.elapsedMs == null ? null : Number(savedEntry.elapsedMs),
        ignoredGroups: new Set(savedEntry.ignoredGroups || [])
      };
    });
    testVl.done = Object.keys(byMedia).length;
    testVl.total = testVl.done;
    el('test-generations-vl-filter-options').dataset.groupKey = '';
  }

  function syncVisibleTestVlRun(run) {
    if (testVlScope(currentStatus) !== run.scope) return;
    restoreTestVl(currentStatus);
    syncTestVlCards();
    var detail = el('test-generations-vl-detail');
    if (!detail.classList.contains('hidden') && detail.dataset.testVlFile) {
      showTestVlResult(detail.dataset.testVlFile, true);
    }
  }

  // Serialize independent checkbox/assessment writes so the last user edit wins.
  var testVlSaveQueue = Promise.resolve();

  function saveTestVl(changes, sessionName, folderName) {
    var session = String(sessionName || (currentStatus && currentStatus.session) || '');
    var folder = String(folderName || launchFolder);
    var save = testVlSaveQueue.then(function () {
      return requestForFolder(folder, 'test_vision_update', Object.assign({ session: session }, changes));
    });
    testVlSaveQueue = save.catch(function () {}); // Keep later saves operable after a failed write.
    return save.then(function (payload) {
      if (String(launchFolder) === folder && prepared &&
          String(prepared.modelId || '') === currentTestModelId()) {
        prepared.candidateVisionScores = payload.candidateVisionScores || {};
        syncTestVlCandidateRows();
      }
      if (String(launchFolder) === folder && currentSession === session && currentStatus) {
        currentStatus.testVision = payload.testVision;
      }
      return payload;
    }).catch(function (err) {
      reportConsoleError('Save Test VL assessment', err);
      throw err;
    });
  }

  function stopTestVl() {
    var run = testVlRuns[testVlScope(currentStatus)];
    if (!run) return;
    run.stopped = true;
    run.queue.forEach(function (task) {
      run.entries[task.file].status = 'stopped';
      run.pending.delete(task.file);
    });
    run.queue.length = 0;
    var jobId = run.jobId;
    if (jobId) cancelCaptionAssistJob(jobId).catch(function (err) {
      reportConsoleError('Test VL cancellation', err);
    });
    syncVisibleTestVlRun(run);
  }

  function testVlQuestion(status) {
    var groups = Array.isArray(status.wildcardEvaluationGroups) ? status.wildcardEvaluationGroups : [];
    if (!groups.length) return 'Describe this image using only visible evidence, including distinctive details.';
    return 'Inspect the image and choose the best visible option for EVERY numbered attribute below. ' +
      'Respond with exactly one line per group, e.g. G1: 2. Use only the option number, ' +
      'or "unclear" if you cannot see it, or "none" if no option fits. ' +
      'If "(absent)" is an option, select its number when that attribute is absent. ' +
      'Do not assume any option is present; use only visible evidence.\n\n' +
      groups.map(function (g) {
        return g.id + ' (' + g.label + '): ' + g.options.map(function (option, index) {
          return (index + 1) + '=' + (option || '(absent)');
        }).join('; ');
      }).join('\n');
  }

  function testVlCompare(text, groups) {
    var lines = String(text || '').split(/\r?\n/);
    return groups.map(function (g) {
      var pattern = new RegExp('^\\s*' + g.id + '\\s*[:=-]\\s*', 'i');
      var matching = lines.filter(function (line) { return pattern.test(line); });
      var answer = matching.length === 1 ? matching[0].replace(pattern, '').trim() : '';
      var selected = /^\d+$/.test(answer) && Number(answer) > 0 && Number(answer) <= g.options.length
        ? Number(answer) : null;
      return {
        id: g.id, label: g.label, expected: g.expected, selected: selected,
        expectedText: g.expected == null ? 'unresolved' : (g.options[g.expected - 1] || '(absent)'),
        selectedText: selected == null ? (answer || 'unclear') : (g.options[selected - 1] || '(absent)'),
        result: g.expected == null ? 'unclear' :
          selected != null ? (selected === g.expected ? 'match' : 'mismatch') :
          (/^none(?: of these)?$/i.test(answer) ? 'mismatch' : 'unclear')
      };
    });
  }

  // Only clear neighboring shade names get partial credit. Do not relabel the VL's
  // choice, infer color from pixels, or equate arbitrary colors in the same family.
  function testVlNearColorMatch(expected, observed) {
    var a = String(expected || '').trim().toLowerCase();
    var b = String(observed || '').trim().toLowerCase();
    if (!a || !b || a === b) return false;
    var neighbors = [
      ['peach', 'coral'], ['coral', 'pink'],
      ['blue', 'cyan'], ['cyan', 'teal'], ['teal', 'turquoise'],
      ['light blue', 'sky blue'], ['light blue', 'cyan'],
      ['purple', 'violet'], ['purple', 'mauve'],
      ['red', 'burgundy'], ['burgundy', 'maroon']
    ];
    return neighbors.some(function (pair) {
      return (a === pair[0] && b === pair[1]) || (a === pair[1] && b === pair[0]);
    });
  }

  // A recognized color choice has less influence than shape, pose, or structure.
  function testVlColorAttribute(group) {
    var colors = 'black white gray grey silver red burgundy maroon orange yellow gold green olive lime blue cyan teal turquoise navy purple violet lavender magenta pink peach coral mauve brown tan beige cream';
    var names = new Set(colors.split(' ').concat(['light blue', 'sky blue', 'dark blue', 'navy blue', 'royal blue', 'dark green', 'forest green', 'olive green', 'lime green', 'light pink', 'hot pink']));
    return [group.expectedText, group.selectedText].some(function (value) {
      return names.has(String(value || '').trim().toLowerCase());
    });
  }

  // Session-only scoring: neither the VL observation nor counting overrides are persisted.
  function testVlPartialCredit(expected, observed) {
    var a = String(expected || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    var b = String(observed || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    if (!a.length || !b.length || a.join(' ') === 'absent' || b.join(' ') === 'absent') return 0;
    if (a.some(function (word) { return word === 'no' || word === 'not' || word === 'without'; }) ||
        b.some(function (word) { return word === 'no' || word === 'not' || word === 'without'; })) return 0;
    var shorter = a.length < b.length ? a : b;
    var longer = a.length < b.length ? b : a;
    if (shorter.length === longer.length) return 0;
    for (var i = 0; i <= longer.length - shorter.length; i++) {
      if (shorter.every(function (word, j) { return longer[i + j] === word; })) {
        return shorter.length / longer.length;
      }
    }
    return 0;
  }

  function testVlScore(comparison, ignoredGroups) {
    var score = { matches: 0, mismatches: 0, unclear: 0, excluded: 0, count: 0 };
    (comparison || []).forEach(function (group) {
      if (testVl.disabledGroups.has(group.id) || (ignoredGroups && ignoredGroups.has(group.id))) {
        score.excluded += 1;
      } else if (group.result === 'match' || group.result === 'mismatch') {
        var weight = testVlColorAttribute(group) ? 0.5 : 1;
        var partial = group.result === 'match' ? 1 :
          testVlPartialCredit(group.expectedText, group.selectedText);
        if (!partial && testVlNearColorMatch(group.expectedText, group.selectedText)) partial = 0.5;
        score.matches += weight * partial;
        score.mismatches += weight * (1 - partial);
        score.count += weight;
      } else {
        score.unclear += 1;
      }
    });
    return score;
  }

  function testVlCreditText(value) {
    return String(Math.round(value * 100) / 100);
  }

  function testVlScoreText(prefix, score) {
    return prefix + (score.count ? (' ' + Math.round(100 * score.matches / score.count) +
      '% (' + testVlCreditText(score.matches) + '/' + testVlCreditText(score.count) + ' weighted)') : ' — (0 counted)');
  }

  function testVlCandidateScores(results) {
    var totals = Object.create(null);
    if (testVl.scope !== testVlScope(currentStatus) || currentStatus.sweepWeights) return totals;
    (results || []).forEach(function (result) {
      if (!result || result.kind === 'base') return;
      var candidate = String(result.candidateFile || result.sourceLoRA || '').trim();
      var entry = testVl.entries[resultMediaFile(result)];
      if (!candidate || !entry || entry.status !== 'done' || !entry.comparison || !entry.comparison.length) return;
      var score = testVlScore(entry.comparison, entry.ignoredGroups);
      var total = totals[candidate] || (totals[candidate] = { matches: 0, mismatches: 0, count: 0, previews: 0 });
      total.matches += score.matches;
      total.mismatches += score.mismatches;
      total.count += score.count;
      if (score.count) total.previews += 1;
    });
    return totals;
  }

  function syncTestVlFilters() {
    var container = el('test-generations-vl-filters');
    var host = el('test-generations-vl-filter-options');
    var groups = currentStatus && Array.isArray(currentStatus.wildcardEvaluationGroups)
      ? currentStatus.wildcardEvaluationGroups : [];
    var sameScope = testVl.scope === testVlScope(currentStatus);
    container.classList.toggle('hidden', !sameScope || !groups.length);
    if (!sameScope || !groups.length) return;
    var key = testVl.scope + '|' + groups.map(function (group) { return group.id; }).join('|');
    if (host.dataset.groupKey !== key) {
      host.dataset.groupKey = key;
      host.innerHTML = '';
      groups.forEach(function (group) {
        var label = document.createElement('label');
        label.className = 'test-generations-vl-filter';
        var input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.testVlGroup = group.id;
        label.appendChild(input);
        label.appendChild(document.createTextNode(group.id + ' ' + testVlReadableLabel(group, groups)));
        host.appendChild(label);
      });
    }
    Array.prototype.forEach.call(host.querySelectorAll('[data-test-vl-group]'), function (input) {
      input.checked = !testVl.disabledGroups.has(input.dataset.testVlGroup);
    });
    el('test-generations-vl-filter-count').textContent = (groups.length - testVl.disabledGroups.size) + '/' + groups.length;
  }

  function refreshTestVlScores() {
    syncTestVlCards();
    var panel = el('test-generations-vl-detail');
    if (!panel.classList.contains('hidden') && panel.dataset.testVlFile) {
      showTestVlResult(panel.dataset.testVlFile, true);
    }
  }

  function syncTestVlControls() {
    var button = el('test-generations-ask-vl');
    var progress = el('test-generations-vl-progress');
    if (!button || !progress) throw new Error('Test VL controls are missing.');
    var results = currentStatus && Array.isArray(currentStatus.results) ? currentStatus.results : [];
    button.disabled = !testVl.running && (!currentSession || !results.some(function (r) { return !!resultMediaFile(r); }));
    button.textContent = 'Evaluate ▾';
    var originalAction = el('test-generations-evaluate-menu').querySelector('[data-test-evaluate="original"]');
    originalAction.textContent = testVl.running ? 'Stop Original VL' : 'Ask VL · Original';
    var sameScope = testVl.scope === testVlScope(currentStatus);
    progress.textContent = !sameScope ? '' : testVl.running ? (testVl.done + ' / ' + testVl.total) :
      (testVl.total ? (testVl.done + ' / ' + testVl.total + ' processed') : '');
  }

  function testVlElapsedText(entry) {
    if (!entry) return '';
    var milliseconds = entry.status === 'running' && entry.startedAt
      ? Date.now() - entry.startedAt : entry.elapsedMs;
    return milliseconds == null ? '' : formatCandidateElapsed(milliseconds);
  }

  function updateTestVlElapsedButton(button, entry) {
    var elapsed = testVlElapsedText(entry);
    button.textContent = button.dataset.testVlLabel + (elapsed ? ' · ' + elapsed : '');
    button.title = button.dataset.testVlTitle + (elapsed ? ' · Ask VL elapsed: ' + elapsed : '');
  }

  // Update only the timer label; leave the preview cards and their media nodes intact.
  function refreshTestVlElapsedButtons() {
    if (!isOpen() || testVl.scope !== testVlScope(currentStatus)) return;
    ['test-generations-results', 'test-generations-review-card', 'test-generations-compare'].forEach(function (id) {
      var host = el(id);
      if (!host) return;
      Array.prototype.forEach.call(host.querySelectorAll('[data-test-vl-result]'), function (button) {
        var entry = testVl.entries[String(button.dataset.testVlResult || '')];
        if (entry && entry.status === 'running') updateTestVlElapsedButton(button, entry);
      });
    });
  }

  function renderTestVlCard(card, result, candidateScores) {
    var file = resultMediaFile(result);
    if (!file) return;
    var item = testVl.scope === testVlScope(currentStatus) ? testVl.entries[file] : null;
    var row = card.querySelector('.test-generations-result-evaluation');
    if (!row) throw new Error('Test result evaluation row is missing.');
    var candidate = String(result.candidateFile || result.sourceLoRA || '').trim();
    var manual = prepared && prepared.candidateScores && prepared.candidateScores[candidate];
    var epochScore = candidateScores[candidate];
    var presentation = JSON.stringify([manual, epochScore, item && Object.assign({}, item, {
      ignoredGroups: Array.from(item.ignoredGroups || [])
    }), Array.from(testVl.disabledGroups)]);
    if (card.dataset.evaluationPresentation === presentation) return;
    card.dataset.evaluationPresentation = presentation;
    var manualLabel = card.querySelector('[data-test-manual-epoch-score]');
    var epochLabel = card.querySelector('[data-test-vl-epoch-score]');
    var button = row.querySelector('[data-test-vl-result]');
    if (!manualLabel || !epochLabel || !button) throw new Error('Test result evaluation controls are missing.');

    var aggregate = card.querySelector('[data-test-epoch-aggregate-rating]');
    if (aggregate) {
      var aggregateCount = Number(manual && manual.count || 0);
      aggregate.textContent = aggregateCount > 0 ? '· ★ ' + Number(manual.average || 0).toFixed(1) +
        ' (' + aggregateCount + ')' : '';
      aggregate.title = aggregateCount > 0
        ? 'Aggregate human rating across ' + aggregateCount + ' rated previews for this epoch'
        : '';
      aggregate.classList.toggle('hidden', aggregateCount <= 0);
    }
    manualLabel.textContent = manual && Number(manual.count) ? '★ ' + Number(manual.average).toFixed(1) : '';
    manualLabel.title = manualLabel.textContent ? 'Epoch manual average · ' + manual.count + ' rated preview(s)' : '';
    manualLabel.classList.toggle('hidden', !manualLabel.textContent);

    epochLabel.textContent = epochScore && epochScore.count ?
      ('VL ' + Math.round(100 * epochScore.matches / epochScore.count) + '%') : '';
    epochLabel.title = epochLabel.textContent ?
      'Epoch VL agreement · ' + epochScore.previews + ' preview(s), ' + testVlCreditText(epochScore.count) + ' weighted attributes' : '';
    epochLabel.classList.toggle('hidden', !epochLabel.textContent);

    button.textContent = item ?
      ({pending:'Queued',running:'Analyzing…',done:'VL ✓',error:'VL error',stopped:'VL stopped'}[item.status] || 'VL') : '';
    if (item && item.status === 'done' && item.comparison && item.comparison.length) {
      var score = testVlScore(item.comparison, item.ignoredGroups);
      button.textContent = score.count ? 'VL ' + Math.round(100 * score.matches / score.count) + '%' : 'VL —';
      if (item.saveError) button.textContent += ' !';
      button.title = (score.count ? (testVlCreditText(score.matches) + '/' + testVlCreditText(score.count) + ' weighted agreement') : 'No counted attributes') +
        (score.unclear ? ' · ' + score.unclear + ' unclear' : '') +
        (item.modelId ? ' · Model: ' + item.modelId : '') +
        (item.saveError ? ' · Not saved: ' + item.saveError : '') + ' · Open VL assessment';
    } else {
      button.title = item && item.saveError ? 'VL result not saved: ' + item.saveError :
        (item && item.modelId ? 'Model: ' + item.modelId + ' · ' : '') +
        (item && item.status === 'error' ? 'Open VL error' : 'Open VL assessment');
    }
    button.dataset.testVlLabel = button.textContent;
    button.dataset.testVlTitle = button.title;
    updateTestVlElapsedButton(button, item);
    button.classList.toggle('hidden', !item);
    row.classList.toggle('hidden', !item);
    var epochSection = card.querySelector('.test-preview-card-epoch-metrics');
    if (epochSection) epochSection.classList.toggle('hidden', !manualLabel.textContent && !epochLabel.textContent);
  }

  function syncTestVlCards() {
    var results = currentStatus && Array.isArray(currentStatus.results) ? currentStatus.results : [];
    var candidateScores = testVlCandidateScores(results);
    var byMedia = Object.create(null);
    results.forEach(function (result) { byMedia[resultMediaFile(result)] = result; });
    ['test-generations-results','test-generations-review-card','test-generations-compare','test-generations-matrix'].forEach(function (id) {
      var host = el(id);
      if (!host) return;
      Array.prototype.forEach.call(host.querySelectorAll('.test-generations-result-card, .test-generations-compare-item'), function (card) {
        var file = String(card.dataset.testVlFile || '');
        if (!file) return;
        var result = byMedia[file];
        if (result) renderTestVlCard(card, result, candidateScores);
      });
    });
    syncTestVlControls();
    syncTestVlFilters();
    syncTestVlCandidateRows();
    if (previewSort === 'vl') refreshTestPreviewOrder();
  }

  function testVlReadableLabel(group, groups) {
    var label = String(group.label || 'Attribute').trim();
    var repeated = groups.some(function (other) {
      return other !== group && String(other.label || '').toLowerCase() === label.toLowerCase();
    });
    if (!repeated) return label.charAt(0).toUpperCase() + label.slice(1);

    // Presentation-only qualifiers from the available alternatives. Never alter
    // the wildcard choices, expected selection, or VL's answer.
    var alternatives = (group.options || []).map(function (value) { return String(value || '').toLowerCase(); }).filter(Boolean);
    var choices = alternatives.join(' ');
    var qualifier = '';
    if (/\btrim\b/.test(choices)) qualifier = 'trim';
    else if (alternatives.length === 1 && /\bstraps?\b/.test(choices)) qualifier = 'straps';
    else if (alternatives.length === 1 && /\bfront\b/.test(choices)) qualifier = 'front';
    else if (alternatives.length > 1 && alternatives.every(function (v) {
      return /^(?:braided|wavy|straight|curly|coily|buzzed|shaved)(?:\b|$)/.test(v);
    })) qualifier = 'texture';
    else if (alternatives.length && alternatives.filter(function (v) {
      return /\b(?:black|white|blue|red|green|yellow|pink|purple|orange|brown|blonde|gray|grey|silver|gold|cyan|teal|coral|peach|mauve|burgundy|leopard|zebra)\b/.test(v);
    }).length * 2 >= alternatives.length) qualifier = 'color / pattern';
    else qualifier = 'style';
    return label.charAt(0).toUpperCase() + label.slice(1) + ' · ' + qualifier;
  }

  function syncTestVlCandidateRows() {
    var scores = prepared && prepared.candidateVisionScores || {};
    var host = el('test-generations-files');
    if (!host) return;
    Array.prototype.forEach.call(host.querySelectorAll('[data-staged-file]'), function (row) {
      var score = scores[String(row.dataset.stagedFile || '')];
      var label = row.querySelector('[data-test-vl-candidate-score]');
      if (!label) {
        label = document.createElement('span');
        label.dataset.testVlCandidateScore = '1';
        label.className = 'test-generations-vl-candidate-score';
        var metrics = row.querySelector('.test-generations-staged-metrics');
        if (!metrics) throw new Error('Test candidate metrics are missing.');
        metrics.appendChild(label);
      }
      label.textContent = score && score.count
        ? 'VL ' + Math.round(100 * score.matches / score.count) + '%'
        : '';
      label.classList.toggle('hidden', !label.textContent);
      label.title = score && score.count
        ? testVlCreditText(score.matches) + '/' + testVlCreditText(score.count) + ' weighted agreement · ' + score.previews + ' preview(s)'
        : '';
    });
    sortStagedCandidateRows();
  }

  function testVlComparisonTable(groups, all, entry) {
    if (!groups.length) return '';
    var rows = groups.map(function (g) {
      var expected = g.expectedText === '(absent)' ? 'Absent' : g.expectedText;
      var observed = g.selectedText === '(absent)' ? 'Absent' : g.selectedText;
      var counted = !testVl.disabledGroups.has(g.id) && !(entry.ignoredGroups && entry.ignoredGroups.has(g.id));
      return '<tr class="test-generations-vl-' + g.result + (counted ? '' : ' is-excluded') + '">' +
        '<td><label class="test-generations-vl-row-count"><input type="checkbox" data-test-vl-count="' + escapeHtml(g.id) + '"' + (counted && !testVl.disabledGroups.has(g.id) ? ' checked' : '') + (testVl.disabledGroups.has(g.id) ? ' disabled title="Excluded session-wide"' : '') + '>Count</label></td>' +
        '<th scope="row"><small>' + escapeHtml(g.id) + '</small>' +
        escapeHtml(testVlReadableLabel(g, all)) + '</th>' +
        '<td>' + escapeHtml(expected) + '</td>' +
        '<td>' + escapeHtml(observed) + '</td>' +
        '</tr>';
    }).join('');
    return '<div class="test-generations-vl-table-wrap"><table class="test-generations-vl-table">' +
      '<thead><tr><th>Count</th><th>Attribute</th><th>Expected</th><th>VL observed</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  function showTestVlResult(file, preserveOpen) {
    if (testVl.scope !== testVlScope(currentStatus)) return;
    var entry = testVl.entries[file];
    if (!entry) return;
    var panel = el('test-generations-vl-detail');
    panel.dataset.testVlFile = file;
    var keepAgreements = !!preserveOpen && el('test-generations-vl-agreements').open;
    var keepTechnical = !!preserveOpen && el('test-generations-vl-technical').open;
    el('test-generations-vl-detail-title').textContent = file + ' · Ask VL';
    var summary = el('test-generations-vl-summary');
    el('test-generations-vl-model').textContent = entry.modelId || 'Unknown (previous assessment)';
    var comparison = el('test-generations-vl-comparison');
    var agreements = el('test-generations-vl-agreements');
    var agreementRows = el('test-generations-vl-agreement-rows');
    var freeform = el('test-generations-vl-freeform');
    var definitions = Array.isArray(currentStatus.wildcardEvaluationGroups) ? currentStatus.wildcardEvaluationGroups : [];
    // The comparison stores only selected answers; enrich presentation copies with
    // the original alternatives so repeated labels can be distinguished.
    var groups = (entry.comparison || []).map(function (group) {
      var definition = definitions.find(function (candidate) { return candidate.id === group.id; });
      return Object.assign({}, group, { options: definition ? definition.options : [] });
    });
    var entryScore = testVlScore(groups, entry.ignoredGroups);
    var matches = groups.filter(function (g) { return g.result === 'match'; });
    var nearMatches = groups.filter(function (g) {
      return g.result === 'mismatch' && testVlNearColorMatch(g.expectedText, g.selectedText);
    });
    var mismatches = groups.filter(function (g) {
      return g.result === 'mismatch' && !testVlNearColorMatch(g.expectedText, g.selectedText);
    });
    var unclear = groups.filter(function (g) { return g.result === 'unclear'; });

    summary.textContent = groups.length
      ? testVlScoreText('VL agreement', entryScore) + (entryScore.excluded ? ' · ' + entryScore.excluded + ' excluded' : '') + (entryScore.unclear ? ' · ' + entryScore.unclear + ' unclear' : '')
      : (entry.status === 'error' ? 'VL error' : entry.status === 'done' ? 'VL observation' : entry.status);
    if (entry.saveError) summary.textContent += ' · not saved: ' + entry.saveError;

    // Only differences and unresolved observations demand immediate attention.
    var visible = '';
    if (mismatches.length) visible += '<div class="test-generations-vl-comparison-group"><strong>Differences</strong>' + testVlComparisonTable(mismatches, groups, entry) + '</div>';
    if (nearMatches.length) visible += '<div class="test-generations-vl-comparison-group"><strong>Related colors · partial credit</strong>' + testVlComparisonTable(nearMatches, groups, entry) + '</div>';
    if (unclear.length) visible += '<div class="test-generations-vl-comparison-group"><strong>Unclear</strong>' + testVlComparisonTable(unclear, groups, entry) + '</div>';
    if (groups.length && !mismatches.length && !nearMatches.length && !unclear.length) visible = '<p>No differences reported.</p>';
    comparison.innerHTML = visible;
    comparison.classList.toggle('hidden', !groups.length);
    el('test-generations-vl-agreements-label').textContent = 'Show ' + matches.length + ' agreeing attribute' + (matches.length === 1 ? '' : 's');
    agreementRows.innerHTML = testVlComparisonTable(matches, groups, entry);
    agreements.classList.toggle('hidden', !matches.length);
    agreements.open = keepAgreements;

    freeform.textContent = groups.length ? '' : (entry.text || entry.error || 'No VL observation yet.');
    freeform.classList.toggle('hidden', !!groups.length);
    el('test-generations-vl-expected').textContent = String(currentStatus.resolvedPrompt || currentStatus.prompt || '');
    el('test-generations-vl-question').textContent = entry.question || '';
    el('test-generations-vl-answer').textContent = entry.text || (entry.status === 'error' ? entry.error : 'Not completed.');
    el('test-generations-vl-technical').open = keepTechnical;
    panel.classList.remove('hidden');
  }

  // Shared inference request for interactive Ask VL and browser-owned batch evaluation.
  function askVlForTestPreview(folder, session, file, model, question, onJob) {
    return captionAssistRequestJson('/fs/test_generations/vision-question', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: folder, session: session, media: file, model: model, question: question })
    }).then(function (payload) {
      if (!payload.job || !payload.job.jobId) throw new Error('Test VL did not return a job.');
      trackTransientLlmJob(payload.job);
      if (onJob && onJob(String(payload.job.jobId)) === false) {
        return cancelCaptionAssistJob(payload.job.jobId).then(function () {
          throw new Error('Test VL stopped.');
        });
      }
      return waitForCaptionAssistJob(payload.job);
    });
  }

  function queueTestVlForSession(status, selectedResults) {
    var folder = String(launchFolder || '');
    var session = String(status && status.session || '');
    if (!folder || !session) throw new Error('Choose a Test session to evaluate.');
    var results = selectedResults.filter(function (item) { return !!resultMediaFile(item); });
    if (!results.length) throw new Error('No generated previews are available for VL.');
    var scope = folder + '|' + session;
    var run = testVlRuns[scope];
    if (run && run.stopped) throw new Error('This session VL run is stopping; retry once it finishes.');
    if (!run) {
      var saved = status.testVision || {};
      var entries = Object.create(null);
      Object.keys(saved.byMedia || {}).forEach(function (file) {
        var e = saved.byMedia[file];
        entries[file] = { status: 'done', text: e.text, question: e.question,
          modelId: e.modelId || '', comparison: e.comparison,
          elapsedMs: e.elapsedMs == null ? null : Number(e.elapsedMs),
          ignoredGroups: new Set(e.ignoredGroups || []) };
      });
      run = { folder: folder, session: session, scope: scope, entries: entries,
        disabledGroups: new Set(saved.disabledGroups || []), queue: [], pending: new Set(),
        question: testVlQuestion(status), groups: (status.wildcardEvaluationGroups || []).map(function (g) {
          return Object.assign({}, g, { options: (g.options || []).slice() });
        }), model: '', jobId: '', done: 0, total: 0, stopped: false };
      testVlRuns[scope] = run;
      loadCaptionVisionCapabilities().then(function () {
        run.model = getCaptionVisionModelId();
        if (!run.model) throw new Error('Select an available Vision model.');
        return processTestVlSession(run);
      }).catch(function (err) {
        reportConsoleError('Test Generations Ask VL · ' + run.session, err);
        run.queue.forEach(function (task) {
          run.entries[task.file].status = 'error';
          run.entries[task.file].error = String(err.message || err);
        });
      }).finally(function () {
        delete testVlRuns[scope];
        if (testVl.scope === scope) {
          testVl.loadedScope = '';
          restoreTestVl(currentStatus);
          syncTestVlCards();
        }
      });
    }
    results.forEach(function (result) {
      var file = resultMediaFile(result);
      if (run.pending.has(file)) return;
      run.pending.add(file);
      var previous = run.entries[file];
      run.entries[file] = Object.assign({}, previous || {}, {
        status: 'pending', question: run.question,
        ignoredGroups: new Set(previous && previous.ignoredGroups || [])
      });
      run.queue.push({ file: file, previous: previous });
      run.total += 1;
    });
    if (testVlScope(currentStatus) === scope) el('test-generations-vl-detail').classList.add('hidden');
    syncVisibleTestVlRun(run);
  }

  function processTestVlSession(run) {
    function next() {
      if (run.stopped || !run.queue.length) return Promise.resolve();
      var task = run.queue.shift();
      var file = task.file;
      var entry = run.entries[file];
      entry.startedAt = Date.now();
      entry.elapsedMs = null;
      entry.status = 'running';
      syncVisibleTestVlRun(run);
      return askVlForTestPreview(run.folder, run.session, file, run.model, run.question, function (jobId) {
        run.jobId = jobId;
        return !run.stopped;
      }).then(function (job) {
        if (run.stopped) return;
        var elapsed = Date.now() - entry.startedAt;
        var answer = String(job && job.result && job.result.text || '').trim() || '(empty response)';
        var comparison = testVlCompare(answer, run.groups);
        return saveTestVl({ mediaFile: file, assessment: {
          text: answer, question: run.question, comparison: comparison,
          modelId: run.model, elapsedMs: elapsed
        }, ignoredGroups: Array.from(entry.ignoredGroups) }, run.session, run.folder).then(function () {
          entry.text = answer;
          entry.modelId = run.model;
          entry.comparison = comparison;
          entry.elapsedMs = elapsed;
          entry.status = 'done';
          entry.saveError = '';
        });
      }).catch(function (err) {
        if (!run.stopped) {
          reportConsoleError('Test Generations Ask VL · ' + run.session + ' · ' + file, err);
          if (task.previous && task.previous.status === 'done') {
            run.entries[file] = Object.assign({}, task.previous, { saveError: String(err.message || err) });
          } else {
            entry.status = 'error';
            entry.error = String(err.message || err);
            entry.elapsedMs = Date.now() - entry.startedAt;
          }
        }
      }).finally(function () {
        run.pending.delete(file);
        run.jobId = '';
        run.done += 1;
        syncVisibleTestVlRun(run);
      }).then(next);
    }
    return next();
  }


  var referenceCompare = {vocabulary: [], busy: false, session: '', folder: '', resultReadCounter: 0, rows: [], resultMethod: 'rvn', pinned: false, livePair: null, pairIsPreview: false};

  function testReferenceRequest(data) {
    return captionAssistRequestJson('/fs/test_generations/reference', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify(Object.assign({folder: referenceCompare.folder, session: referenceCompare.session}, data))
    });
  }

  function showReferencePair(file, value) {
    var host = el('test-generations-reference-pair');
    var reference = String(value.reference || '');
    if (!file || !reference) throw new Error('Reference comparison needs both source media files.');
    var pairKey = JSON.stringify([referenceCompare.folder, referenceCompare.session, file, reference]);
    if (host.dataset.pairKey !== pairKey) {
      var referenceUrl = '/caption/media?folder=' + encodeURIComponent(referenceCompare.folder) +
        '&media=' + encodeURIComponent(reference);
      var generatedUrl = '/fs/test_generations/media?folder=' + encodeURIComponent(referenceCompare.folder) +
        '&session=' + encodeURIComponent(referenceCompare.session) + '&media=' + encodeURIComponent(file);
      var video = /\.(?:mp4|webm|mov|m4v|mkv)$/i.test(file);
      host.innerHTML =
        '<div class="test-reference-pair-summary"><strong data-reference-pair-title></strong>' +
        '<span data-reference-pair-verdict></span>' +
        '<button type="button" class="review-captions-btn" data-reference-follow-live hidden>Follow live</button></div>' +
        '<div class="test-reference-pair-images">' +
          '<figure><figcaption><strong>A · Training reference</strong><span>' + escapeHtml(reference) +
          '</span></figcaption><img src="' + escapeHtml(referenceUrl) +
          '" alt="Approved training reference for the selected attribute"></figure>' +
          '<figure><figcaption><strong>B · Generated preview</strong><span>' + escapeHtml(file) +
          '</span></figcaption>' +
          (video ? '<video src="' + escapeHtml(generatedUrl) +
            '#t=0.001" controls muted playsinline preload="metadata" aria-label="Generated video, whose first frame was evaluated"></video>' :
            '<img src="' + escapeHtml(generatedUrl) + '" alt="Generated image evaluated against training reference">') +
          '</figure></div>' +
        '<pre class="test-reference-pair-response" data-reference-pair-response></pre>';
      host.dataset.pairKey = pairKey;
    }
    host.querySelector('[data-reference-pair-title]').textContent =
      String(value.group || '') + ' · ' + String(value.option || '') +
      ' · VL';
    referenceCompare.pairIsPreview = !!value.previewOnly;
    host.querySelector('[data-reference-follow-live]').hidden = !referenceCompare.pinned;
    host.querySelector('[data-reference-pair-verdict]').textContent =
      value.previewOnly ? 'Preview only' : (value.verdict || 'Comparing…') +
          (value.selectedText ? ' · ' + value.selectedText : '');
    host.querySelector('[data-reference-pair-response]').textContent =
      String(value.response || (value.previewOnly ? 'Run a comparison to evaluate this pair.' :
        value.verdict ? '' : 'Images A and B are being evaluated.'));
  }

  function showLiveReferencePair(file, value) {
    referenceCompare.livePair = {file: file, value: value};
    if (!referenceCompare.pinned) showReferencePair(file, value);
  }

  function drawReferenceResults() {
    if (!referenceCompare.session) return;
    var readCounter = ++referenceCompare.resultReadCounter;
    var folder = referenceCompare.folder, session = referenceCompare.session;
    testReferenceRequest({action:'read'}).then(function (payload) {
      if (readCounter !== referenceCompare.resultReadCounter ||
          folder !== referenceCompare.folder || session !== referenceCompare.session) return;
      var host = el('test-generations-reference-results');
      var saved = (payload.references || {}).byMedia || {};
      var rows = [];
      Object.keys(saved).sort().forEach(function (file) {
        Object.keys(saved[file] || {}).sort().forEach(function (key) {
          var value = saved[file][key];
          // Older DINO records remain on disk but are not active evaluations.
          if (value.method !== 'rvn') return;
          var verdict = (value.verdict || 'UNCLEAR') + (value.selectedText ? ' · ' + value.selectedText : '');
          var reason = String(value.response || '').match(/^REASON\s*:\s*(.+)$/im);
          rows.push({file:file, value:value, key:JSON.stringify([file,key]),
            verdict:verdict, reason:reason ? reason[1] : ''});
        });
      });
      referenceCompare.rows = rows;
      if (!rows.length) {
        host.innerHTML = '<p>No saved comparisons for this method yet.</p>';
        return;
      }
      if (!host.querySelector('[data-reference-list]')) {
        host.innerHTML = '<h4>Saved comparisons · select to inspect A / B</h4><div data-reference-list></div>';
      }
      var list = host.querySelector('[data-reference-list]');
      var old = new Map(Array.from(list.children).map(function (node) {
        return [node.dataset.referenceKey, node];
      }));
      rows.forEach(function (row, index) {
        var node = old.get(row.key) || document.createElement('button');
        old.delete(row.key);
        node.type = 'button';
        node.className = 'test-reference-result';
        node.dataset.referenceKey = row.key;
        node.dataset.referenceIndex = String(index);
        var markup = '<strong>' + escapeHtml(row.file) + '</strong><b>' +
          escapeHtml(row.verdict) + '</b><span>' +
          escapeHtml('VL · ' + row.value.group + ' · ' + row.value.option) + '</span>' +
          (row.reason ? '<small>' + escapeHtml(row.reason) + '</small>' : '') +
          '<small>Reference: ' + escapeHtml(row.value.reference) + '</small>';
        if (node.dataset.renderedMarkup !== markup) {
          node.innerHTML = markup;
          node.dataset.renderedMarkup = markup;
        }
        list.appendChild(node);
      });
      old.forEach(function (node) { node.remove(); });
      var pairHost = el('test-generations-reference-pair');
      if (referenceCompare.pairIsPreview && !referenceCompare.busy && !referenceCompare.pinned) {
        var latest = rows.reduce(function (best, row) {
          return !best || Number(row.value.at || 0) > Number(best.value.at || 0) ? row : best;
        }, null);
        if (latest) showReferencePair(latest.file, latest.value);
      }
    }).catch(showError);
  }

  function openReferenceDialog() {
    var status = currentStatus;
    if (!(status.results || []).some(function (r) { return !!resultMediaFile(r); }))
      throw new Error('No Test previews are available for comparison.');
    referenceCompare.folder = owningSetFolder(launchFolder || (state && state.folder) || '');
    referenceCompare.session = status.session;
    var pairHost = el('test-generations-reference-pair');
    var method = referenceCompare.runAll ? 'all' : el('test-generations-evaluator').value;
    var pairScope = referenceCompare.folder + '|' + referenceCompare.session + '|' + method;
    if (referenceCompare.pairScope !== pairScope) {
      pairHost.innerHTML = '<p>Select a saved comparison to inspect the images.</p>';
      delete pairHost.dataset.pairKey;
      referenceCompare.pairScope = pairScope;
      referenceCompare.pinned = false;
      referenceCompare.livePair = null;
      referenceCompare.pairIsPreview = true;
    }
    var all = typeof window.testReferencesSelections === 'function'
      ? window.testReferencesSelections(referenceCompare.folder) : [];
    var attributes = (status.wildcardEvaluationGroups || []).filter(function (g) { return g.options && g.options.length; });
    // Only references corresponding to a scored option can be assessed.
    var seen = new Set();
    referenceCompare.plan = all.map(function (choice) {
      // Known scoped groups win over anonymous dimensions with identical wording.
      var scoped = attributes.filter(function (g) {
        return g.annotationGroup === choice.group && g.options.includes(choice.term);
      });
      var matches = scoped.length ? scoped : attributes.filter(function (g) {
        return !g.annotationGroup && g.options.includes(choice.term);
      });
      var resultKey = JSON.stringify([choice.group, choice.term]);
      if (matches.length !== 1 || seen.has(resultKey)) return null;
      seen.add(resultKey); // Saved comparisons are keyed by method/group/option, not source run.
      return {choice:choice, attribute:matches[0]};
    }).filter(Boolean);
    var dialog = el('test-generations-reference-dialog');
    referenceCompare.resultMethod = method;
    el('test-generations-reference-title').textContent =
      method === 'all' ? 'Evaluate All · Training References' : 'VL Compare · Training References';
    var statusLine = el('test-generations-reference-status');
    statusLine.textContent = referenceCompare.plan.length
      ? referenceCompare.plan.length + ' compatible selected references · ' +
        (status.results || []).filter(function (r) { return !!resultMediaFile(r); }).length +
        ' previews · ' + method.toUpperCase() + '.'
      : all.length
        ? 'No selected Training References match the scored options in this session.'
        : 'No Training References selected. Choose references in the References workspace first.';
    el('test-generations-reference-run').disabled = !referenceCompare.plan.length;
    if (!dialog.open) dialog.showModal();
    if (!pairHost.dataset.pairKey && referenceCompare.plan.length) {
      var firstPreview = (status.results || []).map(resultMediaFile).find(Boolean);
      if (firstPreview) {
        var firstChoice = referenceCompare.plan[0].choice;
        showReferencePair(firstPreview, {reference:firstChoice.media,group:firstChoice.group,
          option:firstChoice.term,method:'rvn',previewOnly:true});
      }
    }
    drawReferenceResults();
  }

  async function runReferenceComparison() {
    if (referenceCompare.busy) return;
    var plan = (referenceCompare.plan || []).slice();
    if (!plan.length) throw new Error('Select compatible training references in References first.');
    var previews = (currentStatus.results || []).map(resultMediaFile).filter(Boolean);
    if (!previews.length) throw new Error('No previews are available.');
    var folder = referenceCompare.folder, session = referenceCompare.session;
    var button = el('test-generations-reference-run'), status = el('test-generations-reference-status');
    referenceCompare.busy = true;
    referenceCompare.pinned = false;
    button.disabled = true;
    el('test-generations-evaluator').disabled = true;
    try {
      var done = 0, total = plan.length * previews.length;
      for (var p = 0; p < plan.length; p++) {
        var row = plan[p], choice = row.choice, attribute = row.attribute;
        for (var i = 0; i < previews.length; i++) {
          if (referenceCompare.folder !== folder || referenceCompare.session !== session)
            throw new Error('Session changed; stopped further comparisons.');
          status.textContent = 'RVN · ' + (++done) + ' / ' + total +
            ' · ' + choice.group + ': ' + choice.term;
          showLiveReferencePair(previews[i], {reference:choice.media, group:choice.group, option:choice.term, method:'rvn'});
          var payload = await testReferenceRequest({
            folder:folder, session:session, action:'evaluate', method:'rvn', media:previews[i],
            group:choice.group, groupAlias:getRequirementGroupAlias(choice.group), option:choice.term,
            reference:choice.media, jobId:choice.runId,
            choices:attribute.options, model:getCaptionVisionModelId()
          });
          if (!payload.job || !payload.job.jobId) throw new Error('Reference VL did not return a job.');
          trackTransientLlmJob(payload.job);
          var completion = await waitForCaptionAssistJob(payload.job);
          var raw = String(completion && completion.result && completion.result.text || '');
          var optionMatch = raw.match(/^OPTION\s*:\s*(\d+)/im);
          var verdictMatch = raw.match(/^VERDICT\s*:\s*(MATCH|PARTIAL|MISMATCH|UNCLEAR)/im);
          var selected = optionMatch ? Number(optionMatch[1]) : null;
          if (selected && selected > attribute.options.length) selected = null;
          var assessment = {
            method:'rvn',group:choice.group,option:choice.term,reference:choice.media,jobId:choice.runId,
            attribute:attribute.label || attribute.id,
            selected:selected,selectedText:selected == null ? '' : attribute.options[selected - 1],
            verdict:verdictMatch ? verdictMatch[1].toUpperCase() : 'UNCLEAR',
            response:raw,modelId:getCaptionVisionModelId(),at:Date.now()/1000
          };
          await testReferenceRequest({folder:folder,session:session,action:'save',media:previews[i],assessment:assessment});
          showLiveReferencePair(previews[i], assessment);
          drawReferenceResults();
        }
      }
      status.textContent = 'Finished ' + total + ' preview comparisons. Results saved.';
      if (referenceCompare.runAll) {
        if (currentStatus.session !== session) throw new Error('Session changed; stopped before Ask VL.');
        if (testVlRuns[testVlScope(currentStatus)]) throw new Error('Ask VL already running for this session.');
        runTestVlBatch();
        status.textContent += ' Ask VL queued for this session.';
      }
    } catch (err) {
      status.textContent = 'Comparison stopped after error: ' + String(err.message || err);
      reportConsoleError('Test Generations reference evaluation',err);
      throw err;
    } finally {
      referenceCompare.busy = false;
      referenceCompare.runAll = false;
      button.disabled = false;
      el('test-generations-evaluator').disabled = false;
      if (referenceCompare.folder !== folder || referenceCompare.session !== session)
        status.textContent += ' (original session)';
    }
  }

  function runTestVlBatch() {
    if (testVlRuns[testVlScope(currentStatus)]) { stopTestVl(); return; }
    var status = currentStatus;
    var results = (Array.isArray(status.results) ? status.results : []).filter(function (r) {
      return !!resultMediaFile(r);
    });
    if (!results.length) throw new Error('No Test previews available for Ask VL.');
    queueTestVlForSession(status, results);
  }

  function recheckTestVlItem() {
    var file = String(el('test-generations-vl-detail').dataset.testVlFile || '');
    var result = (currentStatus.results || []).find(function (item) { return resultMediaFile(item) === file; });
    if (!result) throw new Error('The selected Test preview is no longer available.');
    queueTestVlForSession(currentStatus, [result]);
  }

  function el(id) { return document.getElementById(id); }

  function owningSetFolder(folder) {
    var value = String(folder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    var marker = '/test-generations/';
    var index = value.indexOf(marker);
    return index === -1 ? value : value.slice(0, index);
  }

  function setFolderName(folder) {
    var parts = String(owningSetFolder(folder) || '').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function request(operation, criteria) {
    var body = {
      folder: owningSetFolder(launchFolder || (state && state.folder) || ''),
      operation: operation
    };
    var resolvedCriteria = criteria ? Object.assign({}, criteria) : {};
    if (Object.keys(resolvedCriteria).length) body.criteria = resolvedCriteria;
    return fetch('/fs/test_generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Test Generations request failed.');
        }
        return payload;
      });
    });
  }

  function requestForFolder(folder, operation, criteria) {
    var body = {
      folder: owningSetFolder(folder),
      operation: operation
    };
    var resolvedCriteria = criteria ? Object.assign({}, criteria) : {};
    if (Object.keys(resolvedCriteria).length) body.criteria = resolvedCriteria;
    return fetch('/fs/test_generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Test Generations request failed.');
        }
        return payload;
      });
    });
  }

  function testInferenceSessionKey(folder, sessionId) {
    return String(owningSetFolder(folder) || '') + '|' + String(sessionId || '');
  }

  function syncTestInferenceSnapshot(queue) {
    if (!queue || !Array.isArray(queue.jobs)) return;
    var current = Object.create(null);

    queue.jobs.forEach(function (job) {
      if (String(job && job.client || '') !== 'test') return;
      var folder = String(job.folder || '').trim();
      var sessionId = String(job.sessionId || '').trim();
      if (!folder || !sessionId) return;
      var key = testInferenceSessionKey(folder, sessionId);
      current[key] = true;
      trackedTestInferenceSessions[key] = {
        folder: folder,
        sessionId: sessionId,
        modelId: String(job.modelId || ''),
        label: String(job.label || '')
      };
    });

    Object.keys(trackedTestInferenceSessions).forEach(function (key) {
      if (current[key] || pendingTestCompletionChecks[key]) return;
      var tracked = trackedTestInferenceSessions[key];
      pendingTestCompletionChecks[key] = true;
      requestForFolder(tracked.folder, 'test_open_session', { session: tracked.sessionId }).then(function (status) {
        var state = String(status && status.status || '');
        if (state === 'complete') {
          window.recordActivityCompletion({
            id: 'test-session:' + key,
            kind: 'test',
            lane: 'inference',
            status: 'completed',
            label: String(status.name || '').trim() || sessionLabel(tracked.sessionId),
            folder: tracked.folder,
            sessionId: tracked.sessionId,
            modelId: String(status.modelId || status.model || tracked.modelId || '')
          });
          delete trackedTestInferenceSessions[key];
          return;
        }
        if (['stopped', 'failed', 'interrupted'].indexOf(state) !== -1) {
          delete trackedTestInferenceSessions[key];
        }
      }).catch(function () {
        // Completion breadcrumbs are best-effort browser state. A Session may
        // legitimately disappear because the user cleared it or archived the Set.
        delete trackedTestInferenceSessions[key];
      }).then(function () {
        delete pendingTestCompletionChecks[key];
      });
    });
  }

  function wildcardRequestJson(url, options) {
    return fetch(url, options || {}).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Wildcard generation failed.');
        }
        return payload;
      });
    });
  }

  function wildcardPostJson(url, payload) {
    return wildcardRequestJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {})
    });
  }

  function renderWildcardDirector() {
    var button = el('test-generations-wildcard-btn');
    var status = el('test-generations-wildcard-status');
    var regenerate = el('test-generations-wildcard-regenerate');
    if (!button || !status || !regenerate) throw new Error('Test wildcard controls are missing.');

    wildcardDirector.modelId = getDirectorModelPreference('webcap.director.model');
    if (!wildcardDirector.available || !wildcardDirector.modelId) {
      button.disabled = true;
      regenerate.disabled = wildcardDirector.modalOpen ? wildcardDirector.busy || !wildcardDirector.taskModelReady : true;
      button.classList.remove('is-working');
      button.title = 'Director unavailable';
      return;
    }

    button.disabled = wildcardDirector.busy;
    regenerate.disabled = wildcardDirector.busy || (wildcardDirector.modalOpen && !wildcardDirector.taskModelReady);
    button.classList.toggle('is-working', wildcardDirector.busy);
    button.title = wildcardDirector.busy
      ? 'Analyzing Set captions…'
      : 'Generate a wildcard prompt from this Set\'s captions';
  }

  function parseWildcardGroups(value) {
    var text = String(value || '');
    var groups = [];
    var pattern = /\{([^{}]*\|[^{}]*)\}/g;
    var match;
    while ((match = pattern.exec(text))) {
      groups.push({
        start: match.index,
        end: pattern.lastIndex,
        raw: match[0],
        options: match[1].split('|')
      });
    }
    return groups;
  }

  function wildcardGroupLabel(index, group, analysisGroups) {
    var semantic = Array.isArray(analysisGroups) ? analysisGroups[index] : null;
    var semanticOptions = semantic && Array.isArray(semantic.options)
      ? semantic.options.map(function (option) { return String(option || '').trim(); })
      : [];
    var groupOptions = group && Array.isArray(group.options)
      ? group.options.map(function (option) { return String(option || '').trim(); })
      : [];
    var sameOptions = semanticOptions.length === groupOptions.length &&
      semanticOptions.every(function (option, optionIndex) { return option === groupOptions[optionIndex]; });
    var label = sameOptions && semantic ? String(semantic.label || '').trim() : '';
    return label || ('Dimension ' + (index + 1));
  }

  function resolveWildcardPreview(value, groups, selections) {
    var text = String(value || '');
    if (!groups.length) return text;
    var resolved = '';
    var cursor = 0;
    groups.forEach(function (group, index) {
      var options = group.options || [];
      var selectedIndex = Number(selections[index]);
      if (!isFinite(selectedIndex) || selectedIndex < 0 || selectedIndex >= options.length) selectedIndex = 0;
      resolved += text.slice(cursor, group.start) + String(options[selectedIndex] || '');
      cursor = group.end;
    });
    return resolved + text.slice(cursor);
  }

  function renderWildcardDimensions() {
    var output = el('test-generations-wildcard-output');
    var list = el('test-generations-wildcard-dimension-list');
    var preview = el('test-generations-wildcard-preview');
    var use = el('test-generations-wildcard-use-btn');
    if (!output || !list || !preview || !use) throw new Error('Wildcard Builder dimension controls are missing.');

    var value = String(output.value || '');
    var groups = parseWildcardGroups(value);
    var semanticGroups = wildcardDirector.analysis && Array.isArray(wildcardDirector.analysis.variationGroups)
      ? wildcardDirector.analysis.variationGroups
      : [];
    wildcardDirector.previewSelections = groups.map(function (group, index) {
      var previous = Number(wildcardDirector.previewSelections[index]);
      return isFinite(previous) && previous >= 0 && previous < group.options.length ? previous : 0;
    });

    list.innerHTML = '';
    groups.forEach(function (group, index) {
      var row = document.createElement('div');
      row.className = 'test-generations-wildcard-dimension-row';

      var copy = document.createElement('div');
      copy.className = 'test-generations-wildcard-dimension-copy';
      var label = document.createElement('strong');
      label.textContent = wildcardGroupLabel(index, group, semanticGroups);
      var count = document.createElement('span');
      count.textContent = group.options.length + ' options';
      copy.appendChild(label);
      copy.appendChild(count);

      var select = document.createElement('select');
      select.setAttribute('aria-label', label.textContent);
      group.options.forEach(function (option, optionIndex) {
        var item = document.createElement('option');
        item.value = String(optionIndex);
        item.textContent = option || '(none)';
        select.appendChild(item);
      });
      select.value = String(wildcardDirector.previewSelections[index] || 0);
      select.dataset.wildcardDimension = String(index);

      var reroll = document.createElement('button');
      reroll.type = 'button';
      reroll.className = 'review-captions-btn test-generations-wildcard-reroll';
      reroll.dataset.wildcardReroll = String(index);
      reroll.title = 'Reroll only this dimension';
      reroll.setAttribute('aria-label', 'Reroll ' + label.textContent);
      reroll.textContent = '↻';

      row.appendChild(copy);
      row.appendChild(select);
      row.appendChild(reroll);
      list.appendChild(row);
    });

    if (!groups.length) {
      var empty = document.createElement('div');
      empty.className = 'test-generations-wildcard-dimensions-empty';
      empty.textContent = value.trim() ? 'No {a|b|c} wildcard groups detected.' : 'Generate or enter a wildcard prompt to inspect its dimensions.';
      list.appendChild(empty);
    }

    preview.textContent = resolveWildcardPreview(value, groups, wildcardDirector.previewSelections);
    use.disabled = wildcardDirector.busy || !value.trim() || !groups.length;
  }

  function renderWildcardAnalysis(analysis) {
    var panel = el('test-generations-wildcard-analysis');
    var output = el('test-generations-wildcard-output');
    var stable = el('test-generations-wildcard-stable');
    var use = el('test-generations-wildcard-use-btn');
    var regenerate = el('test-generations-wildcard-regenerate');
    if (!panel || !output || !stable || !use || !regenerate) throw new Error('Wildcard Builder analysis markup is missing.');
    if (!analysis) {
      panel.classList.add('hidden');
      output.value = '';
      stable.textContent = '';
      wildcardDirector.previewSelections = [];
      use.disabled = true;
      regenerate.textContent = 'Generate Draft';
      renderWildcardDimensions();
      return;
    }
    var stableTerms = Array.isArray(analysis.stableTerms) ? analysis.stableTerms : [];
    output.value = String(analysis.wildcard || '');
    stable.textContent = stableTerms.length ? stableTerms.join(' · ') : 'No strong stable terms identified.';
    wildcardDirector.previewSelections = [];
    regenerate.textContent = 'Revise Draft';
    renderWildcardDimensions();
    panel.classList.remove('hidden');
  }

  function wildcardRunId() {
    var selector = el('test-generations-wildcard-run');
    if (!selector) throw new Error('Wildcard training scope selector is missing.');
    return selector.value;
  }

  function openWildcardBuilder() {
    var modal = el('test-generations-wildcard-modal');
    var setLabel = el('test-generations-wildcard-set');
    var focus = el('test-generations-wildcard-focus');
    if (!modal || !setLabel || !focus) throw new Error('Wildcard Builder modal markup is missing.');
    var runPicker = el('test-generations-wildcard-run');
    if (!runPicker) throw new Error('Wildcard training run selector is missing.');
    var folder = owningSetFolder(launchFolder || (state && state.folder) || '');
    var runs = prepared && Array.isArray(prepared.candidateRuns)
      ? prepared.candidateRuns.filter(function (run) { return run && run.jobId && run.folder === folder; })
      : [];
    var previous = runPicker.value;
    runPicker.replaceChildren();
    var blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'All Set media (no run filter)';
    runPicker.appendChild(blank);
    runs.forEach(function (run, index) {
      var option = document.createElement('option');
      option.value = String(run.jobId);
      option.textContent = candidateRunLabel(run, index);
      runPicker.appendChild(option);
    });
    if (runs.some(function (run) { return String(run.jobId) === previous; })) runPicker.value = previous;
    else if (runs.length === 1) runPicker.value = String(runs[0].jobId);
    var parts = String(folder || '').split('/').filter(Boolean);
    var name = parts.length ? parts[parts.length - 1] : folder;
    setLabel.textContent = name
      ? 'Mining captions from ' + name + '. Focus is optional; otherwise WebCap infers the dominant concept.'
      : 'Mine concrete, composable variation from this Set\'s captions.';
    // Preserve the manually edited result when reopening.
    wildcardDirector.modalOpen = true;
    try {
      openWildcardTaskConversation();
    } catch (error) {
      wildcardDirector.modalOpen = false;
      throw error;
    }
  }

  function closeWildcardBuilder() {
    var modal = el('test-generations-wildcard-modal');
    if (!modal) throw new Error('Wildcard Builder modal markup is missing.');
    if (wildcardDirector.modalOpen) window.setDirectorChatOpen(false);
    wildcardDirector.modalOpen = false;
  }

  function shuffleWildcardPreview(index) {
    var output = el('test-generations-wildcard-output');
    if (!output) throw new Error('Wildcard Builder output is missing.');
    var groups = parseWildcardGroups(output.value);
    if (!groups.length) return;
    if (index == null) {
      wildcardDirector.previewSelections = groups.map(function (group, groupIndex) {
        if (group.options.length < 2) return 0;
        var current = Number(wildcardDirector.previewSelections[groupIndex] || 0);
        var next = Math.floor(Math.random() * group.options.length);
        if (next === current) next = (next + 1) % group.options.length;
        return next;
      });
    } else {
      var groupIndex = Number(index);
      var group = groups[groupIndex];
      if (!group || group.options.length < 2) return;
      var current = Number(wildcardDirector.previewSelections[groupIndex] || 0);
      var next = Math.floor(Math.random() * group.options.length);
      if (next === current) next = (next + 1) % group.options.length;
      wildcardDirector.previewSelections[groupIndex] = next;
    }
    renderWildcardDimensions();
  }

  function useGeneratedWildcard() {
    var output = el('test-generations-wildcard-output');
    var prompt = el('test-generations-prompt');
    var value = String(output && output.value || '').trim();
    if (!value) throw new Error('No generated wildcard is available.');
    prompt.value = value;
    var authored = wildcardDirector.analysis && wildcardDirector.analysis.variationGroups || [];
    wildcardIntent = {prompt:value, dimensions:parseWildcardGroups(value).map(function (group, index) {
      var original = authored[index] || {};
      var options = group.options.map(function (option) { return option.trim(); });
      var exact = Array.isArray(original.options) && original.options.length === options.length &&
        original.options.every(function (option, i) { return String(option || '').trim() === options[i]; });
      return {label:exact ? String(original.label || '') : 'Attribute ' + (index + 1),
        options:options,annotationGroup:exact ? String(original.annotationGroup || '') : ''};
    })};
    syncVariationGroups();
    saveTestWorkspacePrompt(value);
    saveTestBenchState();
    el('test-generations-wildcard-status').textContent = 'Wildcard copied to Prompt.';
    closeWildcardBuilder();
  }

  function refreshWildcardDirector() {
    wildcardDirector.modelId = getDirectorModelPreference('webcap.director.model');
    return wildcardRequestJson('/fs/test_generations/wildcard').then(function (payload) {
      wildcardDirector.available = !!payload.available;
      wildcardDirector.models = Array.isArray(payload.models) ? payload.models : [];
      if (wildcardDirector.modelId && wildcardDirector.models.length) {
        var found = wildcardDirector.models.some(function (model) {
          return String(model && model.id || '') === wildcardDirector.modelId;
        });
        if (!found) wildcardDirector.modelId = '';
      }
      renderWildcardDirector();
      return payload;
    });
  }

  function wildcardDirectorPhaseLabel(phase) {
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

  function wildcardDirectorMemoryGiB(mib) {
    var value = Number(mib);
    return isFinite(value) && value >= 0 ? (value / 1024).toFixed(1) + ' GiB' : '';
  }

  function wildcardDirectorBytesGiB(bytes) {
    var value = Number(bytes);
    return isFinite(value) && value >= 0 ? (value / (1024 * 1024 * 1024)).toFixed(1) + ' GiB' : '';
  }

  function wildcardDirectorMemorySample(system) {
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

  function updateWildcardDirectorModelLoad(activity, system) {
    var meter = el('test-generations-director-model-load');
    var label = el('test-generations-director-model-load-label');
    var fill = el('test-generations-director-model-load-fill');
    if (!meter || !label || !fill) throw new Error('Test Generations Director model-load markup is missing.');

    var phase = String(activity && activity.phase || '');
    var sample = wildcardDirectorMemorySample(system);
    if (phase !== 'loading_model') {
      meter.classList.add('hidden');
      if (sample) wildcardDirector.activityLastMemory = sample;
      if (phase === 'preparing' || phase === 'queued' || phase === 'freeing_comfy') {
        wildcardDirector.activityLoadBaseline = null;
        wildcardDirector.activityLoadModelId = '';
      }
      return;
    }

    var modelId = String(activity && activity.model || '');
    if (wildcardDirector.activityLoadModelId !== modelId) {
      wildcardDirector.activityLoadModelId = modelId;
      wildcardDirector.activityLoadBaseline = wildcardDirector.activityLastMemory || sample;
    } else if (!wildcardDirector.activityLoadBaseline && sample) {
      wildcardDirector.activityLoadBaseline = wildcardDirector.activityLastMemory || sample;
    }

    var track = meter.querySelector('.director-model-load-track');
    var modelSizeBytes = Number(activity && activity.modelSizeBytes);
    var baseline = wildcardDirector.activityLoadBaseline;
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
      meter.title = 'llama.cpp did not expose a usable size for the selected model.';
      return;
    }

    var residentBytes = Math.max(
      0,
      Math.max(0, sample.ramBytes - baseline.ramBytes) + Math.max(0, sample.vramBytes - baseline.vramBytes)
    );
    var displayBytes = Math.min(modelSizeBytes, residentBytes);
    var percent = Math.max(0, Math.min(100, residentBytes / modelSizeBytes * 100));
    label.textContent = '≈ ' + wildcardDirectorBytesGiB(displayBytes) + ' / ' + wildcardDirectorBytesGiB(modelSizeBytes) + ' · ~' + Math.round(percent) + '%';
    fill.style.width = percent.toFixed(1) + '%';
    if (track) track.setAttribute('aria-valuenow', String(Math.round(percent)));
    meter.title = 'Approximate model residency from RAM + VRAM growth since loading began.';
  }

  function wildcardDirectorTrendPath(history, key) {
    var path = '';
    var cutoff = Date.now() - 60000;
    history.forEach(function (sample) {
      var value = sample[key];
      if (!isFinite(value)) return;
      var x = Math.max(0, Math.min(120, (sample.time - cutoff) / 60000 * 120));
      var y = 28 - Math.max(0, Math.min(100, value)) * 0.26;
      path += (path ? ' L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    });
    return path;
  }

  function updateWildcardDirectorTrend(activity, system) {
    var graph = el('test-generations-director-activity-trend');
    if (!graph) throw new Error('Test Generations Director system history markup is missing.');
    var remote = String(activity && activity.runtimeMode || '') === 'remote';
    graph.classList.toggle('is-remote', remote);
    var legend = graph.querySelector('.director-activity-trend-legend');
    var plot = graph.querySelector('svg');
    if (legend) legend.classList.toggle('hidden', remote);
    if (plot) plot.classList.toggle('hidden', remote);
    if (remote) {
      wildcardDirector.activityHistory = [];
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
      wildcardDirector.activityHistory.push({
        time: Date.now(),
        ram: ramPercent,
        vram: vramPercent,
        gpu: gpuPercent,
        thermal: gpuTemperature
      });
      if (wildcardDirector.activityHistory.length > 40) wildcardDirector.activityHistory.shift();
    }
    var cutoff = Date.now() - 60000;
    while (wildcardDirector.activityHistory.length && wildcardDirector.activityHistory[0].time < cutoff) {
      wildcardDirector.activityHistory.shift();
    }
    var history = wildcardDirector.activityHistory;
    graph.querySelector('.director-activity-trend-ram-line').setAttribute('d', wildcardDirectorTrendPath(history, 'ram'));
    graph.querySelector('.director-activity-trend-vram-line').setAttribute('d', wildcardDirectorTrendPath(history, 'vram'));
    graph.querySelector('.director-activity-trend-gpu-line').setAttribute('d', wildcardDirectorTrendPath(history, 'gpu'));
    graph.querySelector('.director-activity-trend-thermal-line').setAttribute('d', wildcardDirectorTrendPath(history, 'thermal'));

    var latest = history[history.length - 1];
    var parts = [];
    if (latest) {
      if (isFinite(latest.ram)) parts.push('RAM ' + Math.round(latest.ram) + '%');
      if (isFinite(latest.vram)) parts.push('VRAM ' + Math.round(latest.vram) + '%');
      if (isFinite(latest.gpu)) parts.push('GPU ' + Math.round(latest.gpu) + '%');
      if (isFinite(latest.thermal)) parts.push('GPU temperature ' + Math.round(latest.thermal) + '°C');
    }
    graph.setAttribute('aria-label', parts.length
      ? 'System history for the last minute. Latest: ' + parts.join(', ') + '.'
      : 'System history, waiting for samples');
  }

  function wildcardDirectorActivityForCurrentJob(activity, queue) {
    var jobId = String(wildcardDirector.jobId || '');
    if (!jobId) {
      return {
        active: wildcardDirector.busy,
        phase: wildcardDirector.busy ? 'preparing' : 'complete',
        startedAt: wildcardDirector.activityStartedAt,
        runtimeMode: activity && activity.runtimeMode,
        runtimeProvider: activity && activity.runtimeProvider,
        jobId: '',
        jobStatus: ''
      };
    }

    var activityJobId = String(activity && activity.jobId || '');
    var matchingActivity = !activityJobId || activityJobId === jobId ? activity : null;
    var jobs = queue && Array.isArray(queue.jobs) ? queue.jobs : [];
    var job = jobs.find(function (candidate) {
      return String(candidate.jobId || '') === jobId;
    });

    if (!job) {
      return Object.assign({}, matchingActivity || {}, {
        active: wildcardDirector.busy,
        phase: matchingActivity && matchingActivity.phase ? matchingActivity.phase : 'preparing',
        startedAt: matchingActivity && matchingActivity.startedAt ? matchingActivity.startedAt : wildcardDirector.activityStartedAt,
        jobId: jobId,
        jobStatus: ''
      });
    }

    if (String(job.status || '') === 'queued' && String(queue.activeJobId || '') !== jobId) {
      return {
        active: true,
        phase: 'queued',
        model: job.modelId || '',
        operation: job.operation || '',
        startedAt: job.createdAt,
        runtimeMode: activity && activity.runtimeMode,
        runtimeProvider: activity && activity.runtimeProvider,
        jobId: jobId,
        jobStatus: 'queued'
      };
    }

    return Object.assign({}, matchingActivity || {}, {
      active: true,
      phase: matchingActivity && matchingActivity.phase ? matchingActivity.phase : 'preparing',
      startedAt: matchingActivity && matchingActivity.startedAt ? matchingActivity.startedAt : (job.startedAt || job.createdAt),
      jobId: jobId,
      jobStatus: String(job.status || '')
    });
  }

  function wildcardDirectorRequestDiagnosticLabel(request) {
    request = request && typeof request === 'object' ? request : null;
    if (!request) return '';
    var count = Number(request.messageCount) || 0;
    var chars = Number(request.contentChars) || 0;
    return 'Prompt sent · ' + (count === 1 ? '1 msg' : String(count) + ' msgs') + ' · ' + chars.toLocaleString() + ' chars · Inspect';
  }

  function renderWildcardDirectorActivity(activity, system) {
    var card = el('test-generations-director-activity');
    var phase = el('test-generations-director-activity-phase');
    var detail = el('test-generations-director-activity-detail');
    var stop = el('test-generations-director-stop');
    var copy = el('test-generations-director-prompt-copy');
    if (!card || !phase || !detail || !stop || !copy) throw new Error('Test Generations Director activity markup is missing.');

    var phaseName = String(activity && activity.phase || '');
    var terminal = activity && ['complete', 'error', 'stopped'].indexOf(phaseName) !== -1;
    var visible = wildcardDirector.busy || (activity && activity.active) || terminal;
    card.classList.toggle('hidden', !visible);

    var jobId = String(activity && activity.jobId || wildcardDirector.jobId || '');
    var jobStatus = String(activity && activity.jobStatus || '');
    var canStop = !!jobId && ['completed', 'failed', 'cancelled', 'stopped', 'interrupted'].indexOf(jobStatus) === -1;
    stop.classList.toggle('hidden', !canStop);
    stop.disabled = jobStatus === 'stopping';
    stop.textContent = jobStatus === 'stopping' ? 'Stopping…' : 'Stop';
    var requestLabel = wildcardDirectorRequestDiagnosticLabel(wildcardDirector.requestDiagnostic);
    copy.classList.toggle('hidden', !requestLabel);
    copy.textContent = requestLabel;
    copy.title = requestLabel ? 'Copy the exact messages WebCap sent to the LLM' : '';
    if (!visible) return;

    updateWildcardDirectorTrend(activity, system);
    updateWildcardDirectorModelLoad(activity, String(activity && activity.runtimeMode || '') === 'remote' ? null : system);
    phase.textContent = wildcardDirectorPhaseLabel(activity && activity.phase);

    var parts = [];
    var startedAt = Number(activity && activity.startedAt) || wildcardDirector.activityStartedAt;
    if (startedAt) parts.push(String(Math.max(0, Math.round(Date.now() / 1000 - startedAt))) + 's elapsed');

    var isRemote = String(activity && activity.runtimeMode || '') === 'remote';
    if (isRemote) {
      var provider = String(activity && activity.runtimeProvider || '').trim();
      parts.push(provider === 'ollama' ? 'Remote Ollama' : 'Remote');
      var showRemoteModelTelemetry = phaseName !== 'queued';
      var remoteModelSizeBytes = showRemoteModelTelemetry ? Number(activity && activity.modelSizeBytes) : NaN;
      if (isFinite(remoteModelSizeBytes) && remoteModelSizeBytes > 0) {
        parts.push('Model ' + wildcardDirectorBytesGiB(remoteModelSizeBytes));
      }
      var remoteVramBytes = showRemoteModelTelemetry ? Number(activity && activity.remoteModelVramBytes) : NaN;
      if (isFinite(remoteVramBytes) && remoteVramBytes > 0) {
        parts.push('GPU-resident ' + wildcardDirectorBytesGiB(remoteVramBytes));
      }
      var remoteContextSize = showRemoteModelTelemetry ? Number(activity && activity.contextSize) : NaN;
      if (isFinite(remoteContextSize) && remoteContextSize > 0) {
        parts.push((remoteContextSize >= 1000 ? (remoteContextSize / 1000).toFixed(remoteContextSize < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k' : Math.round(remoteContextSize)) + ' ctx');
      }
    }

    var gpu = !isRemote && system && system.gpu;
    var primary = gpu && gpu.available && Array.isArray(gpu.gpus) ? gpu.gpus[0] : null;
    if (primary) {
      var utilization = Number(primary.utilization);
      if (isFinite(utilization)) parts.push('GPU ' + Math.round(utilization) + '%');
      var memoryUsed = Number(primary.memoryUsed);
      var memoryTotal = Number(primary.memoryTotal);
      if (isFinite(memoryTotal) && memoryTotal > 0) {
        parts.push('VRAM ' + Math.round(memoryUsed / memoryTotal * 100) + '%');
      }
    }
    var ram = !isRemote && system && system.ram;
    if (ram && ram.available) {
      var ramUsed = Number(ram.used);
      var ramTotal = Number(ram.total);
      if (isFinite(ramTotal) && ramTotal > 0) parts.push('RAM ' + Math.round(ramUsed / ramTotal * 100) + '%');
    }
    detail.textContent = parts.join(' · ');
  }

  function refreshWildcardDirectorActivity() {
    if (!wildcardDirector.busy) return Promise.resolve();
    return Promise.all([
      wildcardRequestJson('/fs/director/activity'),
      wildcardRequestJson('/fs/system_status').catch(function () { return null; })
    ]).then(function (values) {
      observeTransientLlmActivity(values[0]);
      renderWildcardDirectorActivity(
        wildcardDirectorActivityForCurrentJob(values[0], values[0] && values[0].queue),
        values[1]
      );
    }).catch(function () {
      renderWildcardDirectorActivity({ phase: 'preparing', active: true }, null);
    }).then(function () {
      if (!wildcardDirector.busy) return;
      if (wildcardDirector.activityTimer) clearTimeout(wildcardDirector.activityTimer);
      wildcardDirector.activityTimer = setTimeout(refreshWildcardDirectorActivity, 2500);
    });
  }

  function startWildcardDirectorActivity() {
    wildcardDirector.activityStartedAt = Date.now() / 1000;
    wildcardDirector.activityHistory = [];
    wildcardDirector.requestDiagnostic = null;
    renderWildcardDirectorActivity({
      phase: 'preparing',
      active: true,
      startedAt: wildcardDirector.activityStartedAt
    }, null);
    refreshWildcardDirectorActivity();
  }

  function finishWildcardDirectorActivity() {
    if (wildcardDirector.activityTimer) clearTimeout(wildcardDirector.activityTimer);
    wildcardDirector.activityTimer = 0;
    renderWildcardDirectorActivity({ phase: 'complete', active: false, jobId: '', jobStatus: 'completed' }, null);
    setTimeout(function () {
      if (!wildcardDirector.busy) el('test-generations-director-activity').classList.add('hidden');
    }, 800);
  }

  function stopWildcardDirectorJob() {
    var button = el('test-generations-director-stop');
    var jobId = String(wildcardDirector.jobId || '');
    if (!button || !jobId || button.disabled) return;
    button.disabled = true;
    button.textContent = 'Stopping…';
    resetLlmExecution().then(function () {
      return refreshWildcardDirectorActivity();
    }).catch(function (err) {
      button.disabled = false;
      button.textContent = 'Stop';
      showError(err);
    });
  }

  function waitForWildcardJob(job) {
    if (!job || !job.jobId) throw new Error('Wildcard analysis did not return a queued job.');
    trackTransientLlmJob(job);
    function poll(current) {
      var status = String(current.status || '');
      if (status === 'completed') {
        reportTransientLlmTiming(current);
        return Promise.resolve(current.result || {});
      }
      if (['failed', 'cancelled', 'stopped', 'interrupted'].indexOf(status) !== -1) {
        reportTransientLlmTiming(current);
        var err = new Error(current.error || ('Wildcard analysis ' + status + '.'));
        err.jobStatus = status;
        throw err;
      }
      return new Promise(function (resolve) { setTimeout(resolve, status === 'queued' ? 3000 : 1500); }).then(function () {
        return wildcardRequestJson('/fs/director/job?job=' + encodeURIComponent(current.jobId) + '&consume=1');
      }).then(function (payload) {
        if (!payload.job) throw new Error('Wildcard analysis job response is missing its job.');
        trackTransientLlmJob(payload.job);
        return poll(payload.job);
      });
    }
    return poll(job);
  }

  function testPlanningVocabulary() {
    return checklistItems.map(function (group) {
      return {
        group: String(group || ''),
        alias: getRequirementGroupAlias(group),
        terms: getChecklistKeywordTermsForRequirement(group)
      };
    }).filter(function (entry) { return !!entry.group; });
  }

  function wildcardScope() {
    return {
      folder: owningSetFolder(launchFolder || (state && state.folder) || ''),
      jobId: wildcardRunId(),
      focus: String(el('test-generations-wildcard-focus').value || '').trim()
    };
  }

  function openWildcardTaskConversation() {
    var scopeKey = JSON.stringify(wildcardScope());
    if (wildcardDirector.scopeKey !== scopeKey) {
      wildcardDirector.scopeKey = scopeKey;
      wildcardDirector.contextKey = scopeKey + ':' + (++wildcardDirector.contextSequence);
      wildcardDirector.snapshot = null;
    }
    window.openAssistant({mode:'wildcard-builder', contextKey:wildcardDirector.contextKey});
  }

  function captureWildcardContext() {
    if (wildcardDirector.snapshot) return Promise.resolve(wildcardDirector.snapshot);
    var scope = wildcardScope(), key = wildcardDirector.contextKey;
    return wildcardPostJson('/fs/test_generations/wildcard', Object.assign({
      action:'context', vocabulary:testPlanningVocabulary()
    }, scope)).then(function (payload) {
      if (wildcardDirector.contextKey !== key || JSON.stringify(wildcardScope()) !== JSON.stringify(scope))
        throw new Error('Wildcard evidence scope changed during capture.');
      if (!String(payload.snapshot || '').trim()) throw new Error('Wildcard evidence was not returned.');
      wildcardDirector.snapshot = payload;
      if (payload.warning) reportConsoleWarning('Test Generations', payload.warning);
      window.refreshAssistantModes();
      return payload;
    });
  }

  function runWildcardTask(request, author) {
    var scopeKey = wildcardDirector.contextKey;
    var draft = String(el('test-generations-wildcard-output').value || '');
    wildcardDirector.stopRequested = false;
    return captureWildcardContext().then(function (snapshot) {
      if (wildcardDirector.stopRequested) {
        var stopped = new Error('Wildcard request stopped.');
        stopped.jobStatus = 'stopped';
        throw stopped;
      }
      if (author) return wildcardPostJson('/fs/test_generations/wildcard', {
        action:'author', directorModel:request.modelId, snapshot:snapshot.snapshot,
        messages:request.messages, currentWildcard:draft
      });
      return wildcardPostJson('/fs/director/chat', {
        model:request.modelId, messages:[
          {role:'system',content:'Help the user design a wildcard prompt. Discuss the captured Set evidence and the editable working prompt concisely. Propose specific variations or refinements. The Generate/Revise Draft action authors the editable result.'},
          {role:'user',content:snapshot.snapshot+'\n\nCurrent editable wildcard: '+draft}
        ].concat(request.messages)
      });
    }).then(function (payload) {
      wildcardDirector.jobId = String(payload.job && payload.job.jobId || '');
      wildcardDirector.requestDiagnostic = payload.job && payload.job.request || null;
      if (request.onJob) request.onJob(payload.job);
      if (wildcardDirector.stopRequested && wildcardDirector.jobId)
        return resetLlmExecution().then(function () { return waitForWildcardJob(payload.job); });
      return waitForWildcardJob(payload.job);
    }).then(function (result) {
      if (wildcardDirector.contextKey !== scopeKey) throw new Error('Wildcard evidence scope changed while the model was working.');
      if (!author) return {text:String(result.text || '')};
      var analysis = result.analysis;
      if (!analysis || !String(analysis.wildcard || '').trim()) throw new Error('Wildcard authoring returned no draft.');
      wildcardDirector.analysis = analysis;
      renderWildcardAnalysis(analysis);
      el('test-generations-wildcard-modal-status').textContent = 'Draft ready. Edit, preview combinations or discuss another refinement.';
      return {text:'I updated the working wildcard draft. You can inspect its dimensions and preview combinations.'};
    }).finally(function () {
      wildcardDirector.jobId = '';
    });
  }

  function generateWildcardFromSet() {
    return window.runTaskConversationWrite('wildcard-builder');
  }

  window.registerAssistantMode({
    id:'wildcard-builder', label:'Wildcard Builder', taskModal:true,
    description:'Design and refine a wildcard prompt from captured Set evidence.',
    emptyTitle:'Design your wildcard',
    emptyDescription:'Discuss the variations you want, or generate a working draft.',
    placeholder:'What should vary, stay stable or change?',
    writeInstruction:'Author or refine the working wildcard using the Set evidence and our discussion.',
    available:function () { return !!wildcardDirector.contextKey; },
    resultPanel:function () { return el('test-generations-wildcard-result'); },
    onModalClose:function () { wildcardDirector.modalOpen = false; },
    contextSnapshot:function () {
      var snapshot = wildcardDirector.snapshot;
      return {title:'Set captions and variables',
        summary:snapshot ? snapshot.captionCount+' captions · '+String(snapshot.sourceScope || '').replace('_',' ') : 'Scope selected; evidence is captured on the first message or draft request.',
        prompt:snapshot ? snapshot.snapshot : '',
        status:snapshot && snapshot.warning ? snapshot.warning : 'The captured evidence stays fixed for this conversation. Changing scope starts a new exchange.'};
    },
    execute:function (request) { return runWildcardTask(request,false); },
    write:function (request) { return runWildcardTask(request,true); },
    cancel:function () {
      wildcardDirector.stopRequested = true;
      return wildcardDirector.jobId ? resetLlmExecution() : Promise.resolve();
    },
    setBusy:function (busy, ready) {
      var changed = wildcardDirector.busy !== busy;
      wildcardDirector.busy = busy;
      wildcardDirector.taskModelReady = ready;
      el('test-generations-wildcard-run').disabled = busy;
      el('test-generations-wildcard-focus').disabled = busy;
      el('test-generations-wildcard-output').disabled = busy;
      el('test-generations-wildcard-regenerate').disabled = busy || !ready;
      if (changed) renderWildcardDimensions();
      if (busy) el('test-generations-wildcard-use-btn').disabled = true;
    }
  });

  function pane() { return el('test-generations-pane'); }

  function syncTestRailCollapseUi() {
    var body = el('test-generations-body');
    var toggle = el('test-generations-rail-toggle-btn');
    if (!body || !toggle) throw new Error('Test Generations requires its sidebar collapse controls.');
    var collapsed = body.classList.contains('test-generations-rail-collapsed');
    toggle.textContent = collapsed ? '>' : '<';
    toggle.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    toggle.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    toggle.setAttribute('aria-pressed', collapsed ? 'true' : 'false');
  }

  function toggleTestRailCollapsed() {
    var body = el('test-generations-body');
    if (!body) throw new Error('Test Generations requires its sidebar container.');
    body.classList.toggle('test-generations-rail-collapsed');
    syncTestRailCollapseUi();
  }

  function currentTestModelId() {
    if (typeof window.getWorkingModelProfileId !== 'function') {
      if (!missingWorkingModelContextReported) {
        missingWorkingModelContextReported = true;
        console.error('[Test Generations] Shared working model context is unavailable; Test Generations is disabled until it loads.');
      }
      return '';
    }
    return String(window.getWorkingModelProfileId() || '');
  }

  // The Set template is shared by Tests and both Campaign forms, never by their results.
  window.testGenerationsReceiveSetPrompt = function(folder, modelId, prompt) {
    if (String(owningSetFolder(launchFolder || (state && state.folder) || '')) !== String(folder || '') ||
        currentTestModelId() !== String(modelId || '')) return;
    var target = el('test-generations-prompt');
    if (!target) return;
    target.value = String(prompt == null ? '' : prompt);
    syncVariationGroups();
    if (wildcardIntent && wildcardIntent.prompt !== target.value) wildcardIntent = null;
  };
  function saveTestWorkspacePrompt(prompt) {
    var modelId = currentTestModelId();
    var folder = String(owningSetFolder(launchFolder || (state && state.folder) || ''));
    if (!modelId || !folder) return;
    var value = String(prompt == null ? '' : prompt);
    window.testGenerationsReceiveSetPrompt(folder, modelId, value);
    window.epochFinderReceiveSetPrompt(folder, modelId, value);
    // A new Set/model must not cancel an authored prompt still awaiting its save.
    var scope=folder+'|'+modelId;
    if(!debouncedWorkspacePromptSaves[scope])
      debouncedWorkspacePromptSaves[scope]=debounceCreate(500);
    debouncedWorkspacePromptSaves[scope](function () {
      // Keep the latest authored value from being overwritten by a slower prior save.
      var previous=pendingWorkspacePromptWrites[scope] || Promise.resolve();
      var save=previous.catch(function(){}).then(function(){
        return requestForFolder(folder, 'test_save_workspace_prompt', {
          modelId: modelId,
          prompt: value
        });
      });
      pendingWorkspacePromptWrites[scope]=save;
      save.catch(showError).finally(function(){
        if(pendingWorkspacePromptWrites[scope]===save)
          delete pendingWorkspacePromptWrites[scope];
      });
    });
  }

  // One shared debounced writer for Tests and both Campaign form editors.
  window.testGenerationsSaveSharedSetPrompt = saveTestWorkspacePrompt;
  window.testGenerationsCurrentSetPrompt = function(folder,modelId) {
    if(prepared===null || preparedContext!==String(folder||'')+'|'+String(modelId||''))return null;
    var node=el('test-generations-prompt');
    return node ? node.value : null;
  };


  function savedTestModelState() {
    var modelId = currentTestModelId();
    var byModel = state && state.testGenerationByModel && typeof state.testGenerationByModel === 'object'
      ? state.testGenerationByModel
      : {};
    var saved = byModel[modelId];
    if (saved && typeof saved === 'object') {
      return {
        settings: saved.settings && typeof saved.settings === 'object'
          ? saved.settings
          : {},
        wildcardIntent: saved.wildcardIntent || null
      };
    }
    var model = supportedTestModels[modelId] || {};
    if (model.default === true) {
      return {
        settings: state && state.testGenerationSettings && typeof state.testGenerationSettings === 'object'
          ? state.testGenerationSettings
          : {}
      };
    }
    return { settings: {} };
  }

  function currentPersistedSettings() {
    return {
      aspectRatio: String(el('test-generations-aspect') && el('test-generations-aspect').value || '').trim(),
      megapixels: Number(el('test-generations-megapixels') && el('test-generations-megapixels').value || 0),
      duration: Number(el('test-generations-duration') && el('test-generations-duration').value || 0),
      samplingMode: String(el('test-generations-sampling-mode').value || 'classic'),
      dimensions: String(el('test-generations-dimensions') && el('test-generations-dimensions').value || ''),
      defaultStrength: defaultCandidateStrength,
      sweepWeights: sweepWeights,
      repeat: Number(el('test-generations-inline-count').value || 1),
      autoVl: !!el('test-generations-inline-auto-vl').checked,
      candidateStrengths: candidateStrengths && typeof candidateStrengths === 'object'
        ? Object.assign({}, candidateStrengths)
        : {},
      selectedFiles: selectedCandidateFiles(),
      includeBase: !el('test-generations-base-include') || el('test-generations-base-include').checked
    };
  }

  function captureTestBenchSave() {
    if (!state || String(state.folder || '') !== String(launchFolder || '')) return null;
    var modelId = currentTestModelId();
    var settings = currentPersistedSettings();
    if (!state.testGenerationByModel || typeof state.testGenerationByModel !== 'object') state.testGenerationByModel = {};
    var currentModel = supportedTestModels[modelId] || {};
    if (currentModel.default !== true) {
      Object.keys(supportedTestModels).some(function (supportedId) {
        var supported = supportedTestModels[supportedId] || {};
        if (supported.default !== true || state.testGenerationByModel[supportedId]) return false;
        state.testGenerationByModel[supportedId] = {
          settings: state.testGenerationSettings && typeof state.testGenerationSettings === 'object'
            ? JSON.parse(JSON.stringify(state.testGenerationSettings))
            : {}
        };
        return true;
      });
    }
    state.testGenerationByModel[modelId] = {
      settings: JSON.parse(JSON.stringify(settings)),
      wildcardIntent: wildcardIntent ? JSON.parse(JSON.stringify(wildcardIntent)) : null
    };
    if (currentModel.default === true) {
      state.testGenerationSettings = settings;
    }
    var capturedSave = captureCurrentFolderStateSave();
    if (!capturedSave) return null;
    capturedSave.snapshot.test_generation_settings = JSON.parse(JSON.stringify(state.testGenerationSettings));
    capturedSave.snapshot.test_generation_by_model = JSON.parse(JSON.stringify(state.testGenerationByModel));
    return capturedSave;
  }

  function saveTestBenchState() {
    var capturedSave = captureTestBenchSave();
    if (!capturedSave) return;
    debouncedTestBenchStateSave(function () {
      writeCapturedFolderState(capturedSave);
    });
  }

  function randomSeed() {
    var values = new Uint32Array(1);
    window.crypto.getRandomValues(values);
    return values[0];
  }

  function isOpen() {
    var node = pane();
    return !!(node && !node.classList.contains('hidden'));
  }

  function recentSetLabel(folder) {
    var parts = String(folder || '').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : String(folder || '');
  }

  function openTestBenchSet(folder, modelId) {
    var targetFolder = String(folder || '');
    if (!targetFolder) return;
    if (modelId) setWorkingModelProfileId(String(modelId));
    openTestBenchFolder(targetFolder);
  }

  function buildTestActivityContextActions() {
    var actions = [];
    var seen = {};
    var active = Array.isArray(testActivity.active) ? testActivity.active : [];
    var recent = Array.isArray(testActivity.recent) ? testActivity.recent : [];

    active.forEach(function (item) {
      var folder = String(item && item.folder || '');
      var modelId = String(item && item.modelId || '');
      var key = folder + '|' + modelId;
      if (!folder || seen[key]) return;
      seen[key] = true;
      var completed = Number(item.completed || 0);
      var total = Number(item.total || 0);
      actions.push({
        label: 'Running · ' + recentSetLabel(folder) + (total ? ' · ' + completed + ' / ' + total : ''),
        run: function () { openTestBenchSet(folder, modelId); }
      });
    });

    var recentActions = [];
    recent.some(function (item) {
      var folder = String(item && item.folder || '');
      var modelId = String(item && item.modelId || '');
      var key = folder + '|' + modelId;
      if (!folder || seen[key]) return false;
      seen[key] = true;
      var sessionCount = Number(item.sessionCount || 0);
      recentActions.push({
        label: recentSetLabel(folder) + (sessionCount ? ' · ' + sessionCount + ' session' + (sessionCount === 1 ? '' : 's') : ''),
        run: function () { openTestBenchSet(folder, modelId); }
      });
      return recentActions.length >= 5;
    });

    if (actions.length && recentActions.length) actions.push({ separator: true });
    return actions.concat(recentActions);
  }

  function recentPromptLabel(item) {
    var folder = String(item && item.folder || '');
    var session = String(item && item.session || '');
    return recentSetLabel(folder) + (session ? ' · ' + sessionLabel(session) : '');
  }

  function applyRecentPrompt(item) {
    var prompt = String(item && item.prompt || '');
    if (!prompt) throw new Error('Recent Test prompt is empty.');
    var field = el('test-generations-prompt');
    field.value = prompt;
    saveTestWorkspacePrompt(prompt);
    saveTestBenchState();
    field.focus();
  }

  function openRecentPromptsMenu(button) {
    var prompts = Array.isArray(testActivity.recentPrompts) ? testActivity.recentPrompts : [];
    if (!prompts.length) {
      setStatus('No recent Test prompts yet.');
      return;
    }
    var rect = button.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, prompts.map(function (item) {
      return {
        label: recentPromptLabel(item),
        run: function () { applyRecentPrompt(item); }
      };
    }));
  }

  function syncActivityButton(payload) {
    testActivity = payload || {};
    var activityButton = el('activity-test-btn');
    if (!activityButton) return;
    var active = Array.isArray(testActivity.active) && testActivity.active.length ? testActivity.active[0] : null;
    activityButton.classList.remove('hidden');
    activityButton.classList.toggle('test-running', !!active);
    activityButton.classList.toggle('active', isOpen());
    setShellTestingActive(!!active);
    activityButton.setAttribute('aria-pressed', isOpen() ? 'true' : 'false');
    if (active) {
      var completed = Number(active.completed || 0);
      var total = Number(active.total || 0);
      activityButton.title = 'Evaluation · ' + String(active.status || 'running') + ' · ' + completed + ' / ' + total + ' · Right-click for Test Sets';
    } else {
      activityButton.title = 'Evaluation · Right-click for recent Test Sets';
    }
    if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
    if (typeof window.syncShellLocationRoute === 'function') window.syncShellLocationRoute();
  }

  function refreshActivityButton() {
    lastActivityRefreshAt = Date.now();
    var folder = String(state && state.folder || '');
    var url = '/fs/test_generations/activity' + (folder ? ('?folder=' + encodeURIComponent(folder)) : '');
    return fetch(url).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) throw new Error(payload && payload.error ? payload.error : 'Could not read Test Bench activity.');
        syncActivityButton(payload);
        return payload;
      });
    }).catch(function () {
      return null;
    });
  }

  function refreshActivityButtonIfDue(intervalMs) {
    if ((Date.now() - lastActivityRefreshAt) < Number(intervalMs || 0)) return Promise.resolve(testActivity);
    return refreshActivityButton();
  }

  function prepareTestBenchSetSwitch(folder) {
    if (reviewDialogOpen()) el('test-generations-review').close();
    var targetFolder = String(folder || '').replace(/^[/\\]+|[/\\]+$/g, '');
    if (!targetFolder) throw new Error('Test Generations Set switching requires a Set folder.');
    pendingActivityFolder = targetFolder;
  }

  function openTestBenchFolder(folder) {
    var targetFolder = String(folder || '');
    if (!targetFolder) return;
    if (String(state && state.folder || '') === targetFolder && state.folderStateWritable) {
      openPane();
      return;
    }
    pendingActivityFolder = targetFolder;
    if (typeof window.setApplicationSetContext !== 'function') throw new Error('Application Set switching is unavailable.');
    window.setApplicationSetContext(targetFolder);
  }

  function openTestBenchForSetFolder(folder) {
    openTestBenchFolder(folder);
  }

  function openTestBenchActivity(target) {
    target = target && typeof target === 'object' ? target : {};
    if (target.sessionId) pendingActivitySession = String(target.sessionId || '');
    if (target.campaignId) pendingActivityCampaign = String(target.campaignId);
    if (target.folder || target.modelId) {
      openTestBenchSet(String(target.folder || ''), String(target.modelId || ''));
      return;
    }
    if (isOpen()) {
      if (pendingActivityCampaign) {
        window.epochFinderInspectCampaign(pendingActivityCampaign); pendingActivityCampaign = '';
      }
      if (pendingActivitySession) {
        var session = pendingActivitySession;
        pendingActivitySession = '';
        openSession(session);
      }
      return;
    }
    openPane();
  }

  function openTestBenchActivityMenu(event) {
    if (event) event.preventDefault();
    var actions = buildTestActivityContextActions();
    if (!actions.length) return;
    showContextMenu(event.clientX, event.clientY, actions);
  }

  function testGenerationsFolderLoaded() {
    syncLaunchVisibility();
    refreshActivityButton();
    if (!isOpen() && !pendingActivityFolder) return;
    if (pendingActivityFolder && String(state && state.folder || '') !== String(pendingActivityFolder)) return;
    pendingActivityFolder = '';
    openPane();
  }

  function isTestModelSupported() {
    return supportedTestModelIds.indexOf(currentTestModelId()) !== -1;
  }

  function refreshSupportedTestModels() {
    return fetch('/fs/test_generations/models').then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Could not read supported Test models.');
        }
        supportedTestModels = {};
        supportedTestModelIds = Array.isArray(payload.models)
          ? payload.models.map(function (item) {
              var id = String(item && item.id || '');
              if (id) supportedTestModels[id] = item;
              return id;
            }).filter(Boolean)
          : [];
        testModelsLoaded = true;
        syncLaunchVisibility();
        syncActiveRunControls(currentStatus);
        return payload;
      });
    }).catch(function (err) {
      testModelsLoaded = true;
      supportedTestModelIds = [];
      supportedTestModels = {};
      syncLaunchVisibility();
      throw err;
    });
  }

  function syncLaunchVisibility() {
    var button = el('test-generations-open-btn');
    if (!button) return;
    var hasFolder = !!(state && state.folder);
    var supported = isTestModelSupported();
    button.classList.toggle('hidden', !hasFolder);
    button.disabled = hasFolder && (!testModelsLoaded || !supported);
    button.textContent = !testModelsLoaded ? 'Loading Evaluation…' : (supported ? 'Open Evaluation' : 'Testing unavailable');
    button.title = supported
      ? 'Compare staged training candidates with frozen generation settings.'
      : 'Test Generations is not available for the selected Base Model.';
  }

  function candidateRunLabel(run, index) {
    var name = String(run && run.runName || '').trim();
    var sequence = String(run && run.runSequence || '').trim();
    if (name && sequence) return name + ' · Run ' + sequence;
    if (name) return name;
    if (sequence) return 'Run ' + sequence;
    return 'Run ' + String(index + 1);
  }

  function openCandidatesForRun(run) {
    if (!run || !run.jobId || !run.folder) throw new Error('Training candidate run provenance is incomplete.');
    if (typeof openTrainingCandidates !== 'function') throw new Error('Training Candidates is unavailable.');
    openTrainingCandidates({ id: String(run.jobId), folder: String(run.folder) }, {
      onClose: function () {
        refreshStagedFilesAfterCandidates().catch(showError);
      }
    });
  }

  function syncCandidatesButton(payload) {
    var button = el('test-generations-candidates-btn');
    if (!button) return;
    var runs = payload && Array.isArray(payload.candidateRuns)
      ? payload.candidateRuns.filter(function (run) { return run && run.jobId && run.folder; })
      : [];
    button.classList.toggle('hidden', !runs.length);
    button.textContent = 'Training Runs';
    button.title = runs.length > 1
      ? 'Choose which training run to open'
      : 'Open the training candidates for this Set';
  }

  function openCandidateRunMenu(button) {
    var runs = prepared && Array.isArray(prepared.candidateRuns)
      ? prepared.candidateRuns.filter(function (run) { return run && run.jobId && run.folder; })
      : [];
    if (!runs.length) throw new Error('This Test source has no linked training candidate runs.');
    if (runs.length === 1) {
      openCandidatesForRun(runs[0]);
      return;
    }
    var rect = button.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 4, runs.map(function (run, index) {
      return {
        label: candidateRunLabel(run, index),
        run: function () { openCandidatesForRun(run); }
      };
    }));
  }

  function refreshStagedFilesAfterCandidates() {
    var generation = openGeneration;
    return request('test_prepare', { modelId: currentTestModelId() }).then(function (payload) {
      if (generation !== openGeneration || !isOpen()) return;
      prepared = payload;
      renderStagedFiles(payload);
      syncCandidatesButton(payload);
      syncActiveRunControls(currentStatus);
    });
  }

  function stagedFileParts(fileName) {
    var name = String(fileName || '');
    var match = name.match(/^(.*)__epoch(\d+)\.safetensors$/i);
    return match
      ? { label: 'Epoch ' + match[2], detail: match[1], fileName: name }
      : { label: name, detail: '', fileName: name };
  }

  function sessionLabel(sessionName) {
    var name = String(sessionName || '');
    var match = name.match(/^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})(?:-|$)/i);
    return match ? match[1] + ' · ' + match[2] + ':' + match[3] : name;
  }

  function syncSessionSelection() {
    var host = el('test-generations-sessions-list');
    if (!host) return;
    Array.prototype.forEach.call(host.querySelectorAll('[data-session-name]'), function (row) {
      row.classList.toggle('is-active', String(row.dataset.sessionName || '') === String(currentSession || ''));
    });
  }

  function selectedCandidateFiles() {
    if (!(selectedCandidates instanceof Set)) return [];
    return Array.from(selectedCandidates);
  }

  // Read-only bridge: campaigns consume the same selected Test candidates,
  // not a second persisted selection or a second source of file membership.
  window.getTestGenerationSelectedCandidateFiles = function (folder, modelId) {
    if (String(folder || '') !== String(launchFolder || '') ||
        !prepared || String(prepared.modelId || '') !== String(modelId || '')) return [];
    return selectedCandidateFiles().filter(function (name) {
      return Array.isArray(prepared.files) && prepared.files.includes(name);
    });
  };

  function syncCandidateMasterSelect(files) {
    var master = el('test-generations-master-select');
    if (!master) return;
    var available = Array.isArray(files) ? files : [];
    var selectedCount = available.reduce(function (count, fileName) {
      return count + (selectedCandidates instanceof Set && selectedCandidates.has(String(fileName || '')) ? 1 : 0);
    }, 0);
    master.disabled = !available.length;
    master.checked = !!available.length && selectedCount === available.length;
    master.indeterminate = selectedCount > 0 && selectedCount < available.length;
  }

  function syncStagedSummary(payload) {
    var count = Number(payload && payload.count || 0);
    var countEl = el('test-generations-files-count');
    if (countEl) countEl.textContent = String(count);
  }

  // Sort existing candidate rows only; their checkboxes, weight inputs, and actions stay alive.
  // Original order is always the server's staged file order, not the current DOM order.
  function sortStagedCandidateRows() {
    if (!prepared) return;
    var host = el('test-generations-files');
    var rows = Array.prototype.slice.call(host.querySelectorAll('[data-staged-file]'));
    if (rows.length < 2) return;
    var original = new Map(prepared.files.map(function (file, index) { return [file, index]; }));
    var scores = candidateSort === 'rating' ? (prepared.candidateScores || {})
      : candidateSort === 'vl' ? (prepared.candidateVisionScores || {}) : {};
    var ordered = rows.slice().sort(function (a, b) {
      var fileA = String(a.dataset.stagedFile || '');
      var fileB = String(b.dataset.stagedFile || '');
      var scoreA = scores[fileA];
      var scoreB = scores[fileB];
      if (candidateSort === 'rating') {
        var countA = Number(scoreA && scoreA.count || 0);
        var countB = Number(scoreB && scoreB.count || 0);
        if (!countA || !countB) {
          if (countA !== countB) return countB - countA;
        } else {
          var ratingDifference = Number(scoreB.average) - Number(scoreA.average);
          if (ratingDifference) return ratingDifference;
          if (countA !== countB) return countB - countA;
        }
      } else if (candidateSort === 'vl') {
        var totalA = Number(scoreA && scoreA.count || 0);
        var totalB = Number(scoreB && scoreB.count || 0);
        if (!totalA || !totalB) {
          if (totalA !== totalB) return totalB - totalA;
        } else {
          var agreementDifference = scoreB.matches / totalB - scoreA.matches / totalA;
          if (agreementDifference) return agreementDifference;
          if (totalA !== totalB) return totalB - totalA;
        }
      }
      return original.get(fileA) - original.get(fileB);
    });
    if (rows.every(function (row, index) { return row === ordered[index]; })) return;
    var next = null;
    for (var i = ordered.length - 1; i >= 0; i -= 1) {
      if (ordered[i].nextSibling !== next) host.insertBefore(ordered[i], next);
      next = ordered[i];
    }
  }

  function syncStagedCandidateScores(scores) {
    var host = el('test-generations-files');
    if (!host) return;
    Array.prototype.forEach.call(host.querySelectorAll('[data-staged-file]'), function (row) {
      var fileName = String(row.dataset.stagedFile || '');
      var score = scores && scores[fileName];
      var count = Number(score && score.count || 0);
      var detail = row.querySelector('[data-candidate-detail]');
      if (!detail) throw new Error('Test candidate detail is missing.');
      var text = count ? '★ ' + Number(score.average || 0).toFixed(1) : '';
      var title = (count ? count + ' rating' + (count === 1 ? '' : 's') + ' · ' : '') + 'Right-click for score options';
      if (detail.textContent !== text) detail.textContent = text;
      if (detail.title !== title) detail.title = title;
      detail.classList.toggle('hidden', !count);
    });
    sortStagedCandidateRows();
  }

  function parseSweepWeights(value) {
    var parts = String(value || '').split(',').map(function (part) { return part.trim(); });
    if (!parts.length || parts.some(function (part) { return !part; })) throw new Error('Enter comma-separated sweep weights.');
    var weights = parts.map(function (part) { return Number(part); });
    if (weights.some(function (weight) { return !isFinite(weight) || weight < -2 || weight > 2; })) {
      throw new Error('Sweep weights must be between -2 and 2.');
    }
    if (new Set(weights).size !== weights.length) throw new Error('Sweep weights must be unique.');
    return weights.sort(function (a, b) { return a - b; });
  }

  function syncSweepControls() {
    var normal = el('test-generations-normal-mode');
    var sweep = el('test-generations-sweep-mode');
    normal.classList.toggle('active', !sweepMode);
    normal.setAttribute('aria-pressed', sweepMode ? 'false' : 'true');
    sweep.classList.toggle('active', sweepMode);
    sweep.setAttribute('aria-pressed', sweepMode ? 'true' : 'false');
    el('test-generations-sweep-field').classList.toggle('hidden', !sweepMode);
    var count = el('test-generations-sweep-count');
    count.classList.toggle('hidden', !sweepMode);
    if (!sweepMode) return;
    try {
      var countValue = parseSweepWeights(sweepWeights).length * selectedCandidateFiles().length;
      count.textContent = String(countValue) + ' generations' +
        (el('test-generations-base-include') && el('test-generations-base-include').checked ? ' + Base' : '');
    } catch (err) {
      count.textContent = err.message;
    }
  }

  function closeTestCandidateScoreMenus(event) {
    document.querySelectorAll('.test-generations-score-menu[open]').forEach(function (menu) {
      if (!menu.contains(event.target)) menu.open = false;
    });
  }

  function syncCheckpointRating(metrics, checkpointRating) {
    var combined = metrics.querySelector('[data-checkpoint-rating]');
    if (!checkpointRating || checkpointRating.candidates.length <= 1) {
      if (combined) combined.remove();
      return;
    }
    if (!combined) {
      combined = document.createElement('span');
      combined.dataset.checkpointRating = '1';
      metrics.appendChild(combined);
    }
    var text = 'Checkpoint ★ ' + Number(checkpointRating.average).toFixed(1) +
      ' (' + checkpointRating.ratingCount + ')';
    if (combined.textContent !== text) combined.textContent = text;
    combined.title = 'Human ratings across ' + checkpointRating.candidates.length +
      ' staged copies of the same source run and epoch; not an automated score.';
  }

  function renderStagedFiles(payload) {
    var count = Number(payload && payload.count || 0);
    var files = payload && Array.isArray(payload.files) ? payload.files : [];
    var scores = payload && payload.candidateScores && typeof payload.candidateScores === 'object'
      ? payload.candidateScores
      : {};
    var candidateMetadata = payload && payload.candidateMetadata && typeof payload.candidateMetadata === 'object'
      ? payload.candidateMetadata
      : {};
    var checkpointRatings = payload && Array.isArray(payload.checkpointHumanRatings) ? payload.checkpointHumanRatings : [];
    if (!(selectedCandidates instanceof Set)) {
      var savedSettings = savedTestModelState().settings;
      var savedSelection = state
        && String(state.folder || '') === String(launchFolder || '')
        && Array.isArray(savedSettings.selectedFiles)
          ? savedSettings.selectedFiles
          : null;
      selectedCandidates = new Set(savedSelection === null ? files : savedSelection);
    }
    Array.from(selectedCandidates).forEach(function (fileName) {
      if (files.indexOf(fileName) === -1) selectedCandidates.delete(fileName);
    });
    if (!candidateStrengths || typeof candidateStrengths !== 'object') {
      var savedSettings = savedTestModelState().settings;
      sweepWeights = typeof savedSettings.sweepWeights === 'string' ? savedSettings.sweepWeights : sweepWeights;
      el('test-generations-sweep-weights').value = sweepWeights;
      var modelDefaultStrength = Number(payload && payload.defaultStrength);
      if (!isFinite(modelDefaultStrength)) modelDefaultStrength = 1;
      var savedDefault = savedSettings.defaultStrength;
      var hasSavedDefault = savedDefault !== null && savedDefault !== undefined && String(savedDefault).trim() !== '';
      var parsedDefault = Number(savedDefault);
      defaultCandidateStrength = hasSavedDefault && isFinite(parsedDefault) && parsedDefault >= -2 && parsedDefault <= 2
        ? parsedDefault
        : modelDefaultStrength;
      candidateStrengths = Object.create(null);
      var savedStrengths = savedSettings.candidateStrengths && typeof savedSettings.candidateStrengths === 'object'
        ? savedSettings.candidateStrengths
        : {};
      files.forEach(function (fileName) {
        var rawStrength = savedStrengths[fileName];
        if (rawStrength === null || rawStrength === undefined || String(rawStrength).trim() === '') return;
        var savedStrength = Number(rawStrength);
        if (!isFinite(savedStrength) || savedStrength < -2 || savedStrength > 2) return;
        // Older settings populated every candidate; only differences from the model default are overrides.
        if (!hasSavedDefault && savedStrength === defaultCandidateStrength) return;
        candidateStrengths[fileName] = savedStrength;
      });
    }
    Object.keys(candidateStrengths).forEach(function (fileName) {
      if (files.indexOf(fileName) === -1) delete candidateStrengths[fileName];
    });
    var host = el('test-generations-files');
    syncStagedSummary(payload);
    if (!host) return;
    var existingRows = new Map(Array.from(host.querySelectorAll('[data-staged-file]')).map(function (row) {
      return [row.dataset.stagedFile, row];
    }));
    existingRows.forEach(function (row, file) {
      if (files.indexOf(file) === -1) {
        row.remove();
        existingRows.delete(file);
      }
    });
    var empty = host.querySelector('.test-generations-library-empty');
    if (files.length && empty) empty.remove();

    if (!host.querySelector('.test-generations-base-row')) {
      var baseRow = document.createElement('div');
      baseRow.className = 'test-generations-staged-row test-generations-base-row';
      baseRow.title = 'Include a Base rendition for comparison in the next Test run';

      var baseInclude = document.createElement('input');
      var savedSettings = savedTestModelState().settings;
      var includeBase = !(state
        && String(state.folder || '') === String(launchFolder || '')
        && savedSettings.includeBase === false);
      baseInclude.type = 'checkbox';
      baseInclude.id = 'test-generations-base-include';
      baseInclude.className = 'test-generations-candidate-checkbox';
      baseInclude.checked = includeBase;
      baseInclude.title = 'Include the Base rendition in the next Test run';
      baseInclude.setAttribute('aria-label', 'Include Base rendition in next Test run');
      baseInclude.addEventListener('change', function () {
        syncSweepControls();
        saveTestBenchState();
        syncMatrixCandidateSelection();
      });

      var baseCopy = document.createElement('div');
      baseCopy.className = 'test-generations-staged-copy';
      var baseName = document.createElement('strong');
      baseName.textContent = 'Base';
      var baseDetail = document.createElement('span');
      baseDetail.textContent = 'Reference comparison';
      baseCopy.appendChild(baseName);
      baseCopy.appendChild(baseDetail);

      var defaultWeightLabel = document.createElement('label');
      defaultWeightLabel.className = 'test-generations-default-strength-label';
      defaultWeightLabel.textContent = 'Default weight';
      var defaultWeight = document.createElement('input');
      defaultWeight.id = 'test-generations-default-strength';
      defaultWeight.type = 'number';
      defaultWeight.className = 'test-generations-candidate-strength';
      defaultWeight.dataset.defaultCandidateStrength = '1';
      defaultWeight.min = '-2';
      defaultWeight.max = '2';
      defaultWeight.step = '0.05';
      defaultWeight.title = 'Used for LoRAs without a weight override';
      defaultWeight.setAttribute('aria-label', 'Default LoRA weight');
      defaultWeight.value = String(defaultCandidateStrength);
      defaultWeightLabel.appendChild(defaultWeight);

      baseRow.appendChild(baseInclude);
      baseRow.appendChild(baseCopy);
      baseRow.appendChild(defaultWeightLabel);
      host.prepend(baseRow);
    }

    if (!files.length) {
      if (!empty) {
        var emptyCandidates = document.createElement('div');
        emptyCandidates.className = 'test-generations-library-empty';
        emptyCandidates.textContent = 'No staged candidates for this Set.';
        host.appendChild(emptyCandidates);
      }
      syncCandidateMasterSelect(files);
      syncSweepControls();
      syncGridCandidateSelection();
      return;
    }
    files.forEach(function (fileName) {
      var parts = stagedFileParts(fileName);
      var metadata = candidateMetadata[String(fileName || '')] || null;
      var checkpointRating = checkpointRatings.find(function (item) {
        return metadata && item.folder === metadata.folder &&
          item.sourceJobId === metadata.sourceJobId &&
          item.stage === metadata.stage && item.epoch === metadata.epoch;
      });
      var rowKey = JSON.stringify(metadata);
      var existing = existingRows.get(fileName);
      if (existing && existing.dataset.candidateRowKey === rowKey) {
        existing.querySelector('[data-candidate-select]').checked = selectedCandidates.has(fileName);
        syncCheckpointRating(existing.querySelector('.test-generations-staged-metrics'), checkpointRating);
        return;
      }
      var row = document.createElement('div');
      row.dataset.candidateRowKey = rowKey;
      row.className = 'test-generations-staged-row' + (metadata && metadata.selected ? ' is-selected' : '');
      row.dataset.stagedFile = String(fileName || '');
      row.title = parts.fileName;
      var include = document.createElement('input');
      include.type = 'checkbox';
      include.className = 'test-generations-candidate-checkbox';
      include.dataset.candidateSelect = String(fileName || '');
      include.checked = selectedCandidates.has(String(fileName || ''));
      include.title = 'Include this staged LoRA in the next Test run';
      include.setAttribute('aria-label', 'Include ' + String(fileName || 'candidate') + ' in next Test run');

      var copy = document.createElement('div');
      copy.className = 'test-generations-staged-copy';
      var name = document.createElement('strong');
      name.className = 'test-generations-staged-name';
      name.textContent = parts.label;
      if (metadata && metadata.selected) {
        var selectedMark = document.createElement('span');
        selectedMark.className = 'test-generations-selected-mark';
        selectedMark.title = 'Selected epoch';
        selectedMark.setAttribute('aria-label', 'Selected epoch');
        selectedMark.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="6" r="3.5"></circle><path d="M5.5 9l-1 5 3.5-2 3.5 2-1-5"></path></svg>';
        name.appendChild(selectedMark);
      }
      if (metadata && metadata.trainingVariant === 'Image Adapter') {
        var imageMark = document.createElement('span');
        imageMark.className = 'test-generations-image-adapter-mark';
        imageMark.title = 'Image Adapter training';
        imageMark.setAttribute('role', 'img');
        imageMark.setAttribute('aria-label', 'Image Adapter training');
        imageMark.innerHTML = trainingH3ImageModelIconHtml();
        name.appendChild(imageMark);
      }
      var heading = document.createElement('div');
      heading.className = 'test-generations-staged-heading';
      heading.appendChild(name);
      var profile = metadata && metadata.modelProfile && metadata.modelProfile.enrichment;
      if (profile) {
        var profileSummary = document.createElement('span');
        profileSummary.className = 'test-generations-staged-run';
        var description = String(profile.description || '').trim();
        var words = Array.isArray(profile.trainedWords) ? profile.trainedWords : [];
        profileSummary.textContent = description || (words.length ? 'Prompt terms: ' + words.join(', ') : 'Enriched model profile');
        profileSummary.title = [description, words.length ? 'Key phrases: ' + words.join(', ') : '',
          profile.guidance || ''].filter(Boolean).join('\n');
        heading.appendChild(profileSummary);
        if (words.length) {
          var insertTerms = document.createElement('button');
          insertTerms.type = 'button';
          insertTerms.className = 'review-captions-btn';
          insertTerms.textContent = 'Insert phrases';
          insertTerms.title = 'Insert this LoRA\'s key phrases into the Test prompt; never changes the prompt automatically';
          insertTerms.addEventListener('click', function () {
            var promptField = el('test-generations-prompt');
            var text = words.join(', ');
            var start = promptField.selectionStart;
            var end = promptField.selectionEnd;
            var prefix = promptField.value.slice(0, start);
            var suffix = promptField.value.slice(end);
            var separator = prefix.trim() && !/[\s,]$/.test(prefix) ? ', ' : '';
            promptField.value = prefix + separator + text + suffix;
            promptField.dispatchEvent(new Event('input', {bubbles: true}));
            promptField.focus();
            promptField.setSelectionRange((prefix + separator + text).length, (prefix + separator + text).length);
          });
          heading.appendChild(insertTerms);
        }
        var groups = profile.promptOptions || {};
        if (Object.keys(groups).some(function (key) { return Array.isArray(groups[key]) && groups[key].length > 1; })) {
          var insertOptions = document.createElement('button');
          insertOptions.type = 'button';
          insertOptions.className = 'review-captions-btn';
          insertOptions.textContent = 'Insert options';
          insertOptions.title = 'Insert structured LoRA options as editable wildcard prompt fragments';
          insertOptions.addEventListener('click', function () {
            var fragments;
            try {
              fragments = Object.keys(groups).map(function (key) {
                var values = groups[key];
                if (!Array.isArray(values) || values.length < 2) return '';
                if (values.some(function (value) { return /[{}|]/.test(value); })) {
                  throw new Error('Wildcard options contain syntax characters in ' + key);
                }
                return '{' + values.join('|') + '}';
              }).filter(Boolean);
            } catch (err) {
              if (typeof reportError === 'function') reportError(err);
              return;
            }
            var field = el('test-generations-prompt');
            var before = field.value.slice(0, field.selectionStart);
            var after = field.value.slice(field.selectionEnd);
            var text = (before.trim() && !/[\s,]$/.test(before) ? ', ' : '') + fragments.join(', ');
            var cursor = before.length + text.length;
            field.value = before + text + after;
            field.dispatchEvent(new Event('input', {bubbles: true}));
            field.focus();
            field.setSelectionRange(cursor, cursor);
          });
          heading.appendChild(insertOptions);
        }
      }
      if (parts.detail) {
        var runName = document.createElement('span');
        runName.className = 'test-generations-staged-run';
        runName.textContent = parts.detail;
        runName.title = parts.detail;
        heading.appendChild(runName);
      }
      var metrics = document.createElement('div');
      metrics.className = 'test-generations-staged-metrics';
      var detail = document.createElement('span');
      detail.dataset.candidateDetail = '1';
      var score = scores[String(fileName || '')];
      var scoreCount = Number(score && score.count || 0);
      detail.textContent = scoreCount ? '★ ' + Number(score.average || 0).toFixed(1) : '';
      detail.title = scoreCount ? scoreCount + ' rating' + (scoreCount === 1 ? '' : 's') : '';
      detail.classList.toggle('hidden', !scoreCount);
      metrics.appendChild(detail);
      var scoreMenu = document.createElement('details');
      scoreMenu.className = 'test-generations-score-menu';
      scoreMenu.style.cssText = 'position:relative;display:inline-flex;align-items:center;';
      var scoreMenuToggle = document.createElement('summary');
      scoreMenuToggle.textContent = '⋯';
      scoreMenuToggle.title = 'Score options';
      scoreMenuToggle.setAttribute('aria-label', 'Score options for ' + String(parts.label || fileName || 'candidate'));
      scoreMenuToggle.style.cssText = 'cursor:pointer;list-style:none;padding:0 4px;opacity:.65;';
      scoreMenu.appendChild(scoreMenuToggle);
      var reset = document.createElement('button');
      reset.type = 'button';
      reset.dataset.resetCandidateAssessments = String(fileName || '');
      reset.title = 'Clear saved assessment aggregates (existing Test sessions are unchanged)';
      reset.textContent = 'Reset scores…';
      reset.style.cssText = 'position:absolute;right:0;top:100%;z-index:10;white-space:nowrap;min-width:125px;';
      scoreMenu.appendChild(reset);
      metrics.appendChild(scoreMenu);
      detail.title = (detail.title ? detail.title + ' · ' : '') + 'Right-click for score options';
      detail.addEventListener('contextmenu', function (event) {
        event.preventDefault();
        document.querySelectorAll('.test-generations-score-menu[open]').forEach(function (menu) {
          if (menu !== scoreMenu) menu.open = false;
        });
        scoreMenu.open = true;
        scoreMenuToggle.focus();
      });
      // The pooled checkpoint rating is read-only; individual candidate ratings remain authoritative.
      syncCheckpointRating(metrics, checkpointRating);
      copy.appendChild(heading);
      copy.appendChild(metrics);

      var strength = document.createElement('input');
      strength.type = 'number';
      strength.className = 'test-generations-candidate-strength';
      strength.dataset.candidateStrength = String(fileName || '');
      strength.min = '-2';
      strength.max = '2';
      strength.step = '0.05';
      strength.title = 'Override weight (blank uses default)';
      strength.setAttribute('aria-label', 'Weight override for ' + String(parts.label || fileName || 'candidate') + ' (blank uses default)');
      strength.placeholder = String(defaultCandidateStrength);
      strength.value = Object.prototype.hasOwnProperty.call(candidateStrengths, fileName)
        ? String(candidateStrengths[fileName])
        : String(defaultCandidateStrength);

      var actions = document.createElement('div');
      actions.className = 'test-generations-staged-actions';
      if (metadata && metadata.folder && metadata.stage && Number(metadata.epoch) > 0) {
        if (metadata.selected) {
          var archive = document.createElement('button');
          archive.type = 'button';
          archive.className = 'training-btn test-generations-archive-candidate';
          archive.dataset.archiveCandidate = String(fileName || '');
          archive.title = 'Archive this training run';
          archive.setAttribute('aria-label', 'Archive training run for selected epoch ' + String(metadata.epoch));
          archive.textContent = 'Archive';
          actions.appendChild(archive);
        } else if (!metadata.saved && metadata.jobId) {
          var save = document.createElement('button');
          save.type = 'button';
          save.className = 'test-generations-save-candidate';
          save.dataset.saveCandidate = String(fileName || '');
          save.title = 'Save this epoch';
          save.setAttribute('aria-label', 'Save epoch ' + String(metadata.epoch));
          save.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5h9l2 2v9h-11z"></path><path d="M5 2.5v4h6v-4"></path><path d="M5 10h6v3.5H5z"></path></svg>';
          actions.appendChild(save);
        }
      }
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'test-generations-remove-candidate';
      remove.dataset.fileName = String(fileName || '');
      remove.title = 'Remove this Test candidate';
      remove.setAttribute('aria-label', 'Remove ' + String(fileName || 'candidate'));
      remove.textContent = '×';
      actions.appendChild(remove);
      row.appendChild(include);
      row.appendChild(copy);
      row.appendChild(strength);
      row.appendChild(actions);
      if (existing) existing.replaceWith(row);
      else host.appendChild(row);
    });
    syncCandidateMasterSelect(files);
    syncSweepControls();
    syncStagedCandidateScores(scores);
    syncTestVlCandidateRows();
    syncGridCandidateSelection();
  }

  function sessionStatusText(session) {
    var completed = Number(session && session.completed || 0);
    var total = Number(session && session.total || 0);
    var failed = Number(session && session.failed || 0);
    var queued = Number(session && session.queued || 0);
    var running = Number(session && session.running || 0);
    var status = String(session && session.status || '').trim();
    var label = status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown';
    var text = label + ' · ' + completed + ' / ' + total + ' complete' +
      (running ? ' · ' + running + ' running' : '') +
      (queued ? ' · ' + queued + ' queued' : '') +
      (failed ? ' · ' + failed + ' failed' : '');
    var startedAt = Number(session && (session.candidateStartedAt || session.startedAt) || 0);
    if (startedAt && session && (session.status === 'running' || session.status === 'stopping')) {
      text += ' · ' + formatElapsedMs(Date.now() - startedAt);
    }
    if (
      session &&
      currentStatus &&
      String(currentStatus.session || '') === String(session.session || '') &&
      (session.status === 'running' || session.status === 'stopping')
    ) {
      text += liveStatusDetails(currentStatus);
    }
    return text;
  }

  function syncVisibleSessionProgress(status) {
    var sessionName = String(status && status.session || '');
    var host = el('test-generations-sessions-list');
    if (!sessionName || !host) return;
    var rows = host.querySelectorAll('.test-generations-session-row[data-session-name]');
    Array.prototype.some.call(rows, function (row) {
      if (String(row.dataset.sessionName || '') !== sessionName) return false;
      var meta = row.querySelector('.test-generations-session-copy > span');
      var text = sessionStatusText(status);
      if (meta && meta.textContent !== text) meta.textContent = text;
      var progress = row.querySelector('.test-generations-session-progress');
      if (progress) {
        var completed = Number(status.completed || 0);
        var failed = Number(status.failed || 0);
        var total = Number(status.total || 0);
        var processed = Math.max(0, completed + failed);
        var percent = total > 0 ? Math.max(0, Math.min(100, processed / total * 100)) : 0;
        if (progress.getAttribute('aria-valuemax') !== String(total || 0)) progress.setAttribute('aria-valuemax', String(total || 0));
        if (progress.getAttribute('aria-valuenow') !== String(processed)) progress.setAttribute('aria-valuenow', String(processed));
        var fill = progress.querySelector('span');
        var width = percent.toFixed(1) + '%';
        if (fill && Number.parseFloat(fill.style.width) !== Number.parseFloat(width)) fill.style.width = width;
      }
      return true;
    });
  }

  function renderSessions(sessions, queuedJobs) {
    var items = Array.isArray(sessions) ? sessions : [];
    var queued = Array.isArray(queuedJobs) ? queuedJobs : [];
    var countEl = el('test-generations-sessions-count');
    var host = el('test-generations-sessions-list');
    var snapshot = JSON.stringify([items, queued]);
    if (host && host.dataset.sessionSnapshot === snapshot) return;
    if (host) host.dataset.sessionSnapshot = snapshot;
    if (countEl) countEl.textContent = String(items.length + queued.length);
    var clearBtn = el('test-generations-clear-queue-btn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !queued.length);
    var clearSessionsBtn = el('test-generations-clear-sessions-btn');
    if (clearSessionsBtn) {
      var hasActiveSession = queued.length > 0 || items.some(function (session) {
        return session && (session.status === 'running' || session.status === 'stopping' || session.status === 'starting');
      });
      clearSessionsBtn.classList.toggle('hidden', !items.length);
      clearSessionsBtn.disabled = hasActiveSession;
      clearSessionsBtn.title = hasActiveSession
        ? 'Stop or clear queued Test work before clearing history'
        : 'Delete all Test session history for this Set';
    }
    if (!host) return;

    var activeItems = items.filter(function (session) {
      return session && (session.status === 'running' || session.status === 'stopping' || session.status === 'starting');
    });
    var historyItems = items.filter(function (session) {
      return activeItems.indexOf(session) === -1;
    });

    var empty = host.querySelector('.test-generations-library-empty');
    if ((items.length || queued.length) && empty) empty.remove();

    function ensureGroup(key, label, count, className) {
      var group = host.querySelector('[data-session-group="' + key + '"]');
      if (!group) {
        group = document.createElement('section');
        group.dataset.sessionGroup = key;
        var heading = document.createElement('div');
        heading.className = 'test-generations-session-group-heading';
        var title = document.createElement('strong');
        title.dataset.sessionGroupTitle = '1';
        var badge = document.createElement('span');
        badge.dataset.sessionGroupCount = '1';
        heading.appendChild(title);
        heading.appendChild(badge);
        var body = document.createElement('div');
        body.className = 'test-generations-session-group-list';
        body.dataset.sessionGroupList = '1';
        group.appendChild(heading);
        group.appendChild(body);
        host.appendChild(group);
      }
      group.className = 'test-generations-session-group ' + className;
      group.querySelector('[data-session-group-title]').textContent = label;
      group.querySelector('[data-session-group-count]').textContent = String(count);

      // Move only when group order actually changes. Re-inserting an unchanged
      // history group detaches its interactive rows and shifts the sidebar.
      var order = { running: 0, queued: 1, history: 2 };
      var next = Array.prototype.find.call(host.querySelectorAll('[data-session-group]'), function (candidate) {
        return candidate !== group && order[candidate.dataset.sessionGroup] > order[key];
      });
      if (next) {
        if (group.nextElementSibling !== next) host.insertBefore(group, next);
      } else if (group.nextElementSibling) {
        host.appendChild(group);
      }

      return group.querySelector('[data-session-group-list]');
    }

    function ensureRow(key) {
      var row = null;
      Array.prototype.some.call(host.querySelectorAll('[data-session-row-key]'), function (candidate) {
        if (String(candidate.dataset.sessionRowKey || '') !== key) return false;
        row = candidate;
        return true;
      });
      if (row) return row;

      row = document.createElement('div');
      row.className = 'test-generations-session-row';
      row.dataset.sessionRowKey = key;

      var copy = document.createElement('div');
      copy.className = 'test-generations-session-copy';
      var title = document.createElement('strong');
      title.dataset.sessionRowTitle = '1';
      var meta = document.createElement('span');
      meta.dataset.sessionRowMeta = '1';
      copy.appendChild(title);
      copy.appendChild(meta);

      var actions = document.createElement('div');
      actions.className = 'test-generations-session-actions';
      actions.dataset.sessionRowActions = '1';

      row.appendChild(copy);
      row.appendChild(actions);
      return row;
    }

    function placeRow(target, row, index) {
      var current = target.children[index] || null;
      if (current !== row) target.insertBefore(row, current);
    }

    function ensureButton(actions, key, className, text) {
      var button = actions.querySelector('[data-session-control="' + key + '"]');
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.dataset.sessionControl = key;
        actions.appendChild(button);
      }
      button.className = className;
      button.textContent = text;
      return button;
    }

    function removeControl(actions, key) {
      var button = actions.querySelector('[data-session-control="' + key + '"]');
      if (button) button.remove();
    }

    function syncSessionRow(session, target, index) {
      var name = String(session.session || '');
      var row = ensureRow('session:' + name);
      var snapshot = JSON.stringify(session);
      if (row.dataset.sessionSnapshot === snapshot) {
        placeRow(target, row, index);
        return row;
      }
      row.dataset.sessionSnapshot = snapshot;
      row.dataset.sessionName = name;
      row.title = name;

      row.querySelector('[data-session-row-title]').textContent =
        String(session.name || '').trim() || sessionLabel(name);
      row.querySelector('[data-session-row-meta]').textContent = sessionStatusText(session);
      var copy = row.querySelector('.test-generations-session-copy');
      var active = session.status === 'running' || session.status === 'stopping' || session.status === 'starting';
      var progress = copy.querySelector('.test-generations-session-progress');
      if (active) {
        var completed = Number(session.completed || 0);
        var failed = Number(session.failed || 0);
        var total = Number(session.total || 0);
        var processed = Math.max(0, completed + failed);
        var percent = total > 0 ? Math.max(0, Math.min(100, processed / total * 100)) : 0;
        if (!progress) {
          progress = document.createElement('div');
          progress.className = 'test-generations-session-progress';
          progress.setAttribute('role', 'progressbar');
          var fill = document.createElement('span');
          progress.appendChild(fill);
          copy.appendChild(progress);
        }
        progress.setAttribute('aria-valuemin', '0');
        progress.setAttribute('aria-valuemax', String(total || 0));
        progress.setAttribute('aria-valuenow', String(processed));
        progress.querySelector('span').style.width = percent.toFixed(1) + '%';
      } else if (progress) {
        progress.remove();
      }

      var actions = row.querySelector('[data-session-row-actions]');
      if (active) {
        removeControl(actions, 'delete');
        var stop = ensureButton(
          actions,
          'stop',
          'review-captions-btn test-generations-stop-btn',
          session.status === 'stopping' ? 'Stopping…' : 'Stop'
        );
        stop.dataset.sessionStop = name;
        stop.disabled = session.status === 'stopping';
      } else {
        removeControl(actions, 'stop');
        var remove = ensureButton(actions, 'delete', 'test-generations-remove-candidate', '×');
        remove.dataset.sessionDelete = name;
        remove.title = 'Delete this Test session';
        remove.setAttribute('aria-label', 'Delete Test session ' + name);
      }

      placeRow(target, row, index);
      return row;
    }

    function syncQueuedRow(job, target, index) {
      var jobId = String(job.id || '');
      var row = ensureRow('queue:' + jobId);
      var snapshot = JSON.stringify(job);
      if (row.dataset.sessionSnapshot === snapshot) {
        placeRow(target, row, index);
        return row;
      }
      row.dataset.sessionSnapshot = snapshot;
      row.dataset.queueJobId = jobId;
      row.removeAttribute('data-session-name');
      row.querySelector('[data-session-row-title]').textContent =
        String(job.runName || '').trim() || 'Queued Test';
      var total = Number(job.testTotal || 0);
      var position = Number(job.queuePosition || 0);
      var queuedModel = supportedTestModels[String(job.modelId || '')] || {};
      row.querySelector('[data-session-row-meta]').textContent =
        (String(queuedModel.label || '').trim() ? String(queuedModel.label).trim() + ' · ' : '') +
        'Queued' + (position ? ' · Queue #' + position : '') + (total ? ' · ' + total + ' renders' : '');

      var copy = row.querySelector('.test-generations-session-copy');
      var progress = copy.querySelector('.test-generations-session-progress');
      if (progress) progress.remove();

      var actions = row.querySelector('[data-session-row-actions]');
      Array.prototype.forEach.call(actions.querySelectorAll('[data-session-control]'), function (button) {
        if (button.dataset.sessionControl !== 'queue-cancel') button.remove();
      });
      var remove = ensureButton(actions, 'queue-cancel', 'test-generations-remove-candidate', '×');
      remove.dataset.queueCancel = jobId;
      remove.title = 'Remove this queued Test session';
      remove.setAttribute(
        'aria-label',
        'Remove queued Test session ' + row.querySelector('[data-session-row-title]').textContent
      );

      placeRow(target, row, index);
      return row;
    }

    var validRows = {};
    var usedGroups = {};

    if (activeItems.length) {
      usedGroups.running = true;
      var runningList = ensureGroup('running', 'Running', activeItems.length, 'is-running');
      activeItems.forEach(function (session, index) {
        var row = syncSessionRow(session, runningList, index);
        validRows[String(row.dataset.sessionRowKey || '')] = true;
      });
    }

    if (queued.length) {
      usedGroups.queued = true;
      var queuedList = ensureGroup('queued', 'Queued', queued.length, 'is-queued');
      queued.forEach(function (job, index) {
        var row = syncQueuedRow(job, queuedList, index);
        validRows[String(row.dataset.sessionRowKey || '')] = true;
      });
    }

    if (historyItems.length) {
      usedGroups.history = true;
      var historyList = ensureGroup('history', 'History', historyItems.length, 'is-history');
      historyItems.forEach(function (session, index) {
        var row = syncSessionRow(session, historyList, index);
        validRows[String(row.dataset.sessionRowKey || '')] = true;
      });
    }

    Array.prototype.forEach.call(host.querySelectorAll('[data-session-row-key]'), function (row) {
      if (!validRows[String(row.dataset.sessionRowKey || '')]) row.remove();
    });
    Array.prototype.forEach.call(host.querySelectorAll('[data-session-group]'), function (group) {
      if (!usedGroups[String(group.dataset.sessionGroup || '')]) group.remove();
    });

    if (!items.length && !queued.length && !host.querySelector('.test-generations-library-empty')) {
      empty = document.createElement('div');
      empty.className = 'test-generations-library-empty';
      empty.textContent = 'No test sessions yet.';
      host.appendChild(empty);
    }

    syncSessionSelection();
  }

  function refreshSessions() {
    lastSessionsRefreshAt = Date.now();
    var modelId = currentTestModelId();
    var mutationVersion = sessionsMutationVersion;
    var generation = openGeneration;
    var refreshVersion = ++sessionsRefreshVersion;
    return Promise.all([
      request('test_sessions', { modelId: modelId }),
      request('test_queue', { modelId: modelId })
    ]).then(function (payloads) {
      var sessionPayload = payloads[0] || {};
      var queuePayload = payloads[1] || {};
      if (mutationVersion !== sessionsMutationVersion || generation !== openGeneration ||
          refreshVersion !== sessionsRefreshVersion || !isOpen()) {
        return { sessions: sessionPayload.sessions || [], jobs: queuedTestJobs };
      }
      queuedTestJobs = Array.isArray(queuePayload.jobs) ? queuePayload.jobs : [];
      renderSessions(sessionPayload.sessions, queuedTestJobs);
      return { sessions: sessionPayload.sessions || [], jobs: queuedTestJobs };
    });
  }

  function refreshSessionsIfDue(intervalMs) {
    if ((Date.now() - lastSessionsRefreshAt) < Number(intervalMs || 0)) {
      return Promise.resolve({ jobs: queuedTestJobs });
    }
    return refreshSessions();
  }

  function cancelQueuedTest(jobId) {
    var id = String(jobId || '').trim();
    if (!id) return Promise.resolve();
    return request('test_queue_cancel', { jobId: id }).then(function () { return refreshSessions(); });
  }

  function clearQueuedTests() {
    return request('test_queue_clear', { modelId: currentTestModelId() }).then(function () { return refreshSessions(); });
  }

  function forgetTrackedTestSessions(folder, sessionName) {
    var owner = String(owningSetFolder(folder) || '');
    var prefix = owner + '|';
    Object.keys(trackedTestInferenceSessions).forEach(function (key) {
      if (key.indexOf(prefix) !== 0) return;
      if (sessionName && key !== testInferenceSessionKey(owner, sessionName)) return;
      delete trackedTestInferenceSessions[key];
      delete pendingTestCompletionChecks[key];
    });
  }

  function clearTestSessions() {
    if (!window.confirm('Clear all Test session history for this Set? Generated session results will be deleted.')) {
      return Promise.resolve();
    }
    var folder = launchFolder;
    return request('test_clear_sessions', {}).then(function () {
      if (folder !== launchFolder || !isOpen()) return;
      ++sessionSelectionVersion;
      pendingSessionSelection = '';
      sessionsMutationVersion += 1;
      if (prepared) { prepared.candidateScores = {}; prepared.candidateVisionScores = {}; }
      syncStagedCandidateScores({});
      syncTestVlCandidateRows();
      forgetTrackedTestSessions(launchFolder);
      currentSession = '';
      currentSessionFolder = '';
      currentSessionModel = '';
      showSessionError = false;
      renderStatus({ status: 'idle' });
      renderSessions([], []);
    });
  }

  function formatElapsedMs(milliseconds) {
    var seconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
    var minutes = Math.floor(seconds / 60);
    var hours = Math.floor(minutes / 60);
    seconds %= 60;
    minutes %= 60;
    if (hours) return hours + 'h ' + String(minutes).padStart(2, '0') + 'm';
    if (minutes) return minutes + 'm ' + String(seconds).padStart(2, '0') + 's';
    return seconds + 's';
  }

  function liveStatusDetails(status) {
    if (!status || (status.status !== 'running' && status.status !== 'stopping')) return '';
    var parts = [];
    var progress = formatInferenceProgress(status.progress);
    var comfyStatus = String(status.comfyStatus || '').trim();
    var jobId = String(status.comfyJobId || '').trim();
    var startedAt = Number(status.candidateStartedAt || status.startedAt || 0);
    var lastContactAt = Number(status.comfyLastContactAt || 0);
    if (progress) parts.push(progress);
    if (comfyStatus) parts.push('Comfy ' + comfyStatus);
    if (jobId) parts.push('Job ' + jobId.slice(0, 8));
    if (startedAt) parts.push('elapsed ' + formatElapsedMs(Date.now() - startedAt));
    if (lastContactAt) parts.push('contact ' + formatElapsedMs(Date.now() - lastContactAt) + ' ago');
    return parts.length ? ' · ' + parts.join(' · ') : '';
  }

  function statusText(status) {
    if (!status || status.status === 'idle') return '';
    var completed = Number(status.completed || 0);
    var total = Number(status.total || 0);
    var failed = Number(status.failed || 0);
    if (status.status === 'running') return 'Running ' + completed + ' / ' + total + (failed ? ' · ' + failed + ' failed' : '') + (status.current ? ' · ' + status.current : '') + liveStatusDetails(status);
    if (status.status === 'stopping') return 'Stopping · ' + completed + ' / ' + total + liveStatusDetails(status);
    if (status.status === 'stopped') return 'Stopped · ' + completed + ' / ' + total;
    if (status.status === 'complete') return 'Complete · ' + completed + ' / ' + total + (failed ? ' · ' + failed + ' failed' : '');
    if (status.status === 'failed') return 'Failed · ' + completed + ' / ' + total;
    return String(status.status || '');
  }

  function mediaUrl(sessionName, fileName) {
    return '/fs/test_generations/media?folder=' + encodeURIComponent(String(launchFolder || '')) +
      '&session=' + encodeURIComponent(String(sessionName || '')) +
      '&media=' + encodeURIComponent(String(fileName || ''));
  }

  function candidateFileForResult(result) {
    var candidateFile = String(result && result.candidateFile || '');
    if (!candidateFile && String(result && result.kind || '') !== 'base' && /\.safetensors$/i.test(String(result && result.sourceLoRA || ''))) {
      candidateFile = String(result.sourceLoRA || '');
    }
    return candidateFile;
  }

  function candidateIdentity(result) {
    if (String(result && result.kind || '') === 'base' || String(result && result.sourceLoRA || '') === 'Base') {
      return { primary: 'Base', secondary: '' };
    }

    var sourceFile = candidateFileForResult(result) || String(result && result.sourceLoRA || '');
    var provenance = result && result.provenance && typeof result.provenance === 'object' ? result.provenance : {};
    var runSequence = String(provenance.sourceRunSequence || '').trim();
    var epoch = provenance.sourceEpoch;
    var match = sourceFile.match(/^(.*)__epoch(\d+)\.safetensors$/i);

    if (!runSequence && match) {
      var runMatch = String(match[1] || '').replace(/-r\d+$/i, '').match(/(?:^|[-_])(?:run[-_]?)?(\d+)$/i);
      if (runMatch) runSequence = runMatch[1];
    }
    if ((epoch === undefined || epoch === null || epoch === '') && match) epoch = match[2];

    var identity = [];
    if (runSequence) identity.push('Run ' + String(runSequence).padStart(2, '0'));
    var revision = Number(provenance.sourceRevision || 0);
    if (!revision && match) {
      var revisionMatch = String(match[1] || '').match(/-r(\d+)$/i);
      if (revisionMatch) revision = Number(revisionMatch[1]);
    }
    if (revision > 1) identity.push('Rev ' + revision);
    if (epoch !== undefined && epoch !== null && String(epoch).trim() !== '') identity.push('Epoch ' + String(epoch).trim());

    return {
      primary: identity.length ? identity.join(' · ') : (stagedFileParts(sourceFile).label || sourceFile || 'Result'),
      secondary: sourceFile
    };
  }

  function formatCandidateElapsed(milliseconds) {
    var value = Number(milliseconds);
    if (!isFinite(value) || value < 0) return '';
    var seconds = Math.floor(value / 1000);
    var hours = Math.floor(seconds / 3600);
    var minutes = Math.floor((seconds % 3600) / 60);
    seconds %= 60;
    if (hours) return hours + 'h ' + minutes + 'm';
    if (minutes) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }

  function resultMediaFile(result) {
    return String(result && (result.mediaFile || result.outputVideo) || '').trim();
  }

  function resultMediaKind(result) {
    var explicitKind = String(result && result.mediaKind || '').trim().toLowerCase();
    if (explicitKind) return explicitKind;
    var fileName = resultMediaFile(result).toLowerCase();
    return /\.(?:png|jpe?g|webp|gif|bmp|avif)$/.test(fileName) ? 'image' : (fileName ? 'video' : '');
  }

  function syncResultRatingButtons(sessionName, mediaFile, rating) {
    var session = String(sessionName || '').trim();
    var name = String(mediaFile || '').trim();
    var value = Math.max(0, Math.min(5, Number(rating || 0)));
    if (!session || !name) return;
    Array.prototype.forEach.call(
      document.querySelectorAll('[data-test-rating][data-media-file][data-test-session]'),
      function (star) {
        if (String(star.dataset.testSession || '') !== session || String(star.dataset.mediaFile || '') !== name) return;
        var starValue = Number(star.dataset.testRating || 0);
        var active = starValue <= value;
        star.classList.toggle('active', active);
        star.textContent = active ? '★' : '☆';
        star.disabled = false;
      }
    );
  }

  function rateTestResult(button, onSaved) {
    var rating = Number(button && button.dataset.testRating || 0);
    var mediaFile = String(button && button.dataset.mediaFile || '').trim();
    var sessionName = String(button && button.dataset.testSession || '').trim();
    var dimensionId = String(button && button.dataset.ratingDimension || 'overall');
    var sourceFolder = String(launchFolder || '');
    if (!mediaFile || !sessionName || rating < 1 || rating > 5) return;

    var row = button.closest('.test-generations-result-rating');
    if (row) {
      Array.prototype.forEach.call(row.querySelectorAll('[data-test-rating]'), function (star) {
        star.disabled = true;
      });
    }

    return request('test_rate_result', {
      session: sessionName,
      mediaFile: mediaFile,
      rating: rating,
      dimensionId: dimensionId
    }).then(function (payload) {
      // The save belongs to its original Set even if the user navigated away.
      // Do not mutate the new Set's preview DOM or request its score summary.
      if (String(launchFolder || '') !== sourceFolder) return;
      if (dimensionId === 'overall') syncResultRatingButtons(sessionName, mediaFile, payload && payload.rating);
      if (currentStatus && String(currentStatus.session || '') === sessionName && Array.isArray(currentStatus.results)) {
        currentStatus.results.forEach(function (result) {
          if (resultMediaFile(result) !== mediaFile) return;
          if (dimensionId === 'overall') result.rating = payload.rating;
          else {
            if (!result.dimensionRatings) result.dimensionRatings = {};
            result.dimensionRatings[dimensionId] = payload.rating;
          }
        });
      }
      if (onSaved) onSaved();
      if (currentStatus && String(currentStatus.session || '') === sessionName) {
        if (previewSort === 'rating') refreshTestPreviewOrder();
        else if (resultsView === 'matrix') renderMatrix(currentStatus);
      }
      var refreshSerial = ++candidateSummarySerial;
      return request('test_rating_summary', { modelId: currentTestModelId() }).then(function (payload) {
        return { payload: payload, refreshSerial: refreshSerial };
      });
    }).then(function (refresh) {
      if (!refresh || refresh.refreshSerial !== candidateSummarySerial ||
          String(launchFolder || '') !== sourceFolder) return;
      var payload = refresh.payload;
      if (prepared && payload && payload.candidateScores) {
        prepared.candidateScores = payload.candidateScores;
        prepared.candidateVisionScores = payload.candidateVisionScores || {};
        syncStagedCandidateScores(prepared.candidateScores);
        syncTestVlCards();
      }
      if (payload && payload.sessions) renderSessions(payload.sessions, queuedTestJobs);
    }).catch(function (err) {
      if (row) {
        Array.prototype.forEach.call(row.querySelectorAll('[data-test-rating]'), function (star) {
          star.disabled = false;
        });
      }
      showError(err);
    });
  }

  function buildResultRemoveButton(result) {
    if (result && result.strength !== undefined && result.strength !== null) return null;
    var candidateFile = candidateFileForResult(result);
    if (!candidateFile) return null;

    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'test-generations-result-remove';
    remove.dataset.removeCandidate = candidateFile;
    remove.title = 'Remove this staged candidate and its result from this session.';
    remove.setAttribute('aria-label', 'Remove staged candidate ' + candidateFile);
    remove.textContent = '×';
    return remove;
  }

  function testResultMegapixels(status) {
    var settings = status && status.settings && typeof status.settings === 'object' ? status.settings : status;
    var value = Number(settings && settings.megapixels);
    return isFinite(value) && value > 0 ? value : null;
  }

  function testResultStrength(status, result) {
    if (String(result && result.kind || '') === 'base' || String(result && result.sourceLoRA || '') === 'Base') return null;
    if (result && result.strength !== undefined && result.strength !== null) {
      var frozenStrength = Number(result.strength);
      return isFinite(frozenStrength) ? frozenStrength : null;
    }
    var candidateFile = candidateFileForResult(result);
    if (!candidateFile) return null;
    var candidates = status && Array.isArray(status.candidates) ? status.candidates : [];
    var candidate = candidates.find(function (item) {
      return String(item && item.fileName || '') === candidateFile;
    });
    var value = Number(candidate && candidate.strength);
    return isFinite(value) ? value : null;
  }

  function sharedTestCard(result, status, className, muted, failed) {
    var inReview = className.indexOf('test-generations-review-item') !== -1;
    var wildcardChoices = result && result.prompt && result.prompt === status.resolvedPrompt
      ? (status.wildcardSummary || []) : [];
    if (inReview) {
      // Show every choice made for this render, not one variation label
      // or the session-level choices that may belong to a different render.
      wildcardChoices = Array.isArray(result && result.wildcardValues) ? result.wildcardValues : [];
    }
    var mediaFile = resultMediaFile(result), session = String(status && status.session || '');
    var identity = candidateIdentity(result), provenance = result && result.provenance || {};
    var title = identity.primary;
    var epochText = provenance.sourceJobId && Number.isInteger(provenance.sourceEpoch)
      ? 'Epoch ' + provenance.sourceEpoch : '';
    var metrics = [];
    var megapixels = testResultMegapixels(status), strength = testResultStrength(status, result);
    if (megapixels != null) metrics.push(megapixels + ' MP');
    if (String(status && status.modelId || '') === 'minimax_h3') {
      var submitted = result && result.submittedSampling;
      var samplingMode = String(result && result.samplingMode || status && status.settings && status.settings.samplingMode || 'turbo');
      var label = result && result.workflowLabel || status && status.workflowLabel ||
        workflowModeLabel([], submitted && submitted.mode || samplingMode);
      metrics.push(submitted && submitted.mode ? label + (submitted.steps != null ? ' · ' + submitted.steps + ' steps' : '') +
        (submitted.turboStrength != null ? ' · Workflow LoRA ' + submitted.turboStrength : '') : label);
    }
    if (strength != null) metrics.push('Strength ' + strength);
    var elapsed = result && result.elapsedMs != null ? formatCandidateElapsed(result.elapsedMs) : '';
    return createTestPreviewCard({
      className: className, failed: !!failed, title: title,
      titleTooltip: identity.primary + (identity.secondary ? ' · ' + identity.secondary : ''),
      sourceDetail: '',
      sourceTooltip: identity.secondary,
      elapsed: failed && elapsed ? 'Failed after ' + elapsed : elapsed,
      metadata: failed ? [] : metrics,
      media: !failed && session && mediaFile ? {
        kind: resultMediaKind(result), url: mediaUrl(session, mediaFile), muted: !!muted, alt: 'Test preview image'
      } : null,
      placeholder: failed ? 'Generation failed' : (!mediaFile ? 'Preview unavailable' : null),
      error: failed ? String(result.error || 'Generation failed.') : '',
      removeNode: inReview ? null : buildResultRemoveButton(result),
      rating: !failed && session && mediaFile ? { value: inReview ? reviewRatingValue(result) : result.rating, session: session, mediaFile: mediaFile } : null,
      testEvaluation: !failed && mediaFile && !(inReview && reviewScope) ? {mediaFile: mediaFile} : null,
      epochLink: epochText && !(inReview && reviewScope) ? {text: epochText, jobId: provenance.sourceJobId, epoch: provenance.sourceEpoch} : null,
      videoTransport: appendTestPreviewVideo,
      dataset: { testVlFile: mediaFile },
      wildcards: !failed ? wildcardChoices : [],
      showAllWildcards: inReview,
      details: failed ? [] : [
        {label:'Resolved prompt',value:result && result.prompt || status && status.resolvedPrompt || '',pre:true},
        {label:'Seed',value:result && result.seed!=null?String(result.seed):''},
        {label:'Model',value:status && status.modelId || ''},
        {label:'Checkpoint file',value:identity.secondary}
      ],
      actions: failed || !session || !mediaFile || (inReview && reviewScope) ? [] : [
        {label:'Ask VL for this render',onClick:function(){
          queueTestVlForSession(status,[result]);
        }},
        {label:'Open original',url:mediaUrl(session,mediaFile)}
      ]
    });
  }

  function syncResultElapsed(card, result, failed) {
    var primary = card.querySelector('.test-generations-result-primary');
    var timing = primary.querySelector('.test-generations-result-elapsed');
    var elapsed = result && result.elapsedMs != null ? formatCandidateElapsed(result.elapsedMs) : '';
    if (!timing && elapsed) {
      timing = document.createElement('span');
      timing.className = 'test-generations-result-elapsed';
      primary.appendChild(timing);
    }
    if (timing) {
      timing.textContent = failed ? 'Failed after ' + elapsed : elapsed;
      timing.classList.toggle('hidden', !elapsed);
    }
  }

  function syncPendingElapsed(status) {
    if (pendingElapsedTimer) clearTimeout(pendingElapsedTimer);
    pendingElapsedTimer = null;
    var pending = el('test-generations-results').querySelector('.test-generations-result-card.is-pending');
    if (!pending) return;
    var timing = pending.querySelector('.test-generations-result-elapsed');
    var startedAt = Number(status && status.candidateStartedAt || 0);
    timing.textContent = startedAt ? formatElapsedMs(Date.now() - startedAt) : '';
    timing.classList.toggle('hidden', !startedAt);
    if (startedAt && isOpen()) {
      pendingElapsedTimer = setTimeout(function () { syncPendingElapsed(currentStatus); }, 1000);
    }
  }

  function formatTestVideoTime(value) {
    var seconds = Math.max(0, Number(value) || 0);
    var minutes = Math.floor(seconds / 60);
    var wholeSeconds = Math.floor(seconds % 60);
    return minutes + ':' + String(wholeSeconds).padStart(2, '0');
  }

  function appendTestPreviewVideo(container, video) {
    if (!container || !video) return;
    video.controls = false;
    video.playsInline = true;
    video.tabIndex = 0;
    video.setAttribute('aria-label', 'Test preview video. Click or press Space to play or pause.');

    var transport = document.createElement('div');
    transport.className = 'test-generations-video-transport';

    var play = document.createElement('button');
    play.type = 'button';
    play.className = 'test-generations-video-play';
    play.textContent = '▶';
    play.setAttribute('aria-label', 'Play preview');

    var scrubber = document.createElement('input');
    scrubber.type = 'range';
    scrubber.className = 'test-generations-video-scrubber';
    scrubber.min = '0';
    scrubber.max = '1000';
    scrubber.step = '1';
    scrubber.value = '0';
    scrubber.setAttribute('aria-label', 'Preview position');

    var time = document.createElement('span');
    time.className = 'test-generations-video-time';
    time.textContent = '0:00 / 0:00';

    function updateTransport() {
      var duration = Number(video.duration);
      var current = Number(video.currentTime);
      var validDuration = isFinite(duration) && duration > 0;
      scrubber.disabled = !validDuration;
      scrubber.value = validDuration ? String(Math.round((Math.max(0, current) / duration) * 1000)) : '0';
      time.textContent = formatTestVideoTime(current) + ' / ' + formatTestVideoTime(validDuration ? duration : 0);
      play.textContent = video.paused ? '▶' : '❚❚';
      play.setAttribute('aria-label', video.paused ? 'Play preview' : 'Pause preview');
    }

    function togglePlayback() {
      if (video.paused) {
        var promise = video.play();
        if (promise && typeof promise.catch === 'function') promise.catch(showError);
      } else {
        video.pause();
      }
    }

    play.onclick = function () { togglePlayback(); };
    scrubber.oninput = function () {
      var duration = Number(video.duration);
      if (!isFinite(duration) || duration <= 0) return;
      video.currentTime = duration * (Number(scrubber.value) / 1000);
    };
    video.onclick = function () { togglePlayback(); };
    video.onkeydown = function (event) {
      if (!event) return;
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        togglePlayback();
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        var direction = event.key === 'ArrowLeft' ? -1 : 1;
        video.currentTime = Math.max(0, Math.min(Number(video.duration) || 0, Number(video.currentTime || 0) + direction));
      }
    };
    ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'pause', 'ended', 'seeked'].forEach(function (eventName) {
      video.addEventListener(eventName, updateTransport);
    });

    container.appendChild(video);
    transport.appendChild(play);
    transport.appendChild(scrubber);
    transport.appendChild(time);
    container.appendChild(transport);
    updateTransport();
  }

  function parseVariationGroups(value) {
    // Match the backend's top-level group indexing, including nested and
    // single-choice groups that cannot themselves be varied.
    var text = String(value || '');
    var groups = [];
    var depth = 0;
    var optionStart = -1;
    var options = [];
    var nested = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (ch === '{') {
        if (depth === 0) {
          optionStart = i + 1;
          options = [];
          nested = false;
        } else {
          nested = true;
        }
        depth++;
      } else if (ch === '}' && depth > 0) {
        depth--;
        if (depth === 0) {
          options.push(text.slice(optionStart, i));
          groups.push({ options: options, nested: nested });
        }
      } else if (ch === '|' && depth === 1) {
        options.push(text.slice(optionStart, i));
        optionStart = i + 1;
      }
    }
    return groups;
  }

  function syncVariationGroups() {
    var select = el('test-generations-variation-group');
    var previous = select.value;
    var groups = parseVariationGroups(el('test-generations-prompt').value);
    select.replaceChildren(new Option('None', ''));
    groups.forEach(function(group, index) {
      var choices = group.options.map(function(option) { return option.replace(/\s+/g, ' ').trim(); });
      var valid = !group.nested && choices.length >= 2 &&
        choices.every(Boolean) && new Set(choices).size >= 2 && choices.length <= 32;
      var option = new Option('Group ' + (index + 1) + ' · ' +
        (group.nested ? 'nested (not available for variation)' : choices.join(' / ')), String(index));
      option.disabled = !valid;
      select.add(option);
    });
    select.value = groups.some(function(group, index) {
      return String(index) === previous && !select.options[index + 1].disabled;
    }) ? previous : '';
  }

  // Prompt Tests uses Manual Screening's layout pattern: prompt columns over
  // full-width checkpoint rows. Candidate selection remains owned by Test setup.
  function matrixCandidateKey(candidate, sweep) {
    var kind = String(candidate && candidate.kind || 'lora');
    var file = String(candidate && (candidate.fileName || candidate.candidateFile) || '');
    var weight = sweep && candidate && candidate.strength != null ? String(Number(candidate.strength)) : '';
    return JSON.stringify([kind, file, weight]);
  }

  // Grid uses the staged candidates' persisted next-run selection.
  // Reconcile the overlay without replacing existing media elements.
  function syncGridCandidateSelection() {
    var host = el('test-generations-results');
    var available = prepared && Array.isArray(prepared.files) ? prepared.files : [];
    host.querySelectorAll('.test-generations-result-card:not(.is-pending)').forEach(function (card) {
      var file = String(card.dataset.testCandidateFile || '');
      var staged = !!file && available.includes(file);
      var checkbox = card.querySelector('[data-test-grid-select]');
      if (!staged) {
        if (checkbox) checkbox.remove();
        card.classList.remove('is-excluded');
        return;
      }
      if (!checkbox) {
        checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'test-generations-grid-selection';
        checkbox.dataset.testGridSelect = file;
        checkbox.setAttribute('aria-label', 'Include ' + file + ' in the next Test run');
        card.appendChild(checkbox);
      }
      checkbox.checked = selectedCandidates instanceof Set && selectedCandidates.has(file);
      checkbox.title = checkbox.checked ? 'Included in next Test run' : 'Excluded from next Test run';
      card.classList.toggle('is-excluded', !checkbox.checked);
    });
  }

  function syncMatrixCandidateSelection() {
    var host = el('test-generations-matrix');
    var available = prepared && Array.isArray(prepared.files) ? prepared.files : [];
    host.querySelectorAll('[data-matrix-candidate]').forEach(function (checkbox) {
      var kind = checkbox.dataset.matrixKind;
      var file = checkbox.dataset.matrixCandidate;
      var linked = kind === 'base' ? el('test-generations-base-include') : null;
      var canSelect = kind === 'base' ? !!linked : available.includes(file);
      var selected = kind === 'base' ? !!(linked && linked.checked)
        : canSelect && selectedCandidates instanceof Set && selectedCandidates.has(file);
      checkbox.disabled = !canSelect;
      checkbox.checked = !!selected;
      checkbox.title = !canSelect ? 'This checkpoint is not staged for the next Test run'
        : 'Include this checkpoint in the next Test run';
      checkbox.closest('.test-generations-matrix-row').classList.toggle('is-excluded', canSelect && !selected);
    });
  }

  function setMatrixRowCollapsed(row, collapsed) {
    row.classList.toggle('is-collapsed', !!collapsed);
    var toggle = row.querySelector('[data-matrix-collapse]');
    toggle.textContent = collapsed ? 'Show' : 'Hide';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = (collapsed ? 'Show' : 'Hide') + ' checkpoint previews';
  }

  function matrixRowResults(status, key) {
    var sweep = !!(status && status.sweepWeights && status.sweepWeights.length);
    return (status && status.results || []).filter(function (result) {
      return !result.error && !!resultMediaFile(result) &&
        matrixCandidateKey({
          kind: result.kind || result.candidateKind || 'lora',
          candidateFile: candidateFileForResult(result),
          strength: result.strength
        }, sweep) === key;
    });
  }

  function syncMatrixRowRatings(node, status, key) {
    var units = matrixRowResults(status, key);
    var values = units.map(function (unit) { return Number(unit.rating) || 0; });
    var uniform = values.length && values.every(function (value) { return value === values[0]; })
      ? values[0] : 0;
    var mixed = values.length > 1 && values.some(function (value) { return value !== values[0]; });
    var busy = matrixRatingPending.has(String(status.session || '') + '|' + key);
    node.querySelectorAll('[data-matrix-bulk-rating]').forEach(function (star) {
      var value = Number(star.dataset.matrixBulkRating);
      star.textContent = value <= uniform ? '★' : '☆';
      star.disabled = busy || !units.length;
      star.setAttribute('aria-pressed', String(value === uniform && uniform > 0));
    });
    var state = node.querySelector('.test-generations-matrix-rating-status');
    state.textContent = busy ? 'Rating…' : mixed ? 'Mixed' : '';
    state.classList.toggle('hidden', !state.textContent);
    var vl = node.querySelector('[data-matrix-ask-vl]');
    vl.disabled = !units.length;
  }

  function rateMatrixRow(session, key, rating) {
    var status = currentStatus;
    if (String(status.session || '') !== session) return Promise.resolve();
    var units = matrixRowResults(status, key);
    if (!units.length) return Promise.reject(new Error('No completed previews to rate.'));
    var pendingKey = session + '|' + key;
    if (matrixRatingPending.has(pendingKey)) return Promise.resolve();
    matrixRatingPending.add(pendingKey);
    if (resultsView === 'matrix') renderMatrix(currentStatus);
    var completed = 0;
    var task = Promise.resolve();
    // The existing per-result rating store is read/modify/write. Serialize writes.
    units.forEach(function (unit) {
      task = task.then(function () {
        return request('test_rate_result', {
          session: session, mediaFile: resultMediaFile(unit), rating: rating
        }).then(function (payload) {
          completed++;
          var file = resultMediaFile(unit);
          if (String(currentStatus.session || '') === session) {
            (currentStatus.results || []).forEach(function (result) {
              if (resultMediaFile(result) === file) result.rating = payload.rating;
            });
          }
          syncResultRatingButtons(session, file, payload.rating);
        });
      });
    });
    return task.then(function () {
      return request('test_rating_summary', {modelId: currentTestModelId()});
    }).then(function (payload) {
      if (prepared && payload && payload.candidateScores) {
        prepared.candidateScores = payload.candidateScores;
        prepared.candidateVisionScores = payload.candidateVisionScores || {};
        syncStagedCandidateScores(prepared.candidateScores);
        syncTestVlCards();
      }
      if (payload && payload.sessions) renderSessions(payload.sessions, queuedTestJobs);
    }).catch(function (error) {
      showError(new Error('Rated ' + completed + ' of ' + units.length +
        ' previews: ' + String(error && error.message || error)));
    }).finally(function () {
      matrixRatingPending.delete(pendingKey);
      if (resultsView === 'matrix' && String(currentStatus.session || '') === session) {
        renderMatrix(currentStatus);
      }
    });
  }

  function renderMatrix(status) {
    if (resultsView !== 'matrix') return;
    var host = el('test-generations-matrix');
    var results = status && Array.isArray(status.results) ? status.results : [];
    var failures = status && Array.isArray(status.failures) ? status.failures : [];
    var variations = status && Array.isArray(status.variationCases) ? status.variationCases : [];
    var sweep = !!(status && status.sweepWeights && status.sweepWeights.length);
    var columns = Math.max(1, variations.length);
    var buckets = new Map();
    // Frozen candidates reserve row positions even before their renders arrive.
    (status && status.candidates || []).forEach(function (candidate) {
      var key = matrixCandidateKey(candidate, sweep);
      if (buckets.has(key)) return;
      var identity = candidateIdentity({
        kind: candidate.kind, candidateFile: candidate.fileName, provenance: candidate.provenance
      });
      var label = identity.primary;
      if (sweep && candidate.strength != null) label += ' · Weight ' + candidate.strength;
      buckets.set(key, { label: label, kind: candidate.kind,
        candidateFile: String(candidate.fileName || ''), cells: new Map() });
    });
    results.concat(failures).forEach(function (result) {
      var candidate = {kind: result.kind || result.candidateKind || 'lora',
        candidateFile: candidateFileForResult(result), strength: result.strength};
      var key = matrixCandidateKey(candidate, sweep);
      if (!buckets.has(key)) {
        var label = candidateIdentity(result).primary;
        if (sweep && result.strength != null) label += ' · Weight ' + result.strength;
        buckets.set(key, {label: label, kind: candidate.kind,
          candidateFile: candidate.candidateFile, cells: new Map()});
      }
      var index = result.variationIndex == null ? (variations.length ? -1 : 0) : Number(result.variationIndex);
      // Never allow a missing/invalid variation to overwrite column zero.
      if (index >= 0 && index < columns && Number.isInteger(index)) {
        buckets.get(key).cells.set(index, result);
      }
    });

    var rows = Array.from(buckets.entries());
    if (previewSort !== 'original') {
      var sameVlScope = testVl.scope === testVlScope(status);
      rows = rows.map(function (entry, originalIndex) {
        var units = Array.from(entry[1].cells.values()).filter(function (unit) {
          return !unit.error && !!resultMediaFile(unit);
        });
        var values = [];
        var count = 0;
        if (previewSort === 'rating') {
          values = units.map(function (unit) { return Number(unit.rating) || 0; }).filter(Boolean);
          count = values.length;
        } else if (sameVlScope) {
          units.forEach(function (unit) {
            var assessment = testVl.entries[resultMediaFile(unit)];
            if (!assessment || assessment.status !== 'done' || !Array.isArray(assessment.comparison)) return;
            var score = testVlScore(assessment.comparison, assessment.ignoredGroups);
            if (!score.count) return;
            values.push(score.matches);
            count += score.count;
          });
        }
        return {entry:entry, index:originalIndex, score:count
          ? {value:values.reduce(function (sum, value) { return sum + value; }, 0) / count, count:count}
          : null};
      }).sort(function (a, b) {
        if (!a.score || !b.score) return a.score ? -1 : b.score ? 1 : a.index - b.index;
        return b.score.value - a.score.value || b.score.count - a.score.count || a.index - b.index;
      }).map(function (row) { return row.entry; });
    }
    var layout = JSON.stringify([String(status && status.session || ''), sweep,
      variations.map(function (v) { return [v.label, v.prompt]; })]);
    var board = host.querySelector('.test-generations-matrix-board');
    var previous = new Map();
    if (!board || host.dataset.layout !== layout) {
      if (host.dataset.session === String(status && status.session || '')) {
        host.querySelectorAll('[data-matrix-key]').forEach(function (row) {
          previous.set(row.dataset.matrixKey, row.classList.contains('is-collapsed'));
        });
      }
      host.replaceChildren();
      host.dataset.layout = layout;
      host.dataset.session = String(status && status.session || '');
      if (!rows.length) {
        host.textContent = 'Generated previews will appear here.';
        return;
      }
      var scroller = document.createElement('div');
      scroller.className = 'test-generations-matrix-scroll';
      board = document.createElement('div');
      board.className = 'test-generations-matrix-board';
      board.style.setProperty('--matrix-columns', String(columns));
      var labels = document.createElement('div');
      labels.className = 'test-generations-matrix-labels';
      for (var i = 0; i < columns; i++) {
        var choice = variations[i] ? String(variations[i].label || 'Preview') : 'Preview';
        var prompt = variations[i] ? String(variations[i].prompt || '') :
          String(status && (status.resolvedPrompt || status.prompt) || '');
        var label = document.createElement('div');
        label.className = 'test-generations-matrix-prompt';
        var number = document.createElement('span');
        number.textContent = 'Variation ' + (i + 1);
        var heading = document.createElement('strong');
        heading.textContent = choice;
        heading.title = prompt;
        label.append(number, heading);
        labels.appendChild(label);
      }
      board.appendChild(labels);
      scroller.appendChild(board);
      host.appendChild(scroller);
    }

    // Candidate membership changes only affect individual keyed rows.
    var existingRows = new Map(Array.from(board.querySelectorAll('.test-generations-matrix-row')).map(function (row) {
      return [row.dataset.matrixKey, row];
    }));
    var desiredKeys = new Set(rows.map(function (entry) { return entry[0]; }));
    existingRows.forEach(function (row, key) {
      if (desiredKeys.has(key)) return;
      row.remove();
      existingRows.delete(key);
    });
      rows.forEach(function (entry) {
        if (existingRows.has(entry[0])) return;
        var info = entry[1];
        var row = document.createElement('section');
        row.className = 'test-generations-matrix-row';
        row.dataset.matrixKey = entry[0];
        var head = document.createElement('div');
        head.className = 'test-generations-matrix-row-head';
        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'test-generations-candidate-checkbox';
        checkbox.dataset.matrixCandidate = info.candidateFile;
        checkbox.dataset.matrixKind = String(info.kind || 'lora');
        checkbox.setAttribute('aria-label', 'Include ' + info.label + ' in next Test run');
        checkbox.addEventListener('change', function () {
          if (info.kind === 'base') {
            var base = el('test-generations-base-include');
            base.checked = checkbox.checked;
            base.dispatchEvent(new Event('change', {bubbles: true}));
          } else {
            var sidebar = Array.from(el('test-generations-files').querySelectorAll('[data-candidate-select]'))
              .find(function (node) { return node.dataset.candidateSelect === info.candidateFile; });
            if (!sidebar) throw new Error('Selected Test candidate is missing from the sidebar.');
            sidebar.checked = checkbox.checked;
            sidebar.dispatchEvent(new Event('change', {bubbles: true}));
          }
          setMatrixRowCollapsed(row, !checkbox.checked);
          syncMatrixCandidateSelection();
        });
        var primary = document.createElement('div');
        primary.className = 'test-generations-matrix-row-primary';
        primary.appendChild(checkbox);
        var title = document.createElement('strong');
        title.className = 'test-generations-matrix-epoch';
        title.textContent = info.label;
        title.title = info.candidateFile || info.label;
        primary.appendChild(title);
        head.appendChild(primary);

        var stars = document.createElement('div');
        stars.className = 'test-generations-matrix-bulk-stars';
        stars.setAttribute('role', 'group');
        stars.setAttribute('aria-label', 'Rate all completed previews for ' + info.label);
        for (var starValue = 1; starValue <= 5; starValue++) {
          (function (value) {
            var star = document.createElement('button');
            star.type = 'button';
            star.className = 'test-generations-matrix-bulk-star';
            star.dataset.matrixBulkRating = String(value);
            star.title = 'Rate all completed previews ' + value + ' stars';
            star.setAttribute('aria-label', star.title);
            star.addEventListener('click', function () {
              rateMatrixRow(String(status.session || ''), entry[0], value);
            });
            stars.appendChild(star);
          })(starValue);
        }
        head.appendChild(stars);
        var ratingState = document.createElement('span');
        ratingState.className = 'test-generations-matrix-rating-status hidden';
        head.appendChild(ratingState);
        var actions = document.createElement('div');
        actions.className = 'test-generations-matrix-row-actions';
        var summary = document.createElement('span');
        summary.className = 'test-generations-matrix-row-summary';
        actions.appendChild(summary);
        var askVl = document.createElement('button');
        askVl.type = 'button';
        askVl.className = 'review-captions-btn test-generations-matrix-ask-vl';
        askVl.dataset.matrixAskVl = '1';
        askVl.textContent = 'Ask VL';
        askVl.addEventListener('click', function () {
          var current = currentStatus;
          if (String(current.session || '') !== String(status.session || '')) return;
          try { queueTestVlForSession(current, matrixRowResults(current, entry[0])); }
          catch (error) { showError(error); }
        });
        actions.appendChild(askVl);
        var collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'review-captions-btn test-generations-matrix-collapse';
        collapse.dataset.matrixCollapse = '1';
        collapse.addEventListener('click', function () {
          setMatrixRowCollapsed(row, !row.classList.contains('is-collapsed'));
        });
        actions.appendChild(collapse);
        head.appendChild(actions);
        row.appendChild(head);
        var cases = document.createElement('div');
        cases.className = 'test-generations-matrix-cases';
        for (var index = 0; index < columns; index++) {
          var cell = document.createElement('div');
          cell.className = 'test-generations-matrix-cell is-empty';
          cell.textContent = 'Awaiting render';
          cases.appendChild(cell);
        }
        row.appendChild(cases);
        board.appendChild(row);
        var selected = info.kind === 'base'
          ? !!el('test-generations-base-include').checked
          : selectedCandidates instanceof Set && selectedCandidates.has(info.candidateFile);
        setMatrixRowCollapsed(row, previous.has(entry[0]) ? previous.get(entry[0]) : !selected);
        existingRows.set(entry[0], row);
      });
    if (!rows.length) {
      host.textContent = 'Generated previews will appear here.';
      return;
    }

    syncMatrixCandidateSelection();
    // Reorder keyed rows for Rating/VL sorting without replacing video elements.
    rows.forEach(function (entry, index) {
      var rowNode = existingRows.get(entry[0]);
      var next = board.children[index + 1];
      if (rowNode !== next) board.insertBefore(rowNode, next || null);
    });
    var renderedRows = board.querySelectorAll('.test-generations-matrix-row');
    var scores = testVlCandidateScores(results);
    rows.forEach(function (entry, rowIndex) {
      var row = entry[1];
      var node = renderedRows[rowIndex];
      var completed = Array.from(row.cells.values()).filter(function (result) {
        return !result.error && !!resultMediaFile(result);
      });
      var ratings = completed.filter(function (result) { return Number(result.rating) > 0; });
      var summary = node.querySelector('.test-generations-matrix-row-summary');
      summary.textContent = completed.length + ' of ' + columns + ' rendered' +
        (ratings.length ? ' · ★ ' +
          (ratings.reduce(function (sum, result) { return sum + Number(result.rating); }, 0) / ratings.length).toFixed(1) +
          ' (' + ratings.length + ' rated)' : '');
      syncMatrixRowRatings(node, status, entry[0]);
      var cells = node.querySelectorAll('.test-generations-matrix-cell');
      for (var index = 0; index < columns; index++) {
        var cell = cells[index];
        var result = row.cells.get(index);
        if (!result) {
          if (cell.dataset.mediaKey) {
            cell.replaceChildren();
            cell.classList.add('is-empty');
            delete cell.dataset.mediaKey;
          }
          cell.textContent = cell.firstElementChild ? cell.textContent :
            'Awaiting render';
          continue;
        }
        var failed = !!result.error;
        var key = failed ? 'failure:' + String(result.jobId || '') : resultMediaFile(result);
        if (cell.dataset.mediaKey === key && cell.firstElementChild) {
          if (!failed) {
            window.updateTestPreviewCardRating(cell.firstElementChild, result.rating || 0);
            renderTestVlCard(cell.firstElementChild, result, scores);
          }
          continue;
        }
        var card = sharedTestCard(result, status,
          failed ? 'test-generations-result-card is-failed' : 'test-generations-result-card', false, failed);
        var video = card.querySelector('video');
        if (video) {
          // Decode the opening frame without extracting a poster or preloading the whole video.
          video.addEventListener('loadedmetadata', function () {
            if (this.readyState < 2 && Number.isFinite(this.duration) && this.duration > 0.1 &&
                this.currentTime === 0) this.currentTime = Math.min(0.05, this.duration / 10);
          }, {once:true});
        }
        if (!failed) renderTestVlCard(card, result, scores);
        cell.classList.remove('is-empty');
        cell.replaceChildren(card);
        cell.dataset.mediaKey = key;
      }
    });
  }

  function reviewDialogOpen() { return el('test-generations-review').open; }
  function reviewStatus() {
    return reviewScope ? {results:reviewScope.results, session:reviewScope.identity} : currentStatus;
  }
  function reviewItemKey(result) {
    var file = resultMediaFile(result);
    return reviewScope ? String(result && result.session || '') + '|' + file : file;
  }
  function reviewRequest(operation, criteria) {
    if (!reviewScope) return request(operation, criteria);
    return fetch('/fs/test_generations', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({folder:reviewScope.folder, operation:operation, criteria:criteria || {}})
    }).then(function(response) { return response.json().then(function(payload) {
      if (!response.ok || !payload || payload.ok === false)
        throw new Error(payload && payload.error || 'Focused Review request failed.');
      return payload;
    }); });
  }
  function openEpochReview(folder, jobId, epoch, onClose) {
    var dialog = el('test-generations-review');
    if (dialog.open) throw new Error('Close the current Focused Review first.');
    if (!folder || !jobId || !Number.isInteger(epoch)) throw new Error('Choose a valid epoch collection.');
    // A native dialog inside the inactive Tests view cannot reliably enter the top layer.
    reviewDialogHome = dialog.parentNode;
    document.body.appendChild(dialog);
    var scope = {folder:folder, jobId:jobId, epoch:epoch,
      identity:'epoch:' + jobId + ':' + epoch, results:[], campaigns:0,
      unavailable:0, onClose:onClose};
    reviewScope = scope;
    reviewRatingPending = false;
    reviewKey = '';
    reviewSession = '';
    reviewHistory = [];
    reviewRevisiting = false;
    reviewBrowseCompleted = false;
    reviewCatalogPending = true;
    var serial = ++reviewCatalogRequest;
    var host = el('test-generations-review-card');
    host.replaceChildren();
    host.dataset.reviewKey = '';
    el('test-generations-review-title').textContent = 'Focused Review · Epoch ' + epoch;
    el('test-generations-review-position').textContent = 'Loading epoch results…';
    el('test-generations-review-status').textContent = '';
    el('test-generations-review-dimension').disabled = true;
    el('test-generations-review-add').disabled = true;
    el('test-generations-review-completed').classList.add('hidden');
    dialog.showModal();
    dialog.focus();

    function page(offset) {
      return fetch('/fs/epoch_finder', {method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({folder:folder,operation:'checkpoint_workspace',
          criteria:{jobId:jobId,epoch:epoch,limit:96,offset:offset}})})
        .then(function(response){return response.json().then(function(data){
          if (!response.ok || !data || !data.ok) throw new Error(data && data.error || 'Epoch results unavailable.');
          return data;
        });}).then(function(data){
          if (reviewScope !== scope || serial !== reviewCatalogRequest) return;
          (data.media || []).forEach(function(item) {
            if (item.source !== 'test') { scope.campaigns++; return; }
            if (item.mediaAvailable === false) { scope.unavailable++; return; }
            scope.results.push({
              session:item.session, mediaFile:item.mediaFile, mediaKind:item.mediaKind,
              prompt:item.prompt, seed:item.seed, rating:item.rating,
              dimensionRatings:item.dimensionRatings || {}, wildcardValues:item.wildcards || [],
              candidateFile:item.candidateFile, sourceLoRA:item.candidate, kind:item.kind,
              strength:item.strength, elapsedMs:item.elapsedMs,
              provenance:{sourceJobId:item.jobId,sourceEpoch:item.epoch,
                sourceRunName:item.runName,sourceRunSequence:item.runSequence},
              settings:item.settings, modelId:item.modelId
            });
          });
          var next = offset + (data.media || []).length;
          if (next < Number(data.total || 0)) {
            if (next === offset) throw new Error('Epoch results pagination did not advance.');
            el('test-generations-review-position').textContent = 'Loading '+next+' of '+data.total+' results…';
            return page(next);
          }
        });
    }
    return page(0).then(function(){
      if (reviewScope !== scope || serial !== reviewCatalogRequest) return;
      return reviewRequest('test_rating_dimensions').then(function(catalog){
        if (reviewScope !== scope || serial !== reviewCatalogRequest) return;
        setReviewDimensions(catalog);
        reviewCatalogPending = false;
        el('test-generations-review-dimension').disabled = false;
        el('test-generations-review-add').disabled = false;
        renderReview(reviewStatus());
      });
    }).catch(function(err){
      if (reviewScope !== scope || serial !== reviewCatalogRequest) return;
      el('test-generations-review-position').textContent = 'Could not load epoch review';
      el('test-generations-review-status').textContent = String(err.message || err);
      showError(err);
    });
  }
  window.testGenerationsOpenEpochFocusedReview = openEpochReview;

  function reviewResults(status) {
    return (status && Array.isArray(status.results) ? status.results : []).filter(function (result) {
      return !!resultMediaFile(result) && !result.error;
    });
  }

  // The visible session order is already owned by Test Generations. Start at the
  // selected session and wrap once; the modal needs no separate scope picker.
  function resetReviewSessionQueue() {
    var rows = Array.prototype.slice.call(
      el('test-generations-sessions-list').querySelectorAll('[data-session-name]')
    );
    var sessions = rows.map(function (row) {
      return {
        session: String(row.dataset.sessionName || ''),
        label: String(row.querySelector('[data-session-row-title]').textContent || '').trim()
      };
    }).filter(function (item) { return !!item.session; });
    var selected = String(currentStatus && currentStatus.session || '');
    var start = sessions.findIndex(function (item) { return item.session === selected; });
    if (selected && start < 0) sessions.unshift({session:selected,label:sessionLabel(selected)});
    else if (start > 0) sessions = sessions.slice(start).concat(sessions.slice(0, start));
    reviewSessionQueue = sessions;
    reviewSessionCursor = selected ? 0 : -1;
    reviewSessionLoading = false;
    reviewSessionLoadFailed = false;
  }

  function advanceReviewSession() {
    if (reviewScope || reviewSessionLoading || reviewSessionLoadFailed) return false;
    var next = reviewSessionCursor + 1;
    if (next >= reviewSessionQueue.length) return false;
    var target = reviewSessionQueue[next];
    var folder = String(launchFolder || '');
    var serial = reviewCatalogRequest;
    reviewSessionLoading = true;
    el('test-generations-review-position').textContent = 'Opening ' + target.label + '…';
    el('test-generations-review-status').textContent = '';
    el('test-generations-review-card').replaceChildren();
    request('test_open_session', {session:target.session}).then(function (status) {
      if (!reviewDialogOpen() || reviewCatalogRequest !== serial ||
          reviewScope || folder !== String(launchFolder || '')) return;
      reviewSessionCursor = next;
      reviewSessionLoading = false;
      selectSessionStatus(status);
    }).catch(function (error) {
      if (!reviewDialogOpen() || reviewCatalogRequest !== serial || reviewScope) return;
      reviewSessionLoading = false;
      reviewSessionLoadFailed = true;
      el('test-generations-review-status').textContent =
        'Could not open ' + target.label + ': ' + String(error.message || error);
      showError(error);
    });
    return true;
  }

  function reviewDimensionLabel() {
    var selected = reviewDimensions.find(function (item) { return item.id === reviewDimensionId; });
    return selected ? selected.label : 'Overall';
  }

  function reviewRatingValue(result) {
    if (reviewDimensionId === 'overall') return Number(result && result.rating || 0);
    return Number(result && result.dimensionRatings && result.dimensionRatings[reviewDimensionId] || 0);
  }

  function reviewPendingResults(status) {
    return reviewResults(status).filter(function (result) { return reviewRatingValue(result) <= 0; });
  }

  function reviewNextUnratedIndex(results, afterIndex) {
    for (var offset = 1; offset <= results.length; offset++) {
      var index = (afterIndex + offset) % results.length;
      if (reviewRatingValue(results[index]) <= 0) return index;
    }
    return -1;
  }

  function setReviewDimensions(catalog) {
    if (!catalog || !Array.isArray(catalog.dimensions)) throw new Error('Rating dimension catalog is missing.');
    reviewDimensions = catalog.dimensions;
    var selector = el('test-generations-review-dimension');
    selector.replaceChildren();
    var overall = document.createElement('option');
    overall.value = 'overall';
    overall.textContent = 'Overall';
    selector.appendChild(overall);
    reviewDimensions.forEach(function (dimension) {
      var option = document.createElement('option');
      option.value = dimension.id;
      option.textContent = dimension.label;
      selector.appendChild(option);
    });
    if (reviewDimensionId !== 'overall' && !reviewDimensions.some(function (item) { return item.id === reviewDimensionId; })) {
      reviewDimensionId = 'overall';
    }
    selector.value = reviewDimensionId;
  }

  function moveReview(direction) {
    var all = reviewResults(reviewStatus());
    if (reviewBrowseCompleted) {
      var completed = all.filter(function (item) { return reviewRatingValue(item) > 0; });
      var selected = completed.findIndex(function (item) { return reviewItemKey(item) === reviewKey; });
      var destination = selected + (direction < 0 ? -1 : 1);
      if (destination < 0 || destination >= completed.length) return;
      reviewKey = reviewItemKey(completed[destination]);
      reviewRevisiting = false;
      renderReview(reviewStatus());
      return;
    }
    var pending = reviewPendingResults(reviewStatus());
    if (direction < 0 && reviewHistory.length) {
      reviewKey = reviewHistory.pop();
      reviewRevisiting = true;
    } else {
      var position = all.findIndex(function (item) { return reviewItemKey(item) === reviewKey; });
      var following = all.findIndex(function (item, index) {
        return (direction > 0 ? index > position : index < position) &&
          reviewRatingValue(item) <= 0;
      });
      if (direction < 0) {
        following = -1;
        for (var i = position - 1; i >= 0; i--) {
          if (reviewRatingValue(all[i]) <= 0) { following = i; break; }
        }
      }
      if (following < 0 && direction > 0 && pending.length) {
        following = all.findIndex(function (item) { return reviewItemKey(item) === reviewItemKey(pending[0]); });
      }
      if (following < 0) return;
      reviewKey = reviewItemKey(all[following]);
      reviewRevisiting = false;
    }
    renderReview(reviewStatus());
  }

  function advanceReviewToUnrated() {
    if (reviewBrowseCompleted) { renderReview(reviewStatus()); return; }
    var all = reviewResults(reviewStatus());
    var previous = reviewKey;
    var index = all.findIndex(function (result) { return reviewItemKey(result) === previous; });
    if (previous) reviewHistory.push(previous);
    var next = reviewNextUnratedIndex(all, index);
    reviewKey = next >= 0 ? reviewItemKey(all[next]) : '';
    reviewRevisiting = false;
    renderReview(reviewStatus());
    el('test-generations-review').focus();
  }

  function renderReview(status) {
    if (!reviewDialogOpen() || reviewCatalogPending || reviewSessionLoading || reviewSessionLoadFailed) return;
    var dialog = el('test-generations-review');
    var host = el('test-generations-review-card');
    var position = el('test-generations-review-position');
    var all = reviewResults(status);
    var pending = reviewPendingResults(status);
    if (!reviewScope && !reviewBrowseCompleted && !reviewRevisiting &&
        !pending.length && advanceReviewSession()) return;
    var selectedSession = String(status && status.session || '');
    var sessionInfo = reviewSessionQueue.find(function (item) { return item.session === selectedSession; });
    el('test-generations-review-title').textContent = reviewScope
      ? 'Epoch ' + reviewScope.epoch + ' · ' + reviewDimensionLabel()
      : (sessionInfo ? sessionInfo.label + ' · ' : '') + reviewDimensionLabel();
    var session = String(status && status.session || '');
    if (reviewSession !== session) {
      reviewSession = session;
      reviewKey = '';
      reviewHistory = [];
      reviewRevisiting = false;
      reviewBrowseCompleted = false;
      host.replaceChildren();
      host.dataset.reviewKey = '';
    }
    var completed = all.filter(function (result) { return reviewRatingValue(result) > 0; });
    var pool = reviewBrowseCompleted ? completed : pending;
    var current = all.findIndex(function (result) { return reviewItemKey(result) === reviewKey; });
    if (current < 0 || (!reviewRevisiting && !pool.some(function (result) {
      return reviewItemKey(result) === reviewKey;
    }))) {
      current = pool.length ? all.findIndex(function (result) {
        return reviewItemKey(result) === reviewItemKey(pool[0]);
      }) : -1;
      reviewRevisiting = false;
    }
    var result = current >= 0 ? all[current] : null;
    reviewKey = result ? reviewItemKey(result) : '';
    var completeCount = all.length - pending.length;
    position.textContent = (all.length
      ? completeCount + ' of ' + all.length + ' rated · ' + pending.length + ' remaining'
      : 'No reviewable previews') + (reviewScope
        ? ' · ' + reviewScope.campaigns + ' Campaign frames (view only)' +
          (reviewScope.unavailable ? ' · ' + reviewScope.unavailable + ' unavailable' : '')
        : '');
    var previousPending = current > 0 && all.slice(0, current).some(function (item) { return reviewRatingValue(item) <= 0; });
    var completedIndex = completed.findIndex(function (item) { return reviewItemKey(item) === reviewKey; });
    dialog.querySelector('[data-test-review-previous]').disabled = reviewRatingPending ||
      (reviewBrowseCompleted ? completedIndex <= 0 : (!reviewHistory.length && !previousPending));
    dialog.querySelector('[data-test-review-next]').disabled = reviewRatingPending ||
      (reviewBrowseCompleted ? completedIndex < 0 || completedIndex >= completed.length - 1 :
        ((!reviewRevisiting && pending.length <= 1) || !pending.length));
    var completedToggle = el('test-generations-review-completed');
    completedToggle.classList.toggle('hidden', !reviewBrowseCompleted && !completeCount);
    completedToggle.textContent = reviewBrowseCompleted
      ? (pending.length ? 'Resume pending' : 'Done') : 'Revisit rated';
    var statusNode = el('test-generations-review-status');
    statusNode.textContent = !all.length ? (reviewScope
      ? 'No rateable Test renders in this epoch. Campaign frames remain in the collection.'
      : (reviewSessionQueue.length ? 'No pending results across sessions.' : 'Generate a Test session to begin.')) :
      reviewBrowseCompleted ? 'Revisiting saved ' + reviewDimensionLabel() + ' ratings.' :
      !pending.length && !reviewRevisiting ? (reviewScope
        ? reviewDimensionLabel() + ' complete. Switch dimensions or close.'
        : 'All sessions complete for ' + reviewDimensionLabel() + '.') :
      reviewRevisiting ? 'Revisiting a saved rating. Choose a new score to update it.' : '';
    var key = session + '|' + reviewDimensionId + '|' + (reviewBrowseCompleted ? 'completed' : 'pending') + '|' + reviewKey;
    if (host.dataset.reviewKey === key && host.firstElementChild) {
      if (result) {
        updateTestPreviewCardRating(host.firstElementChild, reviewRatingValue(result));
        if (!reviewScope) renderTestVlCard(host.firstElementChild, result, testVlCandidateScores(all));
      }
      return;
    }
    var previousVideo = host.querySelector('video');
    if (previousVideo) previousVideo.pause();
    host.replaceChildren();
    host.dataset.reviewKey = key;
    if (!result) {
      var empty = document.createElement('div');
      empty.className = 'test-generations-empty';
      empty.textContent = all.length ? (reviewBrowseCompleted
        ? 'No completed ratings for ' + reviewDimensionLabel() + '.'
        : 'All results rated for ' + reviewDimensionLabel() + '.') : 'No saved Test results to review.';
      host.appendChild(empty);
      return;
    }
    var cardStatus = reviewScope ? {
      session:result.session, settings:result.settings || {}, modelId:result.modelId
    } : status;
    var card = sharedTestCard(result, cardStatus, 'test-generations-result-card test-generations-review-item', true, false);
    host.appendChild(card);
    var ratingGroup = card.querySelector('.test-generations-result-rating');
    if (ratingGroup) {
      ratingGroup.setAttribute('aria-label', 'Rate ' + reviewDimensionLabel());
      ratingGroup.title = 'Keyboard: 1–5 to rate';
      ratingGroup.querySelectorAll('[data-test-rating]').forEach(function (star) {
        star.dataset.ratingDimension = reviewDimensionId;
      });
    }
    if (!reviewScope) renderTestVlCard(card, result, testVlCandidateScores(all));
    var video = card.querySelector('video');
    if (video) {
      video.muted = true;
      video.loop = true;
      video.autoplay = true;
      var playing = video.play();
      if (playing && typeof playing.catch === 'function') playing.catch(showError);
    }
  }

  function rateCurrentReview(value) {
    if (reviewRatingPending || reviewSessionLoading) return;
    var card = el('test-generations-review-card').querySelector('.test-generations-review-item');
    var star = card && card.querySelector('[data-test-rating="' + value + '"]');
    if (!star) return;
    reviewRatingPending = true;
    var savedSession = String(reviewScope ? (reviewStatus().results.find(function(item){return reviewItemKey(item)===reviewKey;}) || {}).session : currentStatus && currentStatus.session || '');
    var savedKey = reviewKey, savedDimension = reviewDimensionId;
    var serial = ++reviewSaveSerial;
    if (reviewScope) {
      var scope = reviewScope;
      reviewRequest('test_rate_result', {
        session:savedSession,mediaFile:String(star.dataset.mediaFile || ''),
        rating:value,dimensionId:savedDimension
      }).then(function(payload){
        if (reviewScope !== scope || serial !== reviewSaveSerial) return;
        scope.results.forEach(function(item){
          if (item.session !== savedSession || resultMediaFile(item) !== star.dataset.mediaFile) return;
          if (savedDimension === 'overall') item.rating = payload.rating;
          else item.dimensionRatings[savedDimension] = payload.rating;
        });
        reviewRatingPending = false;
        if (reviewDialogOpen() && reviewKey === savedKey && reviewDimensionId === savedDimension)
          advanceReviewToUnrated();
      }).catch(function(err){
        if (reviewScope === scope) {
          el('test-generations-review-status').textContent = 'Rating not saved: ' + String(err.message || err);
          showError(err);
        }
      }).finally(function(){
        if (reviewScope !== scope || serial !== reviewSaveSerial) return;
        reviewRatingPending = false;
      });
      return;
    }
    rateTestResult(star, function () {
      if (serial !== reviewSaveSerial) return;
      reviewRatingPending = false;
      if (reviewDialogOpen() && String(currentStatus.session || '') === savedSession &&
          reviewKey === savedKey && reviewDimensionId === savedDimension) {
        advanceReviewToUnrated();
      }
    }).finally(function () {
      if (serial !== reviewSaveSerial) return;
      reviewRatingPending = false;
      if (reviewDialogOpen()) renderReview(reviewStatus());
    });
  }

  function openFocusedReview() {
    var dialog = el('test-generations-review');
    if (dialog.open) return;
    reviewScope = null;
    resetReviewSessionQueue();
    reviewKey = '';
    reviewHistory = [];
    reviewRevisiting = false;
    reviewBrowseCompleted = false;
    reviewCatalogPending = true;
    var requestId = ++reviewCatalogRequest;
    var folder = String(launchFolder || '');
    var session = String(currentStatus && currentStatus.session || '');
    var button = el('test-generations-view-review-btn');
    button.classList.add('active');
    button.setAttribute('aria-expanded', 'true');
    el('test-generations-review-dimension').disabled = true;
    el('test-generations-review-add').disabled = true;
    el('test-generations-review-completed').classList.add('hidden');
    el('test-generations-review').querySelector('[data-test-review-previous]').disabled = true;
    el('test-generations-review').querySelector('[data-test-review-next]').disabled = true;
    el('test-generations-review-card').replaceChildren();
    el('test-generations-review-title').textContent = 'Focused Review';
    el('test-generations-review-position').textContent = 'Loading dimensions…';
    el('test-generations-review-status').textContent = '';
    dialog.showModal();
    dialog.focus();
    reviewRequest('test_rating_dimensions').then(function (catalog) {
      if (!dialog.open || requestId !== reviewCatalogRequest || folder !== String(launchFolder || '') ||
          session !== String(currentStatus && currentStatus.session || '')) return;
      setReviewDimensions(catalog);
      reviewCatalogPending = false;
      el('test-generations-review-dimension').disabled = false;
      el('test-generations-review-add').disabled = false;
      renderReview(reviewStatus());
    }).catch(function (error) {
      if (!dialog.open || requestId !== reviewCatalogRequest) return;
      el('test-generations-review-position').textContent = 'Could not load dimensions';
      el('test-generations-review-status').textContent = String(error.message || error);
      showError(error);
    });
  }

  function syncPreviewColumns() {
    var host = el('test-generations-results');
    var picker = el('test-generations-preview-columns');
    if (!host || !picker) throw new Error('Test Generations requires its preview grid column control.');
    picker.value = String(previewColumns);
    host.dataset.columns = String(previewColumns);
  }

  function setResultsView(mode) {
    resultsView = ['grid','compare','matrix'].includes(mode) ? mode : 'grid';
    el('test-generations-preview-columns-control').classList.toggle('hidden', resultsView !== 'grid');
    var gridBtn = el('test-generations-view-grid-btn');
    var compareBtn = el('test-generations-view-compare-btn');
    var matrixBtn = el('test-generations-view-matrix-btn');
    var matrix = el('test-generations-matrix');
    var grid = el('test-generations-results');
    var compare = el('test-generations-compare');
    gridBtn.classList.toggle('active', resultsView === 'grid');
    gridBtn.setAttribute('aria-selected', resultsView === 'grid' ? 'true' : 'false');
    compareBtn.classList.toggle('active', resultsView === 'compare');
    compareBtn.setAttribute('aria-selected', resultsView === 'compare' ? 'true' : 'false');
    matrixBtn.classList.toggle('active', resultsView === 'matrix');
    matrixBtn.setAttribute('aria-selected', resultsView === 'matrix' ? 'true' : 'false');
    matrix.classList.toggle('hidden', resultsView !== 'matrix');
    if (resultsView === 'matrix') {
      grid.replaceChildren();
      grid.dataset.resultScope = '';
    } else {
      matrix.querySelectorAll('video').forEach(function (video) { video.pause(); });
    }
    grid.classList.toggle('hidden', resultsView !== 'grid');
    compare.classList.toggle('hidden', resultsView !== 'compare');
    renderResults(currentStatus);
  }

  function syncCompareVideos(videos) {
    if (!videos || videos.length !== 2) return;
    var syncing = false;

    function mirror(source, target, action) {
      if (syncing) return;
      syncing = true;
      try {
        if (action === 'seek' && Math.abs(target.currentTime - source.currentTime) > 0.03) {
          target.currentTime = source.currentTime;
        }
        if (action === 'rate' && target.playbackRate !== source.playbackRate) {
          target.playbackRate = source.playbackRate;
        }
        if (action === 'play') {
          if (Math.abs(target.currentTime - source.currentTime) > 0.03) target.currentTime = source.currentTime;
          if (target.playbackRate !== source.playbackRate) target.playbackRate = source.playbackRate;
          if (target.paused) {
            var playPromise = target.play();
            if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(showError);
          }
        }
        if (action === 'pause') {
          if (Math.abs(target.currentTime - source.currentTime) > 0.03) target.currentTime = source.currentTime;
          if (!target.paused) target.pause();
        }
      } finally {
        syncing = false;
      }
    }

    videos.forEach(function (video, index) {
      var other = videos[index ? 0 : 1];
      video.addEventListener('play', function () { mirror(video, other, 'play'); });
      video.addEventListener('pause', function () { mirror(video, other, 'pause'); });
      video.addEventListener('seeked', function () { mirror(video, other, 'seek'); });
      video.addEventListener('ratechange', function () { mirror(video, other, 'rate'); });
    });
  }

  function resultEffectiveRating(result) {
    var values = [];
    var overall = Number(result && result.rating || 0);
    if (overall >= 1 && overall <= 5) values.push(overall);
    Object.values(result && result.dimensionRatings || {}).forEach(function (score) {
      var value = Number(score);
      if (value >= 1 && value <= 5) values.push(value);
    });
    return values.length ? values.reduce(function (a, b) { return a + b; }, 0) / values.length : 0;
  }

  // Session-local preview ordering; keep the saved Test order as the stable tie-breaker.
  // Candidate list sorting intentionally uses separate, cross-session aggregates.
  function sortedTestPreviewRows(results) {
    var rows = (results || []).map(function (result, index) {
      return { result: result, index: index, score: null };
    });
    if (previewSort === 'original') return rows;
    rows.forEach(function (row) {
      if (previewSort === 'rating') {
        var rating = resultEffectiveRating(row.result);
        if (rating > 0) row.score = { value: rating, count: 1 };
        return;
      }
      if (testVl.scope !== testVlScope(currentStatus)) return;
      var entry = testVl.entries[resultMediaFile(row.result)];
      if (!entry || entry.status !== 'done' || !Array.isArray(entry.comparison)) return;
      var score = testVlScore(entry.comparison, entry.ignoredGroups);
      if (score.count) row.score = { value: score.matches / score.count, count: score.count };
    });
    rows.sort(function (a, b) {
      if (!a.score || !b.score) {
        if (!a.score && !b.score) return a.index - b.index;
        return a.score ? -1 : 1;
      }
      return b.score.value - a.score.value ||
        (previewSort === 'vl' ? b.score.count - a.score.count : 0) ||
        a.index - b.index;
    });
    return rows;
  }

  // Reorder keyed cards rather than recreating media elements on normal refresh.
  function sortTestPreviewCards(status) {
    var host = el('test-generations-results');
    var results = status && Array.isArray(status.results) ? status.results : [];
    var failures = status && Array.isArray(status.failures) ? status.failures : [];
    var keys = sortedTestPreviewRows(results).map(function (row) {
      return resultMediaFile(row.result) || (String(row.result.sourceLoRA || 'result') + ':' + row.index);
    }).concat(failures.map(function (failure, index) {
      return 'failure:' + String(failure.sourceLoRA || 'result') + ':' + index;
    }));
    var byKey = Object.create(null);
    Array.prototype.forEach.call(host.querySelectorAll('.test-generations-result-card:not(.is-pending)'), function (card) {
      byKey[card.dataset.resultKey] = card;
    });
    var next = host.querySelector('.test-generations-result-card.is-pending');
    for (var index = keys.length - 1; index >= 0; index -= 1) {
      var card = byKey[keys[index]];
      if (!card) throw new Error('Test preview card is missing during sorting: ' + keys[index]);
      if (card.nextSibling !== next) host.insertBefore(card, next);
      next = card;
    }
  }

  function refreshTestPreviewOrder() {
    if (resultsView === 'grid') sortTestPreviewCards(currentStatus);
    else if (resultsView === 'compare') renderCompare(currentStatus);
    else if (resultsView === 'matrix') renderMatrix(currentStatus);

  }

  function comparePairs(status) {
    var results = sortedTestPreviewRows(status && Array.isArray(status.results) ? status.results : [])
      .map(function(row) { return row.result; });
    var variations = status && Array.isArray(status.variationCases) ? status.variationCases : [];
    if (!variations.length) {
      return results.slice(0, -1).map(function(result,index){return [result,results[index+1]];});
    }
    var byCandidate = new Map();
    results.forEach(function(result) {
      var key = result.kind === 'base' ? 'Base' : String(result.candidateFile || result.sourceLoRA || '');
      if (!byCandidate.has(key)) byCandidate.set(key,new Map());
      byCandidate.get(key).set(Number(result.variationIndex),result);
    });
    var candidateOrder=new Map();
    (status && status.candidates || []).forEach(function(candidate,index) {
      var key=candidate.kind === 'base' ? 'Base' : String(candidate.fileName || candidate.label || '');
      if(!candidateOrder.has(key)) candidateOrder.set(key,index);
    });
    var rows=Array.from(byCandidate.entries()).sort(function(a,b){
      return (candidateOrder.get(a[0]) == null ? 1e9 : candidateOrder.get(a[0])) -
        (candidateOrder.get(b[0]) == null ? 1e9 : candidateOrder.get(b[0]));
    }).map(function(entry){return entry[1];});
    var pairs=[];
    for(var row=0;row<rows.length-1;row++) {
      for(var col=0;col<variations.length;col++) {
        if(rows[row].has(col) && rows[row+1].has(col))
          pairs.push([rows[row].get(col),rows[row+1].get(col)]);
      }
    }
    return pairs;
  }

  function compareNavigationPairs(status) {
    var pairs = comparePairs(status);
    var session = String(status && status.session || '');
    if (compareSelection && compareSelection.session === session) {
      var names = compareSelection.files;
      var previous = pairs.findIndex(function (pair) {
        return resultMediaFile(pair[0]) === names[0] && resultMediaFile(pair[1]) === names[1];
      });
      if (previous === -1) {
        var results = status && status.results || [];
        var retained = names.map(function (name) {
          return results.find(function (result) { return resultMediaFile(result) === name; });
        });
        if (retained.every(Boolean)) pairs.splice(Math.min(compareSelection.index, pairs.length), 0, retained);
      }
    }
    return pairs;
  }

  function renderCompare(status, navigate) {
    var host = el('test-generations-compare');
    if (!host) return;
    var pairs = compareNavigationPairs(status);
    var results = status && Array.isArray(status.results) ? status.results : [];
    var resultFolder = String(status && status.resultFolder || '');
    var sessionName = String(status && status.session || '');
    var candidateScores = testVlCandidateScores(results);

    if (!pairs.length) {
      compareSelection = null;
      if (host.dataset.compareKey !== 'empty') {
        host.dataset.compareKey = 'empty';
        host.innerHTML = '<div class="test-generations-empty">At least two completed results are needed to compare.</div>';
      }
      return;
    }

    if (!navigate && compareSelection && compareSelection.session === sessionName) {
      var retainedIndex = pairs.findIndex(function (pair) {
        return resultMediaFile(pair[0]) === compareSelection.files[0] &&
          resultMediaFile(pair[1]) === compareSelection.files[1];
      });
      if (retainedIndex >= 0) compareIndex = retainedIndex;
    }
    compareIndex = Math.max(0, Math.min(compareIndex, pairs.length - 1));
    var pair = pairs[compareIndex];
    compareSelection = {session: sessionName, files: pair.map(resultMediaFile), index: compareIndex};
    if (navigate) {
      // Leaving a temporarily retained pair restores the normal pair sequence.
      pairs = compareNavigationPairs(status);
      compareIndex = pairs.findIndex(function (candidate) {
        return resultMediaFile(candidate[0]) === compareSelection.files[0] &&
          resultMediaFile(candidate[1]) === compareSelection.files[1];
      });
      compareSelection.index = compareIndex;
    }
    var compareKey = sessionName + '|' + pair.map(function (result, index) {
      return String(resultMediaFile(result) || result.sourceLoRA || ('result-' + (compareIndex + index)));
    }).join('|');
    if (String(host.dataset.compareKey || '') === compareKey && host.querySelector('.test-generations-compare-stage')) {
      var existingPrevious = host.querySelector('[data-compare-previous]');
      var existingNext = host.querySelector('[data-compare-next]');
      var existingPosition = host.querySelector('[data-compare-position]');
      if (existingPrevious) existingPrevious.disabled = compareIndex <= 0;
      if (existingNext) existingNext.disabled = compareIndex >= pairs.length - 1;
      if (existingPosition) existingPosition.textContent = (compareIndex + 1) + ' / ' + pairs.length;
      return;
    }

    host.innerHTML = '';
    host.dataset.compareKey = compareKey;
    var stage = document.createElement('div');
    stage.className = 'test-generations-compare-stage';
    var videos = [];

    pair.forEach(function (result) {
      var item = sharedTestCard(result, status, 'test-generations-compare-item', true);

      var preview = item.querySelector('video');
      if (preview) videos.push(preview);
      renderTestVlCard(item, result, candidateScores);
      stage.appendChild(item);
    });

    var controls = document.createElement('div');
    controls.className = 'test-generations-compare-controls';

    var previous = document.createElement('button');
    previous.type = 'button';
    previous.className = 'review-captions-btn';
    previous.dataset.comparePrevious = '1';
    previous.disabled = compareIndex <= 0;
    previous.textContent = 'Previous';

    var position = document.createElement('span');
    position.dataset.comparePosition = '1';
    position.textContent = (compareIndex + 1) + ' / ' + pairs.length;

    var next = document.createElement('button');
    next.type = 'button';
    next.className = 'review-captions-btn';
    next.dataset.compareNext = '1';
    next.disabled = compareIndex >= pairs.length - 1;
    next.textContent = 'Next';

    controls.appendChild(previous);
    controls.appendChild(position);
    controls.appendChild(next);
    host.appendChild(stage);
    host.appendChild(controls);
    if (videos.length === pair.length) syncCompareVideos(videos);
  }

  function renderResults(status) {
    if (reviewDialogOpen()) renderReview(reviewScope ? reviewStatus() : (status || {}));
    if (resultsView === 'matrix') {
      renderMatrix(status || {});
      syncTestVlControls();
      return;
    }
    if (resultsView === 'compare') {
      renderCompare(status || {});
      syncTestVlControls();
      return;
    }
    var host = el('test-generations-results');
    if (!host) return;
    var results = status && Array.isArray(status.results) ? status.results : [];
    var candidateScores = testVlCandidateScores(results);
    var failures = status && Array.isArray(status.failures) ? status.failures : [];
    var total = Number(status && status.total || (prepared && prepared.count) || 0);
    var resultFolder = String(status && status.resultFolder || '');
    var sessionName = String(status && status.session || '');
    var live = status && (status.status === 'running' || status.status === 'stopping');
    var resultScope = sessionName + '|' + resultFolder;
    var priorScope = String(host.dataset.resultScope || '');

    if (priorScope !== resultScope) {
      host.innerHTML = '';
      host.dataset.resultScope = resultScope;
    }

    var cards = new Map(Array.prototype.map.call(
      host.querySelectorAll('.test-generations-result-card:not(.is-pending)'),
      function (card) { return [String(card.dataset.resultKey || ''), card]; }
    ));

    var validKeys = results.map(function (result, index) {
      var mediaFile = resultMediaFile(result);
      return mediaFile || (String(result.sourceLoRA || 'result') + ':' + index);
    }).concat(failures.map(function (failure, index) {
      return 'failure:' + String(failure.sourceLoRA || 'result') + ':' + index;
    }));
    var valid = new Set(validKeys);
    cards.forEach(function (card, key) {
      if (!valid.has(key)) {
        card.remove();
        cards.delete(key);
      }
    });

    var empty = host.querySelector('.test-generations-empty');
    if ((results.length || failures.length || live) && empty) empty.remove();

    results.forEach(function (result, index) {
      var mediaFile = resultMediaFile(result);
      var resultKey = mediaFile || (String(result.sourceLoRA || 'result') + ':' + index);
      var existing = cards.get(resultKey);
      if (existing) {
        existing.dataset.testCandidateFile = candidateFileForResult(result);
        syncResultElapsed(existing, result, false);
        renderTestVlCard(existing, result, candidateScores);
        return;
      }

      var card = sharedTestCard(result, status, 'test-generations-result-card', false);
      card.dataset.resultKey = resultKey;
      card.dataset.testCandidateFile = candidateFileForResult(result);
      cards.set(resultKey, card);
      renderTestVlCard(card, result, candidateScores);

      var pending = host.querySelector('.test-generations-result-card.is-pending');
      host.insertBefore(card, pending || null);
    });

    failures.forEach(function (failure, index) {
      var failureKey = 'failure:' + String(failure.sourceLoRA || 'result') + ':' + index;
      var diagnosticKey = String(status && status.session || '') + ':' + failureKey + ':' + String(failure.error || '');
      if (!reportedFailureKeys.has(diagnosticKey)) {
        reportedFailureKeys.add(diagnosticKey);
        reportConsoleError(
          'Test Generations',
          new Error(
            (String(failure.sourceLoRA || failure.candidateFile || 'Generation') + ': ') +
            String(failure.error || 'Generation failed.')
          )
        );
      }
      var existing = cards.get(failureKey);
      if (existing) {
        existing.dataset.testCandidateFile = candidateFileForResult(failure);
        syncResultElapsed(existing, failure, true);
        return;
      }

      var card = sharedTestCard(failure, status, 'test-generations-result-card is-failed', false, true);
      card.dataset.resultKey = failureKey;
      card.dataset.testCandidateFile = candidateFileForResult(failure);
      cards.set(failureKey, card);

      var pending = host.querySelector('.test-generations-result-card.is-pending');
      host.insertBefore(card, pending || null);
    });

    var pending = host.querySelector('.test-generations-result-card.is-pending');
    if (live && (results.length + failures.length) < total) {
      if (!pending) {
        pending = document.createElement('article');
        pending.className = 'test-generations-result-card is-pending';

        var pendingPlaceholder = document.createElement('div');
        pendingPlaceholder.className = 'test-generations-preview-placeholder';
        pendingPlaceholder.textContent = 'Generating…';
        pending.appendChild(pendingPlaceholder);

        var pendingFooter = document.createElement('div');
        pendingFooter.className = 'test-generations-result-footer';
        var pendingPrimary = document.createElement('div');
        pendingPrimary.className = 'test-generations-result-primary';
        var pendingLabel = document.createElement('div');
        pendingLabel.className = 'test-generations-result-name';
        pendingPrimary.appendChild(pendingLabel);
        var pendingTiming = document.createElement('span');
        pendingTiming.className = 'test-generations-result-elapsed';
        pendingPrimary.appendChild(pendingTiming);
        pendingFooter.appendChild(pendingPrimary);
        pending.appendChild(pendingFooter);

        host.appendChild(pending);
      }
      pending.querySelector('.test-generations-result-name').textContent = String(status.current || 'Next LoRA');
      pending.querySelector('.test-generations-preview-placeholder').textContent = status.status === 'stopping' ? 'Stopping…' : 'Generating…';
    } else if (pending) {
      pending.remove();
    }
    syncGridCandidateSelection();
    sortTestPreviewCards(status);
    syncPendingElapsed(status);
    syncTestVlControls();

    if (!results.length && !failures.length && !live && !host.querySelector('.test-generations-result-card')) {
      host.innerHTML = '<div class="test-generations-empty">Generated previews will appear here.</div>';
    }

  }

  function syncActiveRunControls(status) {
    var runBtn = el('test-generations-run-btn');
    if (runBtn) {
      var supported = isTestModelSupported();
      var selectedCount = selectedCandidateFiles().length;
      runBtn.disabled = !prepared || !prepared.count || !selectedCount || !supported;
      runBtn.title = !supported
        ? 'Test Generations is not available for the selected Base Model.'
        : !selectedCount
          ? 'Select at least one LoRA to run tests.'
          : 'Queue Test sessions.';
    }
  }

  var TEST_PROMPT_COLOR_SWATCHES = {
    'black': '#111111',
    'white': '#f4f4f4',
    'gray': '#808080',
    'grey': '#808080',
    'silver': '#c0c0c0',
    'red': '#d13c3c',
    'dark red': '#8b0000',
    'burgundy': '#800020',
    'maroon': '#800000',
    'orange': '#e8892f',
    'yellow': '#e0c43b',
    'gold': '#d4af37',
    'green': '#3f8f5f',
    'dark green': '#1f5f3b',
    'forest green': '#228b22',
    'olive': '#808000',
    'olive green': '#6b7d2a',
    'lime': '#63b32e',
    'lime green': '#63b32e',
    'blue': '#3e73c7',
    'light blue': '#8ecae6',
    'sky blue': '#87ceeb',
    'dark blue': '#234f8a',
    'navy': '#000080',
    'navy blue': '#000080',
    'royal blue': '#4169e1',
    'teal': '#218a8a',
    'turquoise': '#40b8b3',
    'cyan': '#2ab7ca',
    'purple': '#7b4bb7',
    'violet': '#8f5cc7',
    'lavender': '#b8a1d9',
    'magenta': '#c33ca6',
    'pink': '#e979a6',
    'light pink': '#f1a7c3',
    'hot pink': '#e84a9b',
    'peach': '#f0b38f',
    'brown': '#8b5a3c',
    'tan': '#c49a6c',
    'beige': '#d8c7a5',
    'cream': '#eee1bd',
    'platinum blonde': '#e5dfc8',
    'strawberry blonde': '#c98262',
    'dirty blonde': '#b7a16b',
    'blonde': '#d8bd72',
    'blond': '#d8bd72',
    'auburn': '#8b4a2f',
    'brunette': '#5a3825',
    'skin-colored': '#c99a7a',
    'skin colored': '#c99a7a',
    'colorful': 'linear-gradient(90deg, #d13c3c, #e0c43b, #3f8f5f, #3e73c7, #7b4bb7)',
    'multicolored': 'linear-gradient(90deg, #d13c3c, #e0c43b, #3f8f5f, #3e73c7, #7b4bb7)',
    'multi-colored': 'linear-gradient(90deg, #d13c3c, #e0c43b, #3f8f5f, #3e73c7, #7b4bb7)'
  };
  var TEST_PROMPT_COLOR_TERMS = Object.keys(TEST_PROMPT_COLOR_SWATCHES).sort(function (a, b) {
    return b.length - a.length;
  });
  var TEST_PROMPT_COLOR_PATTERN = '\\b(?:' + TEST_PROMPT_COLOR_TERMS.map(function (value) {
    return value.replace(/\s+/g, '\\s+');
  }).join('|') + ')\\b';
  var TEST_PROMPT_HAIR_STYLES = [
    'shoulder-length', 'waist-length', 'chin-length', 'slicked back', 'tied back',
    'high ponytail', 'low ponytail', 'messy bun', 'pixie cut', 'ponytail',
    'pigtails', 'braided', 'braids', 'bangs', 'fringe', 'curly', 'straight',
    'wavy', 'long', 'short', 'bob', 'bun', 'loose'
  ];
  var TEST_PROMPT_ACCESSORIES = [
    'hoop earrings', 'bow tie', 'hair clip', 'sunglasses', 'eyeglasses', 'glasses',
    'earrings', 'necklace', 'choker', 'bracelet', 'wristwatch', 'headband', 'beanie',
    'handbag', 'backpack', 'gloves', 'scarf', 'belt', 'purse', 'brooch', 'rings',
    'ring', 'hat', 'cap'
  ];
  var TEST_PROMPT_SCENE_OBJECTS = [
    'curtains', 'curtain', 'blanket', 'bookshelf', 'bookshelves',
    'nightstand', 'countertop', 'television', 'paintings', 'painting', 'posters',
    'poster', 'pillows', 'pillow', 'cushions', 'cushion', 'windows', 'window',
    'doors', 'door', 'mirror', 'sofa', 'couch', 'chairs', 'chair', 'table',
    'desk', 'bed', 'lamps', 'lamp', 'rug', 'carpet', 'shelves', 'shelf',
    'plants', 'plant', 'dresser', 'wardrobe', 'stools', 'stool', 'tv'
  ];

  function promptColorMatches(text) {
    var matches = [];
    var pattern = new RegExp(TEST_PROMPT_COLOR_PATTERN, 'gi');
    var match;
    while ((match = pattern.exec(String(text || ''))) !== null) {
      matches.push({
        color: String(match[0] || '').toLowerCase(),
        index: match.index,
        end: match.index + match[0].length
      });
    }
    return matches;
  }

  function cleanPromptColorTarget(value, hasNextColor) {
    var target = String(value || '')
      .replace(/^[\s,:;()\[\]{}\u2013\u2014-]+/, '')
      .replace(/[\s,:;()\[\]{}\u2013\u2014-]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (hasNextColor) {
      target = target.replace(/\s+(?:with|and|or|plus|&)\s*$/i, '').trim();
      target = target.replace(/^(?:with|and|or|plus|&)$/i, '').trim();
    }
    target = target.replace(/^(?:a|an|the)\s+/i, '');
    target = target.replace(/\s+(?:who|that|which|while|where|when)\b.*$/i, '').trim();
    target = target.replace(/\s+(?:standing|sitting|walking|holding|wearing|creating)\b.*$/i, '').trim();
    var hasMatchingTarget = /\s+(?:and|with)\s+(?:(?:a|an|the)\s+)?matching\s+/i.test(target);
    if (!hasMatchingTarget) {
      target = target.replace(/\s+(?:with|in|on|at|near|beside|behind|under|over|against|inside|outside|by|from)\b.*$/i, '').trim();
      var words = target.split(/\s+/).filter(Boolean);
      if (words.length > 5) target = words.slice(0, 5).join(' ');
    }
    return target;
  }

  function expandMatchingPromptColorTargets(color, target, phrase) {
    var match = String(target || '').match(/^(.+?)\s+(?:and|with)\s+(?:(?:a|an|the)\s+)?matching\s+(.+)$/i);
    if (!match) return [{ color: color, target: target, phrase: phrase }];
    return [
      { color: color, target: cleanPromptColorTarget(match[1], false), phrase: phrase },
      { color: color, target: cleanPromptColorTarget(match[2], false), phrase: phrase }
    ];
  }

  function extractPromptColorTargets(prompt) {
    var targets = [];
    var seen = {};
    var clausePattern = /[^,;.!?\n:]+/g;
    var source = String(prompt || '');
    var clauseMatch;

    while ((clauseMatch = clausePattern.exec(source)) !== null) {
      var clause = String(clauseMatch[0] || '').trim();
      if (!clause) continue;
      var matches = promptColorMatches(clause);
      if (!matches.length) continue;

      var phrase = clause;
      var parsed = matches.map(function (match, index) {
        var next = matches[index + 1];
        return {
          color: match.color,
          target: cleanPromptColorTarget(
            clause.slice(match.end, next ? next.index : clause.length),
            !!next
          ),
          phrase: phrase,
          index: clauseMatch.index + match.index
        };
      });

      parsed.forEach(function (item, index) {
        if (item.target || index >= parsed.length - 1) return;
        var bridge = clause.slice(matches[index].end, matches[index + 1].index)
          .replace(/[\s\u2013\u2014/&-]+/g, ' ')
          .trim()
          .toLowerCase();
        if (bridge === 'and' || bridge === 'or') item.target = parsed[index + 1].target;
      });

      parsed.forEach(function (item) {
        if (!item.target) return;
        expandMatchingPromptColorTargets(item.color, item.target, item.phrase).forEach(function (expanded) {
          if (!expanded.target) return;
          var key = expanded.color + '|' + expanded.target.toLowerCase();
          if (seen[key]) return;
          seen[key] = true;
          expanded.index = item.index;
          expanded.swatch = TEST_PROMPT_COLOR_SWATCHES[expanded.color] || '#808080';
          targets.push(expanded);
        });
      });
    }

    return targets;
  }

  function promptClauseAt(source, index) {
    var text = String(source || '');
    var start = index;
    var end = index;
    while (start > 0 && !/[,.!?;\n:]/.test(text.charAt(start - 1))) start -= 1;
    while (end < text.length && !/[,.!?;\n:]/.test(text.charAt(end))) end += 1;
    return text.slice(start, end).trim();
  }

  function promptTermMatches(source, term) {
    var pattern = String(term || '').replace(/\s+/g, '\\s+');
    var regex = new RegExp('\\b' + pattern + '\\b', 'gi');
    var matches = [];
    var match;
    while ((match = regex.exec(String(source || ''))) !== null) {
      matches.push({ index: match.index, end: match.index + match[0].length, text: match[0] });
    }
    return matches;
  }

  function extractNamedPromptItems(prompt, terms, type) {
    var source = String(prompt || '');
    var items = [];
    var occupied = [];
    terms.slice().sort(function (a, b) { return b.length - a.length; }).forEach(function (term) {
      promptTermMatches(source, term).forEach(function (match) {
        var overlaps = occupied.some(function (range) {
          return match.index < range.end && match.end > range.start;
        });
        if (overlaps) return;
        occupied.push({ start: match.index, end: match.end });
        items.push({
          type: type,
          target: String(match.text || '').toLowerCase(),
          color: '',
          detail: '',
          phrase: promptClauseAt(source, match.index),
          index: match.index
        });
      });
    });
    return items.sort(function (a, b) { return a.index - b.index; });
  }

  function extractHairPromptItems(prompt) {
    var source = String(prompt || '');
    var items = [];
    promptTermMatches(source, 'hair').forEach(function (match) {
      var clause = promptClauseAt(source, match.index);
      var hairOffset = clause.toLowerCase().indexOf('hair');
      var before = hairOffset >= 0 ? clause.slice(0, hairOffset) : '';
      var after = hairOffset >= 0 ? clause.slice(hairOffset + 4) : '';
      var attributeTerms = TEST_PROMPT_COLOR_TERMS.concat(TEST_PROMPT_HAIR_STYLES).sort(function (a, b) {
        return b.length - a.length;
      });
      var directTerms = [];

      attributeTerms.forEach(function (term) {
        promptTermMatches(before, term).forEach(function (termMatch) {
          var tail = before.slice(termMatch.index);
          attributeTerms.forEach(function (candidate) {
            var candidatePattern = String(candidate).replace(/\s+/g, '\\s+');
            tail = tail.replace(new RegExp('\\b' + candidatePattern + '\\b', 'gi'), ' ');
          });
          if (!tail.replace(/[\s\u2013\u2014-]+/g, '')) {
            directTerms.push({ term: term.toLowerCase(), index: termMatch.index });
          }
        });
      });

      directTerms.sort(function (a, b) { return a.index - b.index; });
      var directColors = directTerms.filter(function (item) {
        return Object.prototype.hasOwnProperty.call(TEST_PROMPT_COLOR_SWATCHES, item.term);
      });
      var directStyles = directTerms.filter(function (item) {
        return TEST_PROMPT_HAIR_STYLES.indexOf(item.term) >= 0;
      }).map(function (item) { return item.term; });

      var afterStyle = String(after || '').match(/^\s*(tied back|slicked back)\b/i);
      if (!afterStyle) {
        afterStyle = String(after || '').match(/^\s*(?:(?:is\s+)?(?:worn|styled|pulled|tied)\s+)?(?:(?:in|into)\s+(?:a\s+)?)?(high ponytail|low ponytail|messy bun|ponytail|pigtails|pixie cut|bun|braids|braided)\b/i);
      }
      if (afterStyle && directStyles.indexOf(afterStyle[1].toLowerCase()) < 0) {
        directStyles.push(afterStyle[1].toLowerCase());
      }

      items.push({
        type: 'Hair',
        target: 'hair',
        color: directColors.length ? directColors[directColors.length - 1].term : '',
        detail: directStyles.join(' '),
        phrase: clause,
        index: match.index
      });
    });
    return items;
  }

  function normalizedPromptTarget(value) {
    return String(value || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function promptTargetsMatch(first, second) {
    return normalizedPromptTarget(first) === normalizedPromptTarget(second);
  }

  function classifyColorTarget(target) {
    var normalized = normalizedPromptTarget(target);
    if (normalized === 'hair' || normalized.indexOf('hair ') === 0) return 'Hair';
    if (TEST_PROMPT_ACCESSORIES.some(function (term) { return promptTargetsMatch(normalized, term); })) return 'Accessory';
    if (TEST_PROMPT_SCENE_OBJECTS.some(function (term) { return promptTargetsMatch(normalized, term); })) return 'Scene';
    return 'Colour';
  }

  function extractPromptExpectations(prompt) {
    var source = String(prompt || '');
    var items = []
      .concat(extractHairPromptItems(source))
      .concat(extractNamedPromptItems(source, TEST_PROMPT_ACCESSORIES, 'Accessory'))
      .concat(extractNamedPromptItems(source, TEST_PROMPT_SCENE_OBJECTS, 'Scene'));

    extractPromptColorTargets(source).forEach(function (colorItem) {
      var type = classifyColorTarget(colorItem.target);
      var existing = items.find(function (item) {
        if (item.type !== type) return false;
        return promptTargetsMatch(item.target, colorItem.target);
      });
      if (existing) {
        var colors = String(existing.color || '').split(' + ').filter(Boolean);
        if (colors.indexOf(colorItem.color) < 0) colors.push(colorItem.color);
        existing.color = colors.join(' + ');
        if (colors.length === 1) {
          existing.swatch = colorItem.swatch;
        } else {
          var swatches = colors.map(function (color) {
            var value = TEST_PROMPT_COLOR_SWATCHES[color] || '#808080';
            return value.indexOf('gradient(') >= 0 ? '#808080' : value;
          });
          existing.swatch = 'linear-gradient(90deg, ' + swatches.join(', ') + ')';
        }
        if (!existing.phrase) existing.phrase = colorItem.phrase;
        return;
      }
      items.push({
        type: type,
        target: colorItem.target,
        color: colorItem.color,
        swatch: colorItem.swatch,
        detail: '',
        phrase: colorItem.phrase,
        index: colorItem.index
      });
    });

    var seen = {};
    return items
      .filter(function (item) {
        var key = item.type + '|' + normalizedPromptTarget(item.target) + '|' + String(item.color || '') + '|' + String(item.detail || '');
        if (seen[key]) return false;
        seen[key] = true;
        return true;
      })
      .sort(function (a, b) { return a.index - b.index; });
  }

  function escapePromptExpectationTitle(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderPromptExpectations(prompt) {
    var items = extractPromptExpectations(prompt);
    if (!items.length) {
      return '<div class="test-generations-prompt-expectations">' +
        '<strong>Prompt expectations</strong>' +
        '<div class="test-generations-expectation-empty">No direct prompt attributes found.</div>' +
        '</div>';
    }
    return '<div class="test-generations-prompt-expectations">' +
      '<strong>Prompt expectations</strong>' +
      '<div class="test-generations-expectation-table">' +
      '<div class="test-generations-expectation-head"><span>Type</span><span>Target</span><span>Colour</span><span>Detail</span></div>' +
      items.map(function (item) {
        var swatch = item.color
          ? '<i class="test-generations-color-swatch" style="--test-color-swatch:' +
            (item.swatch || TEST_PROMPT_COLOR_SWATCHES[item.color] || '#808080') + '"></i>'
          : '';
        return '<div class="test-generations-expectation-row" title="' + escapePromptExpectationTitle(item.phrase) + '">' +
          '<span class="test-generations-expectation-type">' + escapeHtml(item.type) + '</span>' +
          '<span class="test-generations-expectation-target">' + escapeHtml(item.target) + '</span>' +
          '<span class="test-generations-expectation-color">' + swatch + escapeHtml(item.color || '—') + '</span>' +
          '<span class="test-generations-expectation-detail">' + escapeHtml(item.detail || '—') + '</span>' +
          '</div>';
      }).join('') +
      '</div>' +
      '<small>Only direct prompt correlations are shown. Hover a row for its full phrase.</small>' +
      '</div>';
  }


  function normalizeTestSamplingMode(value) {
    var mode = String(value || 'classic');
    if (mode === 'current' || mode === 'single' || mode === 'turbo') return 'classic';
    if (mode === 'no_turbo') return 'quality';
    return mode;
  }

  function sessionMetaText(status) {
    if (!status || !status.session) return '';
    var parts = [];
    var modelId = String(status.modelId || status.model || '');
    var model = supportedTestModels[modelId] || {};
    var settings = status.settings && typeof status.settings === 'object' ? status.settings : status;
    if (String(status.name || '').trim()) parts.push(String(status.name).trim());
    parts.push(sessionLabel(status.session));
    if (String(model.label || '').trim()) parts.push(String(model.label).trim());
    if (settings.aspectRatio) parts.push(String(settings.aspectRatio));
    if (settings.megapixels !== undefined && settings.megapixels !== null && settings.megapixels !== '') parts.push(String(settings.megapixels) + ' MP');
    if (settings.duration !== undefined && settings.duration !== null && settings.duration !== '') parts.push(String(settings.duration) + 's');
    if (modelId === 'minimax_h3') {
      var mode = String(settings.samplingMode || 'turbo');
      parts.push(status.workflowLabel || workflowModeLabel([], mode));
    }
    if (settings.dimensions) parts.push(String(settings.dimensions).trim());
    if (settings.seed !== undefined && settings.seed !== null && settings.seed !== '') parts.push('Seed ' + String(settings.seed));
    return parts.join(' · ');
  }

  function renderSessionMeta(status) {
    var wildcardTagline = el('test-generations-wildcard-tagline');
    var infoBtn = el('test-generations-session-info-btn');
    var details = el('test-generations-session-details');
    var hasSession = !!(status && status.session);
    if (!wildcardTagline) throw new Error('Test wildcard tagline is missing.');
    var exhaustive = hasSession && Array.isArray(status.variationCases) && status.variationCases.length > 0;
    var values = hasSession ? (exhaustive ? status.fixedWildcardValues : status.wildcardValues) : [];
    var summary = hasSession ? (exhaustive ? status.fixedWildcardSummary : status.wildcardSummary) : [];
    var wildcardValues = Array.isArray(values)
      ? values.map(function (value) { return String(value || '').trim(); }).filter(Boolean)
      : [];
    var wildcardSummary = Array.isArray(summary)
      ? summary.map(function (value) { return String(value || '').trim(); }).filter(Boolean)
      : [];
    var wildcardHeader = wildcardSummary.length ? wildcardSummary : wildcardValues;
    wildcardTagline.textContent = wildcardHeader.join(' · ');
    wildcardTagline.classList.toggle('hidden', !wildcardHeader.length);
    wildcardTagline.title = wildcardValues.length
      ? (exhaustive ? 'Fixed wildcard choices: ' : 'All resolved wildcard choices: ') + wildcardValues.join(' · ')
      : '';
    if (infoBtn) infoBtn.classList.toggle('hidden', !hasSession);
    if (!details) return;
    if (!hasSession) {
      details.classList.add('hidden');
      if (lastSessionDetailsMarkup !== '') {
        details.innerHTML = '';
        lastSessionDetailsMarkup = '';
      }
      if (infoBtn) {
        infoBtn.textContent = 'Details';
        infoBtn.setAttribute('aria-expanded', 'false');
        infoBtn.title = 'View frozen session settings and resolved prompt';
        infoBtn.setAttribute('aria-label', infoBtn.title);
      }
      return;
    }
    if (infoBtn) {
      var expanded = !details.classList.contains('hidden');
      infoBtn.textContent = expanded ? '×' : 'Details';
      infoBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      var sessionMeta = sessionMetaText(status);
      infoBtn.title = expanded
        ? 'Close session details'
        : (sessionMeta ? sessionMeta + ' — View frozen session settings and resolved prompt' : 'View frozen session settings and resolved prompt');
      infoBtn.setAttribute('aria-label', expanded ? 'Close session details' : 'View frozen session settings and resolved prompt');
    }
    var resolvedPrompt = String(status.resolvedPrompt || status.prompt || '');
    var sourcePrompt = String(status.sourcePrompt || '');
    var markup = [
      '<div class="test-generations-session-info-grid">',
      renderPromptExpectations(resolvedPrompt),
      '<div class="test-generations-session-prompts">',
      '<div class="test-generations-session-prompt"><strong>Resolved prompt</strong><pre>' + escapeHtml(resolvedPrompt || '—') + '</pre></div>',
      '<div class="test-generations-session-prompt"><strong>Source prompt</strong><pre>' + escapeHtml(sourcePrompt || '—') + '</pre></div>',
      (Array.isArray(status.variationCases) && status.variationCases.length
        ? '<details class="test-generations-session-prompt"><summary>Variation prompts</summary>' +
          status.variationCases.map(function (variation, index) {
            return '<div><strong>' + escapeHtml(String(variation.label || 'Variation ' + (index + 1))) +
              '</strong><pre>' + escapeHtml(String(variation.prompt || '')) + '</pre></div>';
          }).join('') + '</details>' : ''),
      '</div>',
      '</div>'
    ].join('');
    if (markup !== lastSessionDetailsMarkup) {
      details.innerHTML = markup;
      lastSessionDetailsMarkup = markup;
    }
  }

  function selectSessionStatus(status) {
    // The selected preview is owned by navigation, never by polling.
    ++sessionSelectionVersion;
    pendingSessionSelection = '';
    status = status || {};
    if (testStatusHasPendingWork(status)) showSessionError = true;
    var nextSession = String(status.session || '');
    if (nextSession !== currentSession) {
      compareIndex = 0;
      compareSelection = null;
    }
    currentSession = nextSession;
    currentSessionFolder = currentSession ? String(launchFolder || '') : '';
    currentSessionModel = currentSession
      ? String(status.modelId || status.model || currentTestModelId() || '')
      : '';

    renderStatus(status);
  }

  function testResultsSnapshot(status) {
    status = status || {};
    return JSON.stringify([status.session, status.resultFolder, status.results, status.failures,
      status.candidates, status.variationCases, status.sweepWeights, status.settings, status.modelId,
      status.workflowLabel, status.resolvedPrompt, status.prompt, status.wildcardSummary,
      status.wildcardEvaluationGroups, status.testVision, status.total, status.status, status.current]);
  }

  function renderStatus(status) {
    var previousScope = testVlScope(currentStatus);
    var resultsChanged = testResultsSnapshot(currentStatus) !== testResultsSnapshot(status);
    var elapsedChanged = Number(currentStatus.candidateStartedAt || 0) !== Number(status && status.candidateStartedAt || 0);
    currentStatus = status || {};
    if (previousScope !== testVlScope(currentStatus)) {
      el('test-generations-vl-detail').classList.add('hidden');
    }
    restoreTestVl(currentStatus);
    syncActiveRunControls(status || {});
    syncSessionSelection();
    var statusEl = el('test-generations-status');
    var errorEl = el('test-generations-error');
    var live = status && (status.status === 'running' || status.status === 'stopping');
    if (statusEl) statusEl.textContent = live ? '' : statusText(status);
    if (errorEl) {
      var sessionError = showSessionError && status && status.error ? String(status.error) : '';
      var vlErrors = status && Array.isArray(status.autoVlErrors) ? status.autoVlErrors : [];
      errorEl.textContent = [sessionError].concat(vlErrors.map(function (message) {
        return 'Automatic VL: ' + String(message);
      })).filter(Boolean).join('\n');
      errorEl.classList.toggle('hidden', !errorEl.textContent);
    }
    renderSessionMeta(status || {});
    syncVisibleSessionProgress(status || {});
    if (resultsChanged || previousScope !== testVlScope(currentStatus)) {
      renderResults(status || {});
      syncTestVlCards();
    } else if (elapsedChanged) syncPendingElapsed(currentStatus);
    var evidenceKey = JSON.stringify([
      String(status && status.session || ''),
      (status && Array.isArray(status.results) ? status.results : []).map(function (item) {
        return String(item.mediaFile || item.outputVideo || '');
      }),
      String(status && status.status || '')
    ]);
    if (evidenceKey !== lastPublishedPreviewKey) {
      lastPublishedPreviewKey = evidenceKey;
      window.dispatchEvent(new CustomEvent('webcap:test-preview-updated'));
    }
  }

  function refreshSelectedStatus(status) {
    if (JSON.stringify(status || {}) !== JSON.stringify(currentStatus || {})) renderStatus(status);
  }

  function testStatusHasPendingWork(status) {
    if (!status) return false;
    return ['starting', 'queued', 'running', 'stopping'].indexOf(
      String(status.status || '').toLowerCase()
    ) !== -1;
  }

  function pollStatus() {
    if (pollTimer) clearTimeout(pollTimer);
    if (!isOpen()) return;
    var generation = openGeneration;
    var version = ++pollVersion;
    var selectionVersion = sessionSelectionVersion;
    var selectedSession = currentSession;
    var selectionPending = !!pendingSessionSelection;
    function currentPoll() {
      return generation === openGeneration && version === pollVersion && isOpen();
    }
    function currentPreview() {
      return currentPoll() && !selectionPending && selectionVersion === sessionSelectionVersion &&
        selectedSession === currentSession;
    }
    request('test_status', { modelId: currentTestModelId() }).then(function (status) {
      if (!currentPoll()) return;
      syncActiveRunControls(status);
      refreshActivityButtonIfDue(15000);
      var activeSession = String(status && status.session || '');
      var selectedPreviewLive = !!(
        currentSession &&
        currentSession !== activeSession &&
        currentStatus &&
        String(currentStatus.session || '') === currentSession &&
        testStatusHasPendingWork(currentStatus)
      );
      var previewRefresh = Promise.resolve();

      if (currentPreview()) {
        if (currentSession === activeSession) {
          if (testStatusHasPendingWork(status)) showSessionError = true;
          refreshSelectedStatus(status);
        } else if (selectedPreviewLive) {
          previewRefresh = request('test_open_session', { session: selectedSession }).then(function (selectedStatus) {
            if (currentPreview()) refreshSelectedStatus(selectedStatus);
          }).catch(function (err) {
            if (currentPreview()) showError(err);
          });
        }
      }
      // A different running session may update its own history row, not the viewed preview.
      if (activeSession && activeSession !== currentSession) syncVisibleSessionProgress(status);

      return previewRefresh.then(function () {
        if (!currentPoll()) return;
        if (testStatusHasPendingWork(status) || testStatusHasPendingWork(currentStatus)) {
          // Running sessions need library updates even after the pending queue empties.
          refreshSessionsIfDue(10000).catch(showError);
          pollTimer = setTimeout(pollStatus, 4000);
          return null;
        }
        return refreshSessions().then(function () {
          if (queuedTestJobs.length && currentPoll()) pollTimer = setTimeout(pollStatus, 8000);
        });
      });
    }).catch(function (err) { if (currentPoll()) showError(err); });
  }

  function showError(err) {
    reportConsoleError('Test Generations', err);
    var errorEl = el('test-generations-error');
    if (errorEl) {
      errorEl.textContent = String(err && err.message ? err.message : err);
      errorEl.classList.remove('hidden');
    }
  }

  function closePane() {
    if (reviewDialogOpen()) el('test-generations-review').close();
    window.runAnalyticsSetVisible(false);
    ++openGeneration;
    ++sessionSelectionVersion;
    pendingSessionSelection = '';
    var node = pane();
    var frame = el('app-frame');
    if (node) node.classList.add('hidden');
    if (frame) frame.classList.remove('workspace-test-open');
    launchFolder = '';
    if (pendingElapsedTimer) clearTimeout(pendingElapsedTimer);
    pendingElapsedTimer = null;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    refreshActivityButton();
    if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
    if (typeof window.syncShellLocationRoute === 'function') window.syncShellLocationRoute();
  }

  window.updateTestWorkflowModes = function (catalogue) {
    var modelId = currentTestModelId();
    var select = el('test-generations-sampling-mode');
    if (!modelId || !select) return;
    var modes = catalogue.filter(function (mode) { return mode.modelId === modelId; });
    if (prepared && prepared.modelId === modelId) {
      prepared.modes = modes;
      prepared.settings = (prepared.settings || []).filter(function (name) { return name !== 'samplingMode'; });
      if (modelId === 'minimax_h3' || modes.length > 1) prepared.settings.push('samplingMode');
    }
    select.innerHTML = workflowModeOptions(modes, select.value || (modes[0] || {}).id, escapeHtml);
    el('test-generations-sampling-mode-field').classList.toggle('hidden', modelId !== 'minimax_h3' && modes.length <= 1);
  };

  function populateControls(payload) {
    var defaults = payload.defaults || {};
    var settings = Array.isArray(payload.settings) ? payload.settings : [];
    var saved = savedTestModelState();
    var savedSettings = saved.settings || {};
    var aspect = el('test-generations-aspect');
    var megapixels = el('test-generations-megapixels');
    var duration = el('test-generations-duration');
    var samplingMode = el('test-generations-sampling-mode');
    var dimensions = el('test-generations-dimensions');
    var seed = el('test-generations-seed');
    var prompt = el('test-generations-prompt');

    [
      ['aspectRatio', 'test-generations-aspect-field'],
      ['megapixels', 'test-generations-megapixels-field'],
      ['duration', 'test-generations-duration-field'],
      ['samplingMode', 'test-generations-sampling-mode-field'],
      ['dimensions', 'test-generations-dimensions-field'],
      ['seed', 'test-generations-seed-field']
    ].forEach(function (entry) {
      var field = el(entry[1]);
      if (field) field.classList.toggle('hidden', settings.indexOf(entry[0]) === -1);
    });

    var options = Array.isArray(payload.aspectRatioOptions) ? payload.aspectRatioOptions.slice() : [];
    var selectedAspect = String(savedSettings.aspectRatio ||
      (options.indexOf('4:3') !== -1 ? '4:3' : defaults.aspectRatio || ''));
    if (selectedAspect && options.indexOf(selectedAspect) < 0) options.unshift(selectedAspect);
    if (aspect) {
      aspect.innerHTML = options.map(function (value) {
        return '<option value="' + escapeHtml(value) + '">' + escapeHtml(value) + '</option>';
      }).join('');
      aspect.value = selectedAspect;
    }
    if (megapixels) megapixels.value = String(savedSettings.megapixels || 0.2);
    if (duration) duration.value = String(savedSettings.duration || 3);
    samplingMode.innerHTML = workflowModeOptions(payload.modes, normalizeTestSamplingMode((payload.modelId === 'krea2_raw' && savedSettings.samplingMode === 'classic' ? '' : savedSettings.samplingMode) || defaults.samplingMode || ((payload.modes || [])[0] || {}).id), escapeHtml);
    if (dimensions) {
      var dimensionOptions = payload.settingOptions && Array.isArray(payload.settingOptions.dimensions)
        ? payload.settingOptions.dimensions.slice()
        : [];
      var selectedDimensions = String(savedSettings.dimensions || defaults.dimensions || '');
      if (selectedDimensions && dimensionOptions.indexOf(selectedDimensions) < 0) dimensionOptions.unshift(selectedDimensions);
      dimensions.innerHTML = dimensionOptions.map(function (value) {
        return '<option value="' + escapeHtml(value) + '">' + escapeHtml(String(value).trim()) + '</option>';
      }).join('');
      dimensions.value = selectedDimensions;
    }
    if (seed) seed.value = String(defaults.seed || '');
    var repeat = Number(savedSettings.repeat);
    if (Number.isInteger(repeat) && repeat >= 1 && repeat <= 20)
      el('test-generations-inline-count').value = String(repeat);
    if (typeof savedSettings.autoVl === 'boolean')
      el('test-generations-inline-auto-vl').checked = savedSettings.autoVl;
    el('test-generations-inline-count').dispatchEvent(new Event('input'));
    if (prompt) {
      prompt.value = payload.workspacePromptPresent === true
        ? String(payload.workspacePrompt || '')
        : String(payload.defaultPrompt || '');
      wildcardIntent = saved.wildcardIntent && saved.wildcardIntent.prompt === prompt.value
        ? saved.wildcardIntent : null;
      syncVariationGroups();
    }
  }

  // Stable interface for other Test workflows; presets remain owned by Test Generations.
  window.getTestGenerationDimensionPresets = function () {
    var select = el('test-generations-dimensions');
    if (!select) throw new Error('Test Generations dimension control is unavailable.');
    return {selected: select.value, options: Array.from(select.options).map(function (option) { return option.value; })};
  };

  function openPane() {
    if (window.closeMediaExplorerActivity) window.closeMediaExplorerActivity();
    if (typeof window.closeGenerateActivity === 'function') window.closeGenerateActivity();
    var node = pane();
    var frame = el('app-frame');
    var list = el('test-generations-files');
    var errorEl = el('test-generations-error');
    if (!node || !frame) throw new Error('Test Generations requires the app frame and Test workspace.');
    launchFolder = owningSetFolder((state && state.folder) || '');
    if (!launchFolder) throw new Error('Test Generations requires a current Set.');
    var requestedModelId = currentTestModelId();
    var context = launchFolder + '|' + requestedModelId;
    var generation = ++openGeneration;
    var warmReturn = prepared !== null && preparedContext === context;
    var activitySession = String(pendingActivitySession || '');
    pendingActivitySession = '';
    if (preparedContext !== context || activitySession) {
      ++sessionSelectionVersion;
      pendingSessionSelection = '';
    }
    var selectionVersion = sessionSelectionVersion;
    var selectionPending = !!pendingSessionSelection;
    var mutationVersion = sessionsMutationVersion;
    function mayRestoreSession() {
      return generation === openGeneration && isOpen() && !selectionPending &&
        selectionVersion === sessionSelectionVersion;
    }
    var rememberedSession = (
      currentSession &&
      currentSessionFolder === launchFolder &&
      currentSessionModel === requestedModelId
    ) ? currentSession : '';
    if (!rememberedSession) {
      currentSession = '';
      currentSessionFolder = '';
      currentSessionModel = '';
    }
    frame.classList.add('workspace-test-open');
    node.classList.remove('hidden');
    if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
    if (typeof window.syncShellLocationRoute === 'function') window.syncShellLocationRoute();
    if (warmReturn) {
      if (pendingActivityCampaign) {
        window.epochFinderInspectCampaign(pendingActivityCampaign);
        pendingActivityCampaign = '';
      }
      // The hidden workspace DOM is still alive. Keep previews, controls,
      // selections and scroll intact while synchronizing server changes.
      refreshActivityButton();
      var libraryReady = refreshSessions();
      request('test_prepare', { modelId: requestedModelId }).then(function (payload) {
        if (generation !== openGeneration || !isOpen()) return;
        var fingerprint = JSON.stringify([payload.files, payload.candidateScores,
          payload.candidateMetadata, payload.checkpointHumanRatings, payload.candidateVisionScores,
          payload.count, payload.defaultStrength]);
        prepared = payload;
        syncCandidatesButton(payload);
        if (fingerprint !== preparedFingerprint) {
          preparedFingerprint = fingerprint;
          renderStagedFiles(payload);
        }
      }).catch(showError);
      var warmStatus = selectionPending ? Promise.resolve()
        : activitySession
          ? request('test_open_session', { session: activitySession }).then(function (status) {
              if (mayRestoreSession()) selectSessionStatus(status);
            })
          : currentSession
            ? request('test_open_session', { session: currentSession }).then(function (status) {
                if (mayRestoreSession()) refreshSelectedStatus(status);
              })
            : Promise.resolve(); // An empty selection on return stays empty.
      warmStatus = warmStatus.catch(function (err) { if (mayRestoreSession()) showError(err); });
      Promise.all([warmStatus, libraryReady]).then(function (values) {
        if (generation !== openGeneration || !isOpen()) return;
        if (testStatusHasPendingWork(currentStatus) || queuedTestJobs.length ||
            values[1].sessions.some(testStatusHasPendingWork)) {
          syncPendingElapsed(currentStatus);
          pollStatus();
        }
      }).catch(function (err) { if (generation === openGeneration && isOpen()) showError(err); });
      return;
    }
    if (preparedContext !== context) {
      queuedTestJobs = [];
      renderSessions([], []);
    }
    preparedContext = context;
    preparedFingerprint = '';
    if (list) list.textContent = '';
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }
    prepared = null;
    selectedCandidates = null;
    candidateStrengths = null;
    defaultCandidateStrength = null;
    sweepMode = false;
    candidateSort = 'rating';
    el('test-generations-candidate-sort').value = candidateSort;
    previewSort = 'original';
    el('test-generations-preview-sort').value = previewSort;
    sweepWeights = '0.6, 0.8, 1.0, 1.2';
    syncSweepControls();
    currentStatus = {};
    showSessionError = false;
    compareIndex = 0;
    compareSelection = null;
    wildcardDirector.analysis = null;
    wildcardDirector.previewSelections = [];
    wildcardIntent = null;
    if (wildcardDirector.modalOpen) closeWildcardBuilder();
    wildcardDirector.contextKey = '';
    wildcardDirector.scopeKey = '';
    wildcardDirector.snapshot = null;
    el('test-generations-wildcard-focus').value = '';
    renderWildcardAnalysis(null);
    el('test-generations-wildcard-status').textContent = '';
    el('test-generations-wildcard-modal-status').textContent = '';
    setResultsView('grid');
    renderStatus({ status: 'idle' });
    window.epochFinderPrepare(launchFolder);
    // Default to the same real Regular form in Build; exact Activity routes
    // continue to the proven native session/campaign review destinations.
    window.epochFinderShowMode('tests');
    if (pendingActivityCampaign) {
      window.epochFinderInspectCampaign(pendingActivityCampaign); pendingActivityCampaign = '';
    }
    refreshActivityButton();
    if (!isTestModelSupported()) {
      if (errorEl) {
        errorEl.textContent = 'Test Generations is not available for the selected Base Model.';
        errorEl.classList.remove('hidden');
      }
      syncActiveRunControls({ status: 'idle' });
      var historicalSession = String(activitySession || rememberedSession || '');
      if (historicalSession && mayRestoreSession()) {
        request('test_open_session', {session: historicalSession}).then(function (status) {
          if (mayRestoreSession()) selectSessionStatus(status);
        }).catch(function (err) { if (mayRestoreSession()) showError(err); });
      }
      return;
    }
    refreshWildcardDirector().catch(function (err) {
      wildcardDirector.available = false;
      wildcardDirector.models = [];
      renderWildcardDirector();
      el('test-generations-wildcard-status').textContent = 'Director unavailable.';
      reportConsoleError('Test Generations', err);
    });
    request('test_prepare', { modelId: currentTestModelId() }).then(function (payload) {
      if (generation !== openGeneration || !isOpen()) return;
      prepared = payload;
      preparedFingerprint = JSON.stringify([payload.files, payload.candidateScores,
        payload.candidateMetadata, payload.checkpointHumanRatings, payload.candidateVisionScores,
        payload.count, payload.defaultStrength]);
      syncCandidatesButton(payload);
      if (Array.isArray(payload.warnings)) {
        payload.warnings.forEach(function (warning) {
          if (String(warning || '').trim()) reportConsoleWarning('Test Generations', warning);
        });
      }
      renderStagedFiles(payload);
      if (mutationVersion === sessionsMutationVersion) renderSessions(payload.sessions, []);
      populateControls(payload);
      var initialStatus = payload.latest || { status: 'idle' };
      syncActiveRunControls(initialStatus);
      var requestedSession = String(activitySession || rememberedSession || '');
      var previewReady = !mayRestoreSession() || mutationVersion !== sessionsMutationVersion ? Promise.resolve() : requestedSession
        ? request('test_open_session', { session: requestedSession }).then(function (selectedStatus) {
            if (mayRestoreSession()) selectSessionStatus(selectedStatus);
          }).catch(function (err) {
            if (mayRestoreSession()) showError(err);
          })
        : Promise.resolve(
            initialStatus && initialStatus.session
              ? selectSessionStatus(initialStatus)
              : renderStatus(initialStatus)
          );
      previewReady.then(function () {
        if (generation === openGeneration && isOpen()) return refreshSessions();
      }).then(function () {
        if (generation === openGeneration && isOpen() &&
            (testStatusHasPendingWork(initialStatus) || testStatusHasPendingWork(currentStatus) || queuedTestJobs.length)) pollStatus();
      }).catch(function (err) { if (generation === openGeneration && isOpen()) showError(err); });
    }).catch(function (err) {
      if (generation !== openGeneration || !isOpen()) return;
      showError(err);
    });
  }

  function testRunCriteria() {
    if (!isTestModelSupported()) throw new Error('Test Generations is not available for the selected Base Model.');
    var prompt = String(el('test-generations-prompt').value || '').trim();
    var selectedFiles = selectedCandidateFiles();
    var declared = prepared && Array.isArray(prepared.settings) ? prepared.settings : [];
    var settings = {};
    [['aspectRatio', 'test-generations-aspect'], ['megapixels', 'test-generations-megapixels'],
      ['duration', 'test-generations-duration'], ['samplingMode', 'test-generations-sampling-mode'], ['dimensions', 'test-generations-dimensions'],
      ['seed', 'test-generations-seed']].forEach(function (pair) {
      if (declared.indexOf(pair[0]) !== -1) settings[pair[0]] = String(el(pair[1]).value || '');
    });
    if (!selectedFiles.length) throw new Error('Select at least one staged LoRA to test.');
    if (!prompt) throw new Error('A test prompt is required.');
    if (declared.indexOf('aspectRatio') !== -1 && !settings.aspectRatio) throw new Error('An aspect ratio is required.');
    if (declared.indexOf('dimensions') !== -1 && !settings.dimensions) throw new Error('Dimensions are required.');
    var defaultStrength = Number(defaultCandidateStrength);
    if (!isFinite(defaultStrength) || defaultStrength < -2 || defaultStrength > 2) {
      throw new Error('Default weight must be between -2 and 2.');
    }
    var strengths = {};
    selectedFiles.forEach(function (file) {
      var weight = Object.prototype.hasOwnProperty.call(candidateStrengths || {}, file)
        ? Number(candidateStrengths[file]) : defaultStrength;
      if (!isFinite(weight) || weight < -2 || weight > 2) throw new Error('Strength must be between -2 and 2.');
      strengths[file] = weight;
    });
    var criteria = {
      selectedFiles: selectedFiles, modelId: currentTestModelId(),
      candidateStrengths: strengths,
      includeBase: el('test-generations-base-include').checked,
      prompt: prompt, settings: settings
    };
    if (el('test-generations-variation-group').value !== '') criteria.variationGroupIndex = Number(el('test-generations-variation-group').value);
    if (wildcardIntent && wildcardIntent.prompt === prompt) {
      criteria.wildcardDimensions = wildcardIntent.dimensions;
    }
    if (sweepMode) criteria.sweepWeights = parseSweepWeights(sweepWeights);
    return criteria;
  }

  function startRun() {
    var criteria;
    try { criteria = testRunCriteria(); } catch (err) { return showError(err); }
    var repeat = Number(el('test-generations-inline-count').value);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
      return showError(new Error('Repeat must be between 1 and 20.'));
    }
    var autoVl = el('test-generations-inline-auto-vl').checked;
    var folder = String(launchFolder);
    var modelId = criteria.modelId;
    var previousSession = currentSession;
    var selectionVersion = sessionSelectionVersion;
    var chosenVl = autoVl ? loadCaptionVisionCapabilities().then(function () {
      var model = getCaptionVisionModelId();
      if (!model) throw new Error('Select an available Vision model.');
      return model;
    }) : Promise.resolve('');
    return chosenVl.then(function (vlModel) {
      criteria.repeat = repeat;
      criteria.autoVl = autoVl;
      if (autoVl) criteria.vlModel = vlModel;
      saveTestWorkspacePrompt(criteria.prompt);
      saveTestBenchState();
      el('test-generations-error').classList.add('hidden');
      return requestForFolder(folder, 'test_enqueue', criteria);
    }).then(function (payload) {
      if (folder === launchFolder && modelId === currentTestModelId() && isOpen()) {
        el('test-generations-seed').value = String(randomSeed());
        var first = payload && payload.sessions && payload.sessions[0] || payload.latest;
        if (first && first.session && currentSession === previousSession && !testVl.running &&
            !pendingSessionSelection && selectionVersion === sessionSelectionVersion) {
          showSessionError = true;
          selectSessionStatus(first);
        }
      }
      refreshActivityButton();
      reportConsoleInfo('Test Generations', repeat + ' Test session' + (repeat === 1 ? '' : 's') + ' submitted.');
      if (payload && payload.errors && payload.errors.length) {
        showError(new Error(payload.errors.join('\n')));
      }
      return refreshSessions();
    }).then(function () { if (isOpen()) pollStatus(); }).catch(function (err) {
      reportConsoleError('Submit Test sessions', err);
      showError(err);
      refreshSessions().catch(showError);
    });
  }

  function stopRun(stopBtn) {
    if (stopBtn) stopBtn.disabled = true;
    request('test_stop', { session: String(stopBtn && stopBtn.dataset.sessionStop || '') }).then(function (status) {
      reportConsoleInfo('Test Generations', 'Stop accepted for ' + String(status && status.session || 'run') + '.');
      syncActiveRunControls(status);
      refreshActivityButton();
      if (currentSession === String(status && status.session || '')) renderStatus(status);
      pollStatus();
    }).catch(function (err) {
      if (stopBtn) stopBtn.disabled = false;
      showError(err);
    });
  }

  function openSession(sessionName) {
    var version = ++sessionSelectionVersion;
    var folder = launchFolder;
    var model = currentTestModelId();
    pendingSessionSelection = String(sessionName || '');
    window.epochInfoShowSession();
    function ownsSelection() {
      return version === sessionSelectionVersion && folder === launchFolder &&
        model === currentTestModelId() && isOpen();
    }
    return request('test_open_session', { session: pendingSessionSelection }).then(function (status) {
      if (!ownsSelection()) return;
      showSessionError = true;
      selectSessionStatus(status);
      if (testStatusHasPendingWork(status)) pollStatus();
    }).catch(function (err) {
      if (!ownsSelection()) return;
      pendingSessionSelection = '';
      showError(err);
    });
  }

  function deleteSession(sessionName) {
    var folder = launchFolder;
    var model = currentTestModelId();
    return request('test_delete_session', { session: String(sessionName || '') }).then(function (payload) {
      if (folder !== launchFolder || model !== currentTestModelId() || !isOpen()) return;
      sessionsMutationVersion += 1;
      var deleted = String(payload && payload.deleted || '');
      forgetTrackedTestSessions(launchFolder, deleted);
      // The server returns the authoritative filtered session list; reconcile
      // its keyed rows without replacing unrelated sessions or results.
      renderSessions(payload.sessions, queuedTestJobs);
      if (prepared && String(payload.modelId || '') === String(prepared.modelId || '')) {
        prepared.candidateVisionScores = payload.candidateVisionScores || {};
        syncTestVlCandidateRows();
      }
      if (pendingSessionSelection === deleted || (currentSession === deleted && !pendingSessionSelection)) {
        ++sessionSelectionVersion;
        pendingSessionSelection = '';
      }
      if (currentSession === deleted) {
        currentSession = '';
        currentSessionFolder = '';
        currentSessionModel = '';
        showSessionError = false;
        renderStatus({ status: 'idle' });
      }
    });
  }

  function removeCandidate(fileName, sessionName) {
    return request('test_remove_candidate', {
      fileName: String(fileName || ''),
      session: String(sessionName || ''),
      modelId: currentTestModelId(),
      cancelActive: !!sessionName
    }).then(function (payload) {
      if (payload.pendingRemoval) {
        // The backend persists this intent across refreshes/restarts.
        return new Promise(function (resolve) { setTimeout(resolve, 1000); })
          .then(function () { return removeCandidate(fileName, sessionName); });
      }
      if (prepared && String(payload.modelId || '') === String(prepared.modelId || '')) {
        var removed = String(payload.removed || '');
        var previous = Array.isArray(prepared.files) ? prepared.files : [];
        var remaining = Array.isArray(payload.files) ? payload.files.slice() : [];
        var localRemoval = previous.indexOf(removed) !== -1 &&
          previous.length === remaining.length + 1 &&
          previous.filter(function (file) { return file !== removed; }).every(function (file, index) {
            return file === remaining[index];
          });
        prepared.count = Number(payload.count || 0);
        prepared.files = remaining;
        if (selectedCandidates instanceof Set) selectedCandidates.delete(removed);
        if (candidateStrengths) delete candidateStrengths[removed];
        if (prepared.candidateScores) delete prepared.candidateScores[removed];
        prepared.candidateVisionScores = payload.candidateVisionScores || {};
        if (prepared.candidateMetadata) delete prepared.candidateMetadata[removed];
        if (localRemoval) {
          var host = el('test-generations-files');
          var row = host && Array.prototype.find.call(host.querySelectorAll('[data-staged-file]'), function (candidate) {
            return String(candidate.dataset.stagedFile || '') === removed;
          });
          if (!row) throw new Error('Removed Test candidate row is missing.');
          row.remove();
          if (!remaining.length && host) {
            var empty = document.createElement('div');
            empty.className = 'test-generations-library-empty';
            empty.textContent = 'No staged candidates for this Set.';
            host.appendChild(empty);
          }
          syncStagedSummary(prepared);
          syncCandidateMasterSelect(remaining);
        } else {
          // Only rebuild if server data changed beyond the requested row.
          renderStagedFiles(prepared);
        }
        syncActiveRunControls(currentStatus);
        syncTestVlCandidateRows();
      }
      if (payload.sessionStatus && currentSession === String(payload.sessionStatus.session || '')) {
        renderStatus(payload.sessionStatus);
        syncVisibleSessionProgress(payload.sessionStatus);
      }
    });
  }


  function removeCurrentSessionCandidate(button) {
    var candidateFile = String(button && button.dataset.removeCandidate || '').trim();
    if (!candidateFile) return;
    var confirmed = window.confirm(
      'Remove ' + candidateFile + '?\n\n' +
      'This deletes the staged LoRA and its result from the current session. Other sessions are unchanged.'
    );
    if (!confirmed) return;
    button.disabled = true;
    button.textContent = '…';
    removeCandidate(candidateFile, currentSession).catch(function (err) {
      button.textContent = '×';
      button.disabled = false;
      showError(err);
    });
  }


  function bindUi() {
    var button = el('test-generations-open-btn');
    var workspace = el('test-generations-workspace');
    var node = el('test-generations-pane');
    if (!button || !workspace || !node) throw new Error('Test Generations requires its Training handoff and Test workspace markup.');

    button.onclick = openPane;
    el('test-generations-normal-mode').onclick = function () { sweepMode = false; syncSweepControls(); };
    el('test-generations-sweep-mode').onclick = function () { sweepMode = true; syncSweepControls(); };
    el('test-generations-candidate-sort').onchange = function () {
      candidateSort = this.value;
      sortStagedCandidateRows();
    };
    el('test-generations-sweep-weights').addEventListener('input', function () {
      sweepWeights = this.value;
      syncSweepControls();
      saveTestBenchState();
    });
    var activityButton = el('activity-test-btn');
    if (activityButton) activityButton.oncontextmenu = openTestBenchActivityMenu;
    function syncInlineLaunch() {
      var count=Number(el('test-generations-inline-count').value);
      var valid=Number.isInteger(count)&&count>=1&&count<=20;
      var autoVl=el('test-generations-inline-auto-vl').checked;
      el('test-generations-run-btn').textContent=!valid?'Run Tests':count>1?'Run '+count+' Tests':autoVl?'Run Test + VL':'Run Test';
    }
    ['test-generations-inline-count','test-generations-inline-auto-vl'].forEach(function(id){
      el(id).addEventListener('input',syncInlineLaunch);
      el(id).addEventListener('change',function(){
        syncInlineLaunch();
        saveTestBenchState();
      });
    });
    syncInlineLaunch();
    el('test-generations-run-btn').onclick = startRun;

    var evaluateButton = el('test-generations-ask-vl');
    var evaluateMenu = el('test-generations-evaluate-menu');
    function closeEvaluateMenu() {
      evaluateMenu.classList.add('hidden');
      evaluateButton.setAttribute('aria-expanded', 'false');
    }
    evaluateButton.onclick = function () {
      var opening = evaluateMenu.classList.contains('hidden');
      evaluateMenu.classList.toggle('hidden', !opening);
      evaluateButton.setAttribute('aria-expanded', String(opening));
    };
    evaluateMenu.onclick = function (event) {
      var item = event.target.closest('[data-test-evaluate]');
      if (!item) return;
      closeEvaluateMenu();
      var method = item.dataset.testEvaluate;
      referenceCompare.runAll = method === 'all';
      try {
        if (method === 'original') runTestVlBatch();
        else {
          el('test-generations-evaluator').value = method === 'all' ? 'rvn' : method;
          openReferenceDialog();
        }
      } catch (err) { showError(err); }
    };
    document.addEventListener('click', function (event) {
      if (!event.target.closest('.test-evaluate-control')) closeEvaluateMenu();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') closeEvaluateMenu();
    });
    el('test-generations-reference-run').onclick = function () {
      runReferenceComparison().catch(showError);
    };
    el('test-generations-reference-results').onclick = function (event) {
      var button = event.target.closest('[data-reference-index]');
      if (!button) return;
      var row = referenceCompare.rows[Number(button.dataset.referenceIndex)];
      if (!row) throw new Error('The selected reference comparison is no longer available.');
      referenceCompare.pinned = true;
      showReferencePair(row.file, row.value);
    };
    el('test-generations-reference-pair').onclick = function (event) {
      if (!event.target.closest('[data-reference-follow-live]')) return;
      referenceCompare.pinned = false;
      var live = referenceCompare.livePair;
      if (live) showReferencePair(live.file, live.value);
      else {
        var pairHost = el('test-generations-reference-pair');
        pairHost.querySelector('[data-reference-follow-live]').hidden = true;
      }
    };
    el('test-generations-vl-recheck').onclick = function () { try { recheckTestVlItem(); } catch (err) { showError(err); } };
    el('test-generations-vl-filter-options').onchange = function (event) {
      var input = event.target.closest('[data-test-vl-group]');
      if (!input) return;
      if (input.checked) testVl.disabledGroups.delete(input.dataset.testVlGroup);
      else testVl.disabledGroups.add(input.dataset.testVlGroup);
      refreshTestVlScores();
      saveTestVl({ disabledGroups: Array.from(testVl.disabledGroups) }).catch(function () {});
    };
    el('test-generations-vl-detail').onchange = function (event) {
      var input = event.target.closest('[data-test-vl-count]');
      if (!input) return;
      var file = this.dataset.testVlFile;
      var entry = testVl.entries[file];
      if (!entry) throw new Error('Test VL result is missing.');
      if (!entry.ignoredGroups) entry.ignoredGroups = new Set();
      if (input.checked) entry.ignoredGroups.delete(input.dataset.testVlCount);
      else entry.ignoredGroups.add(input.dataset.testVlCount);
      refreshTestVlScores();
      saveTestVl({ mediaFile: file, ignoredGroups: Array.from(entry.ignoredGroups) }).catch(function () {});
    };
    el('test-generations-vl-detail-close').onclick = function () { el('test-generations-vl-detail').classList.add('hidden'); };
    el('test-generations-wildcard-btn').onclick = function () {
      try {
        openWildcardBuilder();
      } catch (err) {
        showError(err);
      }
    };
    window.addEventListener('webcap:director-model-changed', function (event) {
      wildcardDirector.modelId = String(event && event.detail && event.detail.modelId || '');
      renderWildcardDirector();
    });
    el('test-generations-director-stop').onclick = stopWildcardDirectorJob;
    el('test-generations-director-prompt-copy').onclick = function () {
      var button = this;
      var requestDiagnostic = wildcardDirector.requestDiagnostic;
      openDirectorRequestInspector(requestDiagnostic, 'Test Director Request');
    };
    el('test-generations-wildcard-use-btn').onclick = function () {
      try { useGeneratedWildcard(); } catch (err) { showError(err); }
    };
    el('test-generations-wildcard-regenerate').onclick = function () {
      try { generateWildcardFromSet(); } catch (error) { showError(error); }
    };
    ['test-generations-wildcard-run','test-generations-wildcard-focus'].forEach(function (id) {
      el(id).addEventListener('change', function () {
        if (wildcardDirector.modalOpen) openWildcardTaskConversation();
      });
    });
    el('test-generations-wildcard-close').onclick = closeWildcardBuilder;
    el('test-generations-wildcard-dismiss').onclick = closeWildcardBuilder;
    el('test-generations-wildcard-modal').addEventListener('click', function (event) {
      if (event.target === this) closeWildcardBuilder();
    });
    el('test-generations-wildcard-output').addEventListener('input', function () {
      renderWildcardDimensions();
    });
    el('test-generations-wildcard-dimension-list').addEventListener('change', function (event) {
      var select = event.target.closest('[data-wildcard-dimension]');
      if (!select) return;
      wildcardDirector.previewSelections[Number(select.dataset.wildcardDimension)] = Number(select.value);
      renderWildcardDimensions();
    });
    el('test-generations-wildcard-dimension-list').addEventListener('click', function (event) {
      var reroll = event.target.closest('[data-wildcard-reroll]');
      if (!reroll) return;
      shuffleWildcardPreview(Number(reroll.dataset.wildcardReroll));
    });
    el('test-generations-wildcard-shuffle').onclick = function () {
      shuffleWildcardPreview(null);
    };
    el('test-generations-rail-toggle-btn').onclick = toggleTestRailCollapsed;
    el('test-generations-preview-columns').onchange = function () {
      previewColumns = Number(this.value);
      syncPreviewColumns();
    };
    syncPreviewColumns();
    el('test-generations-clear-queue-btn').onclick = function () { var button = this; button.disabled = true; clearQueuedTests().catch(showError).then(function () { button.disabled = false; }); };
    el('test-generations-clear-sessions-btn').onclick = function () {
      var button = this;
      button.disabled = true;
      clearTestSessions().catch(showError).then(function () { button.disabled = false; });
    };
    el('test-generations-preview-sort').onchange = function () {
      previewSort = this.value;
      compareIndex = 0;
      refreshTestPreviewOrder();
    };
    el('test-generations-view-grid-btn').onclick = function () {
      setResultsView('grid');
    };
    el('test-generations-view-review-btn').onclick = openFocusedReview;
    el('test-generations-review-close').onclick = function () {
      if (reviewScope && reviewRatingPending) return;
      el('test-generations-review').close();
    };
    el('test-generations-review').addEventListener('cancel', function(event){
      if (reviewScope && reviewRatingPending) event.preventDefault();
    });
    el('test-generations-review-completed').onclick = function () {
      if (reviewRatingPending || reviewCatalogPending || reviewSessionLoading) return;
      if (reviewBrowseCompleted && !reviewPendingResults(reviewStatus()).length) {
        el('test-generations-review').close();
        return;
      }
      reviewBrowseCompleted = !reviewBrowseCompleted;
      reviewKey = '';
      reviewHistory = [];
      reviewRevisiting = false;
      renderReview(reviewStatus());
    };
    el('test-generations-review').addEventListener('close', function () {
      ++reviewCatalogRequest;
      ++reviewSaveSerial;
      reviewRatingPending = false;
      reviewSessionLoading = false;
      reviewSessionQueue = [];
      reviewCatalogPending = false;
      var video = this.querySelector('video');
      if (video) video.pause();
      var button = el('test-generations-view-review-btn');
      button.classList.remove('active');
      button.setAttribute('aria-expanded', 'false');
      if (reviewScope) {
        var finished = reviewScope;
        reviewScope = null;
        reviewSession = '';
        el('test-generations-review-card').replaceChildren();
        if (reviewDialogHome) reviewDialogHome.appendChild(this);
        reviewDialogHome = null;
        if (typeof finished.onClose === 'function') finished.onClose();
      }
    });
    el('test-generations-review-dimension').onchange = function () {
      if (reviewRatingPending || reviewCatalogPending || reviewSessionLoading) { this.value = reviewDimensionId; return; }
      reviewDimensionId = this.value;
      if (!reviewScope) resetReviewSessionQueue();
      reviewHistory = [];
      reviewRevisiting = false;
      reviewBrowseCompleted = false;
      reviewKey = '';
      renderReview(reviewStatus());
      el('test-generations-review').focus();
    };
    el('test-generations-review-add').onclick = function () {
      var button = this;
      var nameInput = el('test-generations-review-new-name');
      var name = String(nameInput.value || '').trim();
      if (!name) {
        el('test-generations-review-status').textContent = 'Enter a rating dimension name.';
        nameInput.focus();
        return;
      }
      var scope = el('test-generations-review-new-scope').value;
      button.disabled = true;
      reviewRequest('test_rating_dimension_add', {label: name, scope: scope}).then(function (catalog) {
        var created = catalog.dimensions.find(function (item) { return item.label.toLowerCase() === name.toLowerCase(); });
        if (!created) throw new Error('Saved rating dimension is missing from the returned catalog.');
        reviewDimensionId = created.id;
        if (!reviewScope) resetReviewSessionQueue();
        setReviewDimensions(catalog);
        reviewHistory = [];
        reviewRevisiting = false;
        reviewBrowseCompleted = false;
        reviewKey = '';
        nameInput.value = '';
        el('test-generations-review-add-details').open = false;
        renderReview(reviewStatus());
        el('test-generations-review').focus();
      }).catch(function (err) {
        el('test-generations-review-status').textContent = 'Could not save dimension: ' + String(err.message || err);
        showError(err);
      }).finally(function () { button.disabled = false; });
    };
    el('test-generations-view-compare-btn').onclick = function () {
      setResultsView('compare');
    };
    el('test-generations-view-matrix-btn').onclick = function () { setResultsView('matrix'); };
    el('test-generations-prompt').addEventListener('input',syncVariationGroups);
    syncVariationGroups();
    el('test-generations-candidates-btn').onclick = function (event) {
      event.stopPropagation();
      try { openCandidateRunMenu(this); } catch (err) { showError(err); }
    };
    el('test-generations-recent-prompts-btn').onclick = function (event) {
      event.stopPropagation();
      try { openRecentPromptsMenu(this); } catch (err) { showError(err); }
    };
    el('test-generations-files').addEventListener('change', function (event) {
      var defaultInput = event.target.closest('[data-default-candidate-strength]');
      if (defaultInput) {
        var defaultText = String(defaultInput.value || '').trim();
        var defaultValue = Number(defaultText);
        if (!defaultText || !isFinite(defaultValue) || defaultValue < -2 || defaultValue > 2) {
          showError(new Error('Default weight must be between -2 and 2.'));
          defaultInput.value = String(defaultCandidateStrength);
          return;
        }
        defaultCandidateStrength = defaultValue;
        Array.prototype.forEach.call(el('test-generations-files').querySelectorAll('[data-candidate-strength]'), function (input) {
          input.placeholder = String(defaultCandidateStrength);
          if (!Object.prototype.hasOwnProperty.call(candidateStrengths, String(input.dataset.candidateStrength || ''))) {
            input.value = String(defaultCandidateStrength);
          }
        });
        saveTestBenchState();
        return;
      }
      var strengthInput = event.target.closest('[data-candidate-strength]');
      if (strengthInput) {
        var strengthFile = String(strengthInput.dataset.candidateStrength || '');
        var strengthText = String(strengthInput.value || '').trim();
        if (!strengthText) {
          delete candidateStrengths[strengthFile];
          strengthInput.value = String(defaultCandidateStrength);
          saveTestBenchState();
          return;
        }
        var strengthValue = Number(strengthText);
        if (!isFinite(strengthValue) || strengthValue < -2 || strengthValue > 2) {
          showError(new Error('Strength must be between -2 and 2.'));
          strengthInput.value = Object.prototype.hasOwnProperty.call(candidateStrengths, strengthFile)
            ? String(candidateStrengths[strengthFile]) : String(defaultCandidateStrength);
          return;
        }
        if (strengthValue === defaultCandidateStrength) delete candidateStrengths[strengthFile];
        else candidateStrengths[strengthFile] = strengthValue;
        saveTestBenchState();
        return;
      }
      var checkbox = event.target.closest('[data-candidate-select]');
      if (!checkbox) return;
      var fileName = String(checkbox.dataset.candidateSelect || '');
      if (checkbox.checked) selectedCandidates.add(fileName);
      else selectedCandidates.delete(fileName);
      syncCandidateMasterSelect(prepared && Array.isArray(prepared.files) ? prepared.files : []);
      syncSweepControls();
      saveTestBenchState();
      syncActiveRunControls(currentStatus);
      syncMatrixCandidateSelection();
      syncGridCandidateSelection();
    });
    // Candidate bulk actions live on the existing header; ordinary clicks retain select-all.
    (function () {
      var master = el('test-generations-master-select');
      var heading = master && master.closest('.test-generations-library-heading-primary');
      if (!heading) return;
      heading.title = 'Right-click for candidate bulk actions';
      heading.tabIndex = 0;
      heading.setAttribute('aria-label', 'Candidates. Right-click or press Shift+F10 for bulk actions');
      function openCandidateBulkMenu(event) {
        if (!prepared || !Array.isArray(prepared.files) || !prepared.files.length) return;
        event.preventDefault();
        var previous = document.getElementById('test-candidate-bulk-menu');
        if (previous && typeof previous._closeBulkMenu === 'function') previous._closeBulkMenu();
        else if (previous) previous.remove();
        var menu = document.createElement('div');
        menu.id = 'test-candidate-bulk-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', 'Candidate bulk actions');
        menu.style.cssText = 'position:fixed;z-index:100000;min-width:220px;padding:5px;background:var(--panel-bg,#222936);color:inherit;border:1px solid var(--border-color,#526071);border-radius:7px;box-shadow:0 8px 25px #0006;';
        var close = function () {
          menu.remove();
          document.removeEventListener('pointerdown', outside, true);
          document.removeEventListener('keydown', keydown, true);
        };
        menu._closeBulkMenu = close;
        var outside = function (e) { if (!menu.contains(e.target)) close(); };
        var keydown = function (e) { if (e.key === 'Escape') { close(); heading.focus(); } };
        function syncBulkSelection() {
          var available = prepared.files;
          // Reuse existing candidate selection; avoid recreating all staged rows.
          var host = el('test-generations-files');
          host.querySelectorAll('[data-candidate-select]').forEach(function (checkbox) {
            checkbox.checked = selectedCandidates.has(String(checkbox.dataset.candidateSelect || ''));
          });
          syncCandidateMasterSelect(available);
          syncSweepControls();
          saveTestBenchState();
          syncActiveRunControls(currentStatus);
          syncMatrixCandidateSelection();
          syncGridCandidateSelection();
        }
        function addAction(label, run) {
          var action = document.createElement('button');
          action.type = 'button';
          action.setAttribute('role', 'menuitem');
          action.textContent = label;
          action.style.cssText = 'display:block;width:100%;text-align:left;padding:8px 10px;border:0;background:transparent;color:inherit;cursor:pointer;';
          action.addEventListener('click', function () {
            run();
            syncBulkSelection();
            close();
          });
          menu.appendChild(action);
        }
        function epochOrderedCandidates() {
          // Epoch metadata is authoritative for numeric order; preserve staged order for ties
          // and candidates without an epoch, rather than deriving epoch numbers from filenames.
          var metadata = prepared.candidateMetadata || {};
          return prepared.files.map(function (file, index) {
            var raw = metadata[file] && metadata[file].epoch;
            var epoch = raw !== undefined && raw !== null && String(raw).trim() !== '' ? Number(raw) : NaN;
            return { file: file, index: index, epoch: epoch };
          }).sort(function (a, b) {
            var aKnown = Number.isFinite(a.epoch), bKnown = Number.isFinite(b.epoch);
            if (aKnown && bKnown && a.epoch !== b.epoch) return a.epoch - b.epoch;
            if (aKnown !== bKnown) return aKnown ? -1 : 1;
            return a.index - b.index;
          }).map(function (item) { return item.file; });
        }
        function selectFirst(percent) {
          var files = epochOrderedCandidates();
          // Replace selection with earliest epochs; independent of visible Rating/VL sort.
          var count = Math.ceil(files.length * percent / 100);
          selectedCandidates = new Set(files.slice(0, count));
        }
        [25, 50, 60, 75].forEach(function (percent) {
          addAction('Select first ' + percent + '%', function () { selectFirst(percent); });
        });
        addAction('Select all', function () { selectedCandidates = new Set(prepared.files); });
        addAction('Select next 20%', function () {
          var files = epochOrderedCandidates();
          var count = Math.ceil(files.length * 0.2);
          var added = 0;
          files.forEach(function (file) {
            if (added < count && !selectedCandidates.has(file)) {
              selectedCandidates.add(file);
              added += 1;
            }
          });
        });
        var separator = document.createElement('div');
        separator.setAttribute('role', 'separator');
        separator.style.cssText = 'height:1px;margin:5px 2px;background:var(--border-color,#526071);';
        menu.appendChild(separator);
        [25, 50, 75].forEach(function (percent) {
          var action = document.createElement('button');
          action.type = 'button';
          action.setAttribute('role', 'menuitem');
          action.textContent = 'Disable bottom ' + percent + '% by rating';
          action.style.cssText = 'display:block;width:100%;text-align:left;padding:8px 10px;border:0;background:transparent;color:inherit;cursor:pointer;';
          action.addEventListener('click', function () {
            var files = prepared.files.filter(function (file) { return selectedCandidates instanceof Set && selectedCandidates.has(file); });
            var scores = prepared.candidateScores || {};
            var original = new Map(prepared.files.map(function (file, index) { return [file, index]; }));
            // Unrated candidates sort below rated ones, matching the Rating sort.
            files.sort(function (a, b) {
              var aa = scores[a], bb = scores[b];
              var ac = Number(aa && aa.count || 0), bc = Number(bb && bb.count || 0);
              if (!ac || !bc) {
                if (ac !== bc) return bc - ac;
              } else {
                var delta = Number(bb.average) - Number(aa.average);
                if (delta) return delta;
                if (ac !== bc) return bc - ac;
              }
              return original.get(a) - original.get(b);
            });
            var removeCount = Math.floor(files.length * percent / 100);
            files.slice(files.length - removeCount).forEach(function (file) { selectedCandidates.delete(file); });
            if (removeCount) {
              syncBulkSelection();
            }
            close();
          });
          menu.appendChild(action);
        });
        document.body.appendChild(menu);
        menu.style.left = Math.max(4, Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 4)) + 'px';
        menu.style.top = Math.max(4, Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 4)) + 'px';
        document.addEventListener('pointerdown', outside, true);
        document.addEventListener('keydown', keydown, true);
        menu.querySelector('button').focus();
      }
      heading.addEventListener('contextmenu', openCandidateBulkMenu);
      heading.addEventListener('keydown', function (event) {
        if (event.key === 'F10' && event.shiftKey) openCandidateBulkMenu(event);
      });
    })();
    el('test-generations-master-select').addEventListener('change', function () {
      var files = prepared && Array.isArray(prepared.files) ? prepared.files : [];
      var allSelected = !!files.length && files.every(function (fileName) {
        return selectedCandidates instanceof Set && selectedCandidates.has(String(fileName || ''));
      });
      selectedCandidates = allSelected ? new Set() : new Set(files);
      el('test-generations-files').querySelectorAll('[data-candidate-select]').forEach(function (checkbox) {
        checkbox.checked = selectedCandidates.has(String(checkbox.dataset.candidateSelect || ''));
      });
      syncCandidateMasterSelect(files);
      syncSweepControls();
      saveTestBenchState();
      syncActiveRunControls(currentStatus);
      syncMatrixCandidateSelection();
      syncGridCandidateSelection();
    });
    el('test-generations-files').onclick = function (event) {
      var identity = event.target.closest('[data-staged-file] .test-generations-staged-copy');
      if (identity && !event.target.closest('button, input, select, a, summary, details')) {
        var row = identity.closest('[data-staged-file]');
        var metadata = prepared && prepared.candidateMetadata && prepared.candidateMetadata[row.dataset.stagedFile];
        var jobId = metadata && (metadata.sourceJobId || metadata.jobId);
        var epoch = metadata && metadata.epoch;
        if (jobId && Number.isInteger(Number(epoch))) {
          window.epochInfoOpen('tests', owningSetFolder(launchFolder), jobId, Number(epoch)).catch(showError);
        } else {
          showError(new Error('This candidate has no recorded training epoch provenance.'));
        }
        return;
      }
      var archiveButton = event.target.closest('[data-archive-candidate]');
      if (archiveButton) {
        var archiveFileName = String(archiveButton.dataset.archiveCandidate || '');
        var archiveMetadata = prepared && prepared.candidateMetadata && prepared.candidateMetadata[archiveFileName];
        if (!archiveMetadata || !archiveMetadata.selected || !archiveMetadata.folder || !archiveMetadata.stage) {
          throw new Error('Selected Test candidate has no archiveable training-run provenance.');
        }
        openTrainingArchiveModal({
          folder: archiveMetadata.folder,
          stage: archiveMetadata.stage,
          stagedFileName: archiveFileName
        });
        return;
      }
      var saveButton = event.target.closest('[data-save-candidate]');
      if (saveButton) {
        if (saveButton.disabled) return;
        var fileName = String(saveButton.dataset.saveCandidate || '');
        var metadata = prepared && prepared.candidateMetadata && prepared.candidateMetadata[fileName];
        if (!metadata) throw new Error('Test candidate has no training-run provenance.');
        if (typeof window.openEpochSaveModal !== 'function') throw new Error('Epoch Save modal is unavailable.');
        window.openEpochSaveModal({
          epoch: metadata.epoch,
          stage: metadata.stage,
          folder: metadata.folder,
          jobId: metadata.jobId,
          fileName: metadata.sourceFileName || fileName,
          stagedFileName: fileName,
          onSaved: function () {
            refreshStagedFilesAfterCandidates().catch(showError);
          }
        });
        return;
      }
      var resetButton = event.target.closest('[data-reset-candidate-assessments]');
      if (resetButton) {
        var activeScoreMenu = resetButton.closest('.test-generations-score-menu');
        if (activeScoreMenu) activeScoreMenu.open = false;
        var resetName = String(resetButton.dataset.resetCandidateAssessments || '');
        if (!window.confirm('Reset saved assessment aggregates for ' + resetName + '? Ratings in existing sessions will remain.')) return;
        resetButton.disabled = true;
        request('test_reset_candidate_assessments', { modelId: currentTestModelId(), candidateFile: resetName })
          .then(function (payload) {
            if (prepared) {
              prepared.candidateScores = payload.candidateScores || {};
              prepared.candidateVisionScores = payload.candidateVisionScores || {};
              syncStagedCandidateScores(prepared.candidateScores);
              syncTestVlCandidateRows();
            }
          }).catch(showError).finally(function () { resetButton.disabled = false; });
        return;
      }
      var button = event.target.closest('[data-file-name]');
      if (!button) return;
      var fileName = String(button.dataset.fileName || '');
      if (!window.confirm('Remove staged Test candidate ' + fileName + '? This deletes its staged copy.')) return;
      button.disabled = true;
      removeCandidate(fileName, '').catch(function (err) {
        button.disabled = false;
        showError(err);
      });
    };
    // Replaceable handler: rewiring Test Generations must not accumulate listeners.
    document.removeEventListener('click', closeTestCandidateScoreMenus);
    document.addEventListener('click', closeTestCandidateScoreMenus);
    el('test-generations-sessions-list').onclick = function (event) {
      var queueCancel = event.target.closest('[data-queue-cancel]');
      if (queueCancel) {
        queueCancel.disabled = true;
        cancelQueuedTest(queueCancel.dataset.queueCancel).catch(function (err) {
          queueCancel.disabled = false;
          showError(err);
        });
        return;
      }
      var sessionStop = event.target.closest('[data-session-stop]');
      if (sessionStop) {
        stopRun(sessionStop);
        return;
      }
      var remove = event.target.closest('[data-session-delete]');
      if (remove) {
        var sessionName = String(remove.dataset.sessionDelete || '');
        remove.disabled = true;
        deleteSession(sessionName).catch(function (err) {
          remove.disabled = false;
          showError(err);
        });
        return;
      }
      var row = event.target.closest('[data-session-name]');
      if (row) openSession(row.dataset.sessionName);
    };
    el('test-generations-results').addEventListener('change', function (event) {
      var checkbox = event.target.closest('[data-test-grid-select]');
      if (!checkbox) return;
      var file = String(checkbox.dataset.testGridSelect || '');
      var staged = Array.from(el('test-generations-files').querySelectorAll('[data-candidate-select]'))
        .find(function (input) { return input.dataset.candidateSelect === file; });
      if (!staged) throw new Error('Grid selection has no matching staged candidate: ' + file);
      staged.checked = checkbox.checked;
      staged.dispatchEvent(new Event('change', {bubbles: true}));
    });
    el('test-generations-results').onclick = function (event) {
      var epoch = event.target.closest('[data-test-epoch-media-job]');
      if (epoch) {
        window.runAnalyticsViewEpoch(epoch.dataset.testEpochMediaJob,Number(epoch.dataset.testEpochMediaEpoch),'tests');
        return;
      }
      var vl = event.target.closest('[data-test-vl-result]');
      if (vl) { showTestVlResult(vl.dataset.testVlResult); return; }
      var rating = event.target.closest('[data-test-rating]');
      if (rating) {
        rateTestResult(rating);
        return;
      }
      var remove = event.target.closest('[data-remove-candidate]');
      if (remove) {
        removeCurrentSessionCandidate(remove);
        return;
      }
    };
    el('test-generations-review').onclick = function (event) {
      if (event.target.closest('[data-test-review-previous]')) { if (!reviewRatingPending && !reviewCatalogPending) moveReview(-1); return; }
      if (event.target.closest('[data-test-review-next]')) { if (!reviewRatingPending && !reviewCatalogPending) moveReview(1); return; }
      var rating = event.target.closest('[data-test-rating]');
      if (rating) { rateCurrentReview(Number(rating.dataset.testRating)); return; }
      var vl = event.target.closest('[data-test-vl-result]');
      if (vl) { showTestVlResult(vl.dataset.testVlResult); return; }
      var epoch = event.target.closest('[data-test-epoch-media-job]');
      if (epoch) window.runAnalyticsViewEpoch(epoch.dataset.testEpochMediaJob, Number(epoch.dataset.testEpochMediaEpoch), 'tests');
    };
    document.addEventListener('keydown', function (event) {
      if ((!isOpen() && !reviewScope) || !reviewDialogOpen() || event.defaultPrevented || reviewRatingPending || reviewCatalogPending ||
          event.ctrlKey || event.metaKey || event.altKey || isEditableElement(event.target)) return;
      if (/^[1-5]$/.test(event.key)) {
        event.preventDefault();
        if (!event.repeat) rateCurrentReview(Number(event.key));
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (event.target.closest && event.target.closest('video, select, input, textarea, summary')) return;
        event.preventDefault();
        if (!event.repeat) moveReview(event.key === 'ArrowLeft' ? -1 : 1);
      } else if (event.key === ' ' && !event.target.closest('button, summary, select, input, textarea')) {
        event.preventDefault();
        var video = el('test-generations-review-card').querySelector('video');
        if (video && !event.repeat) {
          if (video.paused) {
            var playback = video.play();
            if (playback && typeof playback.catch === 'function') playback.catch(showError);
          } else video.pause();
        }
      }
    });
    el('test-generations-compare').onclick = function (event) {
      var epoch = event.target.closest('[data-test-epoch-media-job]');
      if (epoch) {
        window.runAnalyticsViewEpoch(epoch.dataset.testEpochMediaJob,Number(epoch.dataset.testEpochMediaEpoch),'tests');
        return;
      }
      var vl = event.target.closest('[data-test-vl-result]');
      if (vl) { showTestVlResult(vl.dataset.testVlResult); return; }
      var rating = event.target.closest('[data-test-rating]');
      if (rating) {
        rateTestResult(rating);
        return;
      }
      var remove = event.target.closest('[data-remove-candidate]');
      if (remove) {
        removeCurrentSessionCandidate(remove);
        return;
      }
      if (event.target.closest('[data-compare-previous]')) {
        compareIndex = Math.max(0, compareIndex - 1);
        renderCompare(currentStatus, true);
        return;
      }
      if (event.target.closest('[data-compare-next]')) {
        compareIndex = Math.min(Math.max(0, compareNavigationPairs(currentStatus).length - 1), compareIndex + 1);
        renderCompare(currentStatus, true);
      }
    };
    // Matrix reuses the same preview cards as Grid/Compare. Their rating,
    // VL, checkpoint and removal actions need the same delegated click wiring.
    el('test-generations-matrix').onclick = function (event) {
      var epoch = event.target.closest('[data-test-epoch-media-job]');
      if (epoch) {
        window.runAnalyticsViewEpoch(epoch.dataset.testEpochMediaJob,Number(epoch.dataset.testEpochMediaEpoch),'tests');
        return;
      }
      var vl = event.target.closest('[data-test-vl-result]');
      if (vl) { showTestVlResult(vl.dataset.testVlResult); return; }
      var rating = event.target.closest('[data-test-rating]');
      if (rating) {
        rateTestResult(rating);
        return;
      }
      var remove = event.target.closest('[data-remove-candidate]');
      if (remove) {
        removeCurrentSessionCandidate(remove);
      }
    };
    el('test-generations-prompt').addEventListener('input', function () {
      saveTestWorkspacePrompt(this.value);
    });
    ['test-generations-aspect', 'test-generations-megapixels', 'test-generations-duration', 'test-generations-sampling-mode', 'test-generations-dimensions'].forEach(function (id) {
      el(id).addEventListener('change', function () {
        saveTestBenchState();
      });
    });
    el('test-generations-session-info-btn').onclick = function () {
      var details = el('test-generations-session-details');
      var button = el('test-generations-session-info-btn');
      var expanded = details.classList.toggle('hidden') === false;
      button.textContent = expanded ? '×' : 'Details';
      button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      button.title = expanded ? 'Close session details' : 'View frozen session settings and resolved prompt';
      button.setAttribute('aria-label', button.title);
    };
    window.addEventListener('webcap:inference-queue-snapshot', function (event) {
      syncTestInferenceSnapshot(event && event.detail && event.detail.queue);
    });
    window.addEventListener('webcap:training-archived', function (event) {
      var folder = String(event && event.detail && event.detail.folder || '');
      if (!folder || !isOpen() || String(launchFolder || '') !== String(owningSetFolder(folder) || '')) return;
      refreshStagedFilesAfterCandidates().catch(showError);
    });
    window.addEventListener('webcap:test-sessions-cleared', function (event) {
      var folder = String(event && event.detail && event.detail.folder || '');
      if (!folder) return;
      var removed = event && event.detail && event.detail.sessions;
      var scoped = Array.isArray(removed);
      if (scoped) {
        removed.forEach(function (name) { forgetTrackedTestSessions(folder, name); });
      } else {
        forgetTrackedTestSessions(folder);
      }
      if (String(currentSessionFolder || launchFolder || '') === String(owningSetFolder(folder) || '')) {
        sessionsMutationVersion += 1;
        if (!scoped || (pendingSessionSelection && removed.indexOf(pendingSessionSelection) !== -1) ||
            (!pendingSessionSelection && removed.indexOf(currentSession) !== -1)) {
          ++sessionSelectionVersion;
          pendingSessionSelection = '';
        }
        if (!scoped || removed.indexOf(currentSession) !== -1) {
          currentSession = '';
          currentSessionFolder = '';
          currentSessionModel = '';
          showSessionError = false;
          renderStatus({ status: 'idle' });
        }
        if (isOpen() && String(launchFolder || '') === String(owningSetFolder(folder) || '')) {
          refreshSessions().catch(showError);
        }
      }
    });
    if (typeof window.getInferenceQueueSnapshot === 'function') {
      syncTestInferenceSnapshot(window.getInferenceQueueSnapshot());
    }
    window.addEventListener('webcap:working-model-changed', function () {
      syncLaunchVisibility();
      syncActiveRunControls(currentStatus);
      if (isOpen()) openPane();
    });
    syncTestRailCollapseUi();
    syncLaunchVisibility();
    refreshSupportedTestModels().catch(showError);
    refreshActivityButton();
  }

  window.testGenerationsPrepareContender = function (jobId, epoch, repeat) {
    var requestedJob=String(jobId||''),requestedEpoch=Number(epoch),amount=Number(repeat);
    if(!requestedJob||!Number.isInteger(requestedEpoch)||!Number.isInteger(amount)||amount<1||amount>20){
      throw new Error('Choose a valid training epoch and 1–20 Test repeats.');
    }
    var origin=window.epochFinderCurrentMode();
    openPane();
    window.epochFinderShowMode('tests',origin!=='tests'?{returnTo:origin}:null);
    var targetFolder=String(launchFolder),modelId=currentTestModelId();
    return request('test_prepare',{modelId:modelId}).then(function(payload){
      if(String(launchFolder)!==targetFolder||currentTestModelId()!==modelId)return;
      var metadata=payload.candidateMetadata||{};
      var candidate=(payload.files||[]).find(function(name){
        var source=metadata[name]||{};
        return String(source.sourceJobId||source.jobId||'')===requestedJob&&
          Number(source.epoch)===requestedEpoch&&
          String(source.folder||'').replace(/\\/g,'/').replace(/^\/+|\/+$/g,'')===targetFolder.replace(/\\/g,'/').replace(/^\/+|\/+$/g,'');
      });
      if(!candidate){
        throw new Error('Epoch '+requestedEpoch+' from this run is not staged for Test. Use Training Runs to stage the checkpoint first. Nothing was launched.');
      }
      prepared=payload;
      selectedCandidates=new Set([candidate]);
      sweepMode=false;
      renderStagedFiles(payload);
      syncSweepControls();
      el('test-generations-base-include').checked=false;
      el('test-generations-inline-count').value=String(amount);
      el('test-generations-inline-count').dispatchEvent(new Event('input',{bubbles:true}));
      saveTestBenchState();
      reportConsoleInfo('Insights','Prepared '+amount+' Test repeats for epoch '+requestedEpoch+'. Verify the current wildcard prompt and press Run Tests when ready.');
    }).catch(function(exc){showError(exc);});
  };

  window.getTestGenerationPlanningVocabulary = testPlanningVocabulary;
  window.testGenerationsFolderLoaded = testGenerationsFolderLoaded;
  window.prepareTestBenchSetSwitch = prepareTestBenchSetSwitch;
  window.openTestBenchActivity = openTestBenchActivity;
  window.openTestBenchActivityMenu = openTestBenchActivityMenu;
  window.openTestBenchForFolder = openTestBenchForSetFolder;
  window.openTestBenchForCurrentFolder = openPane;
  window.openTestBenchAnalyticsSession = function (sessionId) {
    var origin=window.epochFinderCurrentMode();
    window.epochFinderShowMode("tests",origin!=="tests"?{returnTo:origin}:null);
    openSession(String(sessionId));
  };
  window.closeTestBenchActivity = closePane;
  window.refreshTestBenchActivity = refreshActivityButton;
  bindUi();
})();
