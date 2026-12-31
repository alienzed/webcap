(function () {
  'use strict';

  var state = {
    open: false,
    workspace: '',
    queue: { jobs: [], paused: false, pauseReason: '' },
    timer: 0,
    pending: false,
    reportedExecutionFailure: ''
  };

  function el(id) { return document.getElementById(id); }

  function isInferenceWorkspace(name) {
    return ['generate', 'test', 'storyboard'].indexOf(String(name || '')) !== -1;
  }

  function hasActiveQueueWork() {
    var jobs = Array.isArray(state.queue.jobs) ? state.queue.jobs : [];
    return jobs.some(function (job) {
      var status = String(job.status || '');
      return ['queued', 'starting', 'running', 'stopping'].indexOf(status) !== -1;
    });
  }

  function requestJson(url, options) {
    return fetch(url, options || {}).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error((payload && payload.error) || 'Inference Queue request failed.');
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

  function jobClientLabel(job) {
    if (job.client === 'storyboard') return 'Storyboard';
    if (job.client === 'test') return 'Test';
    return 'Generate';
  }

  function testCandidateTitle(job) {
    if (job.candidateKind === 'base') return 'Base model';
    var file = String(job.candidateFile || '').trim().replace(/\\/g, '/').split('/').pop();
    if (!file) return String(job.label || '').trim() || 'Test Generations';
    var match = file.match(/^(.*)__epoch(\d+)\.safetensors$/i);
    return match ? match[1] + ' · epoch ' + match[2] : file.replace(/\.safetensors$/i, '');
  }

  function testWildcardSummary(job) {
    var values = Array.isArray(job && job.wildcardValues)
      ? job.wildcardValues.map(function (value) { return String(value || '').trim(); }).filter(Boolean)
      : [];
    if (!values.length) return '';
    var visible = values.slice(0, 4);
    if (values.length > visible.length) visible.push('+' + String(values.length - visible.length));
    return visible.join(' · ');
  }

  function jobContext(job) {
    var parts = [];
    if (job.client === 'storyboard') {
      if (job.storyTitle) parts.push(job.storyTitle);
      var sceneLabel = Number(job.sceneNumber) > 0 ? 'Scene ' + Number(job.sceneNumber) : '';
      if (job.sceneTitle) sceneLabel += (sceneLabel ? ': ' : '') + job.sceneTitle;
      if (sceneLabel) parts.push(sceneLabel);
      if (!sceneLabel && job.label) parts.push(job.label);
      else if (!sceneLabel && job.sceneId) parts.push('Scene ' + job.sceneId);
    } else if (job.client === 'test') {
      var wildcardSummary = testWildcardSummary(job);
      if (wildcardSummary) parts.push(wildcardSummary);
      else if (job.label) parts.push(job.label);
      if (!wildcardSummary && job.sessionId) parts.push(job.sessionId);
    } else if (job.label) {
      parts.push(job.label);
    }
    return parts.join(' · ') || 'Inference job';
  }

  function jobDetail(job) {
    var parts = [];
    if (job.client === 'test' && job.wildcardValues && job.wildcardValues.length) {
      if (job.candidateKind === 'base') parts.push('Base');
      else if (job.candidateFile) parts.push(String(job.candidateFile));
    }
    if (job.modelId) parts.push(String(job.modelId).replace(/_/g, ' '));
    var progress = formatInferenceProgress(job.progress);
    if (progress) parts.push(progress);
    if (job.providerStatus) parts.push('Provider ' + String(job.providerStatus).replace(/_/g, ' '));
    return parts.join(' · ');
  }

  function jobStatusLabel(job) {
    var status = String(job && job.status || '');
    if (status === 'queued') return job.queuePosition ? '#' + String(job.queuePosition) : 'Queued';
    if (status === 'backlog') return 'Backlog';
    if (status === 'starting') return 'Starting';
    if (status === 'running') return 'Running';
    if (status === 'stopping') return 'Stopping';
    return status.replace(/_/g, ' ') || 'Unknown';
  }

  function formatJobAge(job) {
    var status = String(job && job.status || '');
    var since = ['starting', 'running', 'stopping'].indexOf(status) !== -1
      ? Number(job.startedAt || 0)
      : Number(job.createdAt || 0);
    if (!since) return '';
    var seconds = Math.max(0, Math.round(Date.now() / 1000 - since));
    if (seconds < 60) return String(seconds) + 's';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return String(minutes) + 'm';
    var hours = Math.floor(minutes / 60);
    var remainder = minutes % 60;
    return String(hours) + 'h' + (remainder ? ' ' + String(remainder) + 'm' : '');
  }

  function syncShellInferenceState(jobs) {
    var running = jobs.some(function (job) {
      return ['starting', 'running', 'stopping'].indexOf(String(job.status || '')) !== -1;
    });
    if (typeof window.setShellInferenceActive === 'function') window.setShellInferenceActive(running);
  }

  function reportExecutionFailure(queue) {
    var reason = queue && queue.paused ? String(queue.pauseReason || '').trim() : '';
    if (!reason.startsWith('Inference paused after an execution error:')) {
      state.reportedExecutionFailure = '';
      return;
    }
    if (reason === state.reportedExecutionFailure) return;
    state.reportedExecutionFailure = reason;
    window.reportConsoleError('Inference Queue', new Error(reason));
  }

  function formatExecutionFailure(reason) {
    var prefix = 'Inference paused after an execution error:';
    var full = String(reason || '').trim();
    var detail = full.startsWith(prefix) ? full.slice(prefix.length).trim() : full;
    var firstLine = detail.split('\n')[0].trim();
    return {
      summary: firstLine || 'Inference execution failed.',
      detail: detail,
      full: full
    };
  }

  function renderFailureDetails() {
    var panel = el('inference-queue-error');
    var summary = el('inference-queue-error-message');
    var traceback = el('inference-queue-error-traceback');
    var source = el('inference-queue-error-source');
    if (!panel || !summary || !traceback) return;
    var failed = state.queue.paused &&
      String(state.queue.pauseReason || '').startsWith('Inference paused after an execution error:');
    panel.classList.toggle('hidden', !failed);
    var failedJob = failed && Array.isArray(state.queue.jobs) && state.queue.jobs.find(function (job) {
      return String(job.jobId || '') === String(state.queue.failedJobId || '');
    });
    if (source) {
      source.classList.toggle('hidden', !failedJob);
      source.dataset.jobId = failedJob ? String(failedJob.jobId || '') : '';
      if (failedJob) source.textContent = 'Open ' + jobClientLabel(failedJob) + ' source';
    }
    if (!failed) return;
    var error = formatExecutionFailure(state.queue.pauseReason);
    summary.textContent = error.summary;
    traceback.textContent = error.detail;
  }

  function renderToggle(jobs) {
    var toggles = document.querySelectorAll('[data-inference-queue-toggle]');
    if (!toggles.length) return;
    var running = jobs.filter(function (job) {
      return ['starting', 'running', 'stopping'].indexOf(String(job.status || '')) !== -1;
    }).length;
    var queued = jobs.filter(function (job) { return String(job.status || '') === 'queued'; }).length;
    var backlogJobs = jobs.filter(function (job) { return String(job.status || '') === 'backlog'; });
    var backlog = backlogJobs.length;
    var count = running + queued + backlog;
    var activeCount = state.queue.paused ? running : (running + queued);
    var title = [
      running ? String(running) + ' running' : '',
      queued ? String(queued) + ' queued' : '',
      backlog ? String(backlog) + ' backlog' : ''
    ].filter(Boolean).join(' · ');
    title = title ? ('Inference · ' + title) : 'Inference Queue';
    if (state.queue.paused && state.queue.pauseReason) title += '\n' + state.queue.pauseReason;
    var failure = state.queue.paused && String(state.queue.pauseReason || '').startsWith('Inference paused after an execution error:');

    Array.prototype.forEach.call(toggles, function (toggle) {
      var isRail = toggle.hasAttribute('data-inference-queue-rail');
      if (!isRail) toggle.textContent = count ? ('Inference Queue · ' + count) : 'Inference Queue';
      toggle.title = title;
      toggle.setAttribute('aria-label', title);
      toggle.setAttribute('aria-expanded', state.open ? 'true' : 'false');
      toggle.classList.toggle('inference-active', activeCount > 0);
      toggle.classList.toggle('inference-has-error', !!failure);
      if (isRail) {
        var badge = toggle.querySelector('[data-inference-queue-badge]');
        if (badge) {
          badge.textContent = count > 99 ? '99+' : String(count);
          badge.classList.toggle('hidden', count === 0);
        }
      }
    });
  }

  function createRow(job) {
    var row = document.createElement('article');
    row.className = 'inference-queue-row';
    row.dataset.inferenceJobId = String(job.jobId || '');
    row.dataset.queueDragLane = 'inference';
    row.dataset.queueDragId = String(job.jobId || '');

    var position = document.createElement('span');
    position.className = 'inference-queue-position';
    position.dataset.queuePosition = '1';

    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'inference-queue-copy inference-queue-link';
    copy.dataset.inferenceQueueOpen = '1';
    copy.title = 'Open this job\'s screen';
    var heading = document.createElement('span');
    heading.className = 'inference-queue-heading';
    var title = document.createElement('strong');
    title.dataset.queueTitle = '1';
    heading.appendChild(position);
    heading.appendChild(title);
    var context = document.createElement('span');
    context.dataset.queueContext = '1';
    var detail = document.createElement('small');
    detail.dataset.queueDetail = '1';
    copy.appendChild(heading);
    copy.appendChild(context);
    copy.appendChild(detail);

    var actions = document.createElement('div');
    actions.className = 'inference-queue-actions';

    var handle = document.createElement('span');
    handle.className = 'job-queue-drag-handle';
    handle.textContent = '\u283f';
    handle.title = 'Drag to reorder queued inference';
    handle.draggable = true;
    handle.setAttribute('aria-hidden', 'true');
    row.appendChild(handle);
    row.appendChild(copy);
    row.appendChild(actions);
    return row;
  }

  function syncRow(row, job, queuedCount) {
    row.className = 'inference-queue-row status-' + String(job.status || '') +
      (job.client === 'test' ? ' client-test' : '');
    var position = row.querySelector('[data-queue-position]');
    var title = row.querySelector('[data-queue-title]');
    var context = row.querySelector('[data-queue-context]');
    var detail = row.querySelector('[data-queue-detail]');
    var actions = row.querySelector('.inference-queue-actions');
    var status = String(job.status || '');
    var handle = row.querySelector('.job-queue-drag-handle');
    if (handle) handle.classList.toggle('hidden', status !== 'queued');

    if (position) {
      position.textContent = jobStatusLabel(job);
      position.title = status === 'queued' && job.queuePosition
        ? 'Queued · position #' + String(job.queuePosition)
        : position.textContent;
    }
    if (title) title.textContent = job.client === 'test' ? testCandidateTitle(job) : jobClientLabel(job);
    if (context) {
      context.textContent = jobContext(job);
      context.title = job.client === 'test' && Array.isArray(job.wildcardValues) && job.wildcardValues.length
        ? job.wildcardValues.join(' · ')
        : context.textContent;
    }
    var active = ['starting', 'running', 'stopping'].indexOf(status) !== -1;
    var age = formatJobAge(job);
    if (detail) {
      var detailText = job.client === 'test'
        ? (active ? [
            formatInferenceProgress(job.progress),
            job.providerStatus && job.providerStatus !== 'in_progress'
              ? 'Provider ' + String(job.providerStatus).replace(/_/g, ' ') : '',
            age ? 'Active ' + age : ''
          ].filter(Boolean).join(' · ') : '')
        : [jobDetail(job), age ? (active ? 'Active ' : 'Waiting ') + age : ''].filter(Boolean).join(' · ');
      detail.textContent = detailText;
      detail.classList.toggle('hidden', !detailText);
    }
    var link = row.querySelector('[data-inference-queue-open]');
    if (link) {
      link.dataset.jobId = String(job.jobId || '');
      var tooltip = ['Open ' + jobClientLabel(job)];
      if (job.client === 'test') {
        if (job.candidateKind === 'base') tooltip.push('Base model');
        else if (job.candidateFile) tooltip.push(String(job.candidateFile));
        if (job.modelId) tooltip.push(String(job.modelId).replace(/_/g, ' '));
        if (job.providerStatus) tooltip.push('Provider ' + String(job.providerStatus).replace(/_/g, ' '));
        var progress = formatInferenceProgress(job.progress);
        if (progress) tooltip.push(progress);
        if (age) tooltip.push((active ? 'Active ' : 'Waiting ') + age);
      }
      link.title = tooltip.join('\n');
    }

    var preserveActions = row.dataset.inferenceQueueStatus === status;
    row.dataset.inferenceQueueStatus = status;
    if (actions && !preserveActions) {
      actions.innerHTML = '';
      if (status === 'backlog') {
        var addToQueue = document.createElement('button');
        addToQueue.type = 'button';
        addToQueue.className = 'review-captions-btn';
        addToQueue.dataset.inferenceQueueAction = 'add_to_queue';
        addToQueue.dataset.jobId = String(job.jobId || '');
        addToQueue.textContent = 'Add to Queue';
        actions.appendChild(addToQueue);

        var backlogCancel = document.createElement('button');
        backlogCancel.type = 'button';
        backlogCancel.className = 'review-captions-btn';
        backlogCancel.dataset.inferenceQueueAction = 'cancel';
        backlogCancel.dataset.jobId = String(job.jobId || '');
        backlogCancel.textContent = 'Cancel';
        actions.appendChild(backlogCancel);
      } else if (status === 'queued') {
        var up = document.createElement('button');
        up.type = 'button';
        up.className = 'review-captions-btn inference-queue-icon-action';
        up.dataset.inferenceQueueAction = 'reorder_up';
        up.dataset.jobId = String(job.jobId || '');
        up.textContent = '↑';
        up.title = 'Move earlier (Shift-click: move to top)';
        up.setAttribute('aria-label', 'Move inference job earlier (Shift-click: move to top)');
        up.disabled = Number(job.queuePosition || 0) <= 1;
        actions.appendChild(up);

        var down = document.createElement('button');
        down.type = 'button';
        down.className = 'review-captions-btn inference-queue-icon-action';
        down.dataset.inferenceQueueAction = 'reorder_down';
        down.dataset.jobId = String(job.jobId || '');
        down.textContent = '↓';
        down.title = 'Move later (Shift-click: move to bottom)';
        down.setAttribute('aria-label', 'Move inference job later (Shift-click: move to bottom)');
        down.disabled = Number(job.queuePosition || 0) >= Number(queuedCount || 0);
        actions.appendChild(down);

        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'review-captions-btn';
        cancel.dataset.inferenceQueueAction = 'cancel';
        cancel.dataset.jobId = String(job.jobId || '');
        cancel.textContent = 'Cancel';
        actions.appendChild(cancel);
      } else if (['starting', 'running', 'stopping'].indexOf(status) !== -1) {
        var stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'review-captions-btn';
        stop.dataset.inferenceQueueAction = 'backlog';
        stop.dataset.jobId = String(job.jobId || '');
        stop.textContent = status === 'stopping'
          ? (job.requestedAction === 'backlog' ? 'Backlogging…' : 'Stopping…')
          : 'Backlog';
        stop.disabled = status === 'stopping';
        actions.appendChild(stop);
      }
    }
    var destination = row.querySelector('[data-inference-job-destination]');
    if (active && !destination) {
      destination = document.createElement('button');
      destination.type = 'button';
      destination.className = 'review-captions-btn inference-queue-icon-action';
      destination.dataset.inferenceJobDestination = '1';
      destination.textContent = '↗';
      actions.appendChild(destination);
    }
    if (destination) {
      destination.classList.toggle('hidden', !active);
      destination.dataset.jobId = String(job.jobId || '');
      destination.title = 'Open ' + jobClientLabel(job);
      destination.setAttribute('aria-label', 'Open ' + jobClientLabel(job) + ' job');
    }
    // Membership changes can change the boundary buttons without changing
    // this row's status. Keep its actual buttons (and pointer focus) intact.
    if (actions && preserveActions && status === 'queued') {
      var earlier = actions.querySelector('[data-inference-queue-action="reorder_up"]');
      var later = actions.querySelector('[data-inference-queue-action="reorder_down"]');
      if (earlier) earlier.disabled = Number(job.queuePosition || 0) <= 1;
      if (later) later.disabled = Number(job.queuePosition || 0) >= Number(queuedCount || 0);
    }
  }

  function reconcileQueueChildren(host, wanted) {
    // Remove only rows/sections that no longer exist. Inserting the remaining
    // nodes by key preserves unaffected controls through queue transitions.
    var keep = new Set(wanted);
    Array.prototype.slice.call(host.children).forEach(function (child) {
      if (!keep.has(child)) child.remove();
    });
    wanted.forEach(function (node, index) {
      if (host.children[index] !== node) host.insertBefore(node, host.children[index] || null);
    });
  }

  function render() {
    var jobs = Array.isArray(state.queue.jobs) ? state.queue.jobs : [];
    renderToggle(jobs);
    renderFailureDetails();
    syncShellInferenceState(jobs);

    var drawer = el('inference-queue-drawer');
    if (drawer) {
      drawer.classList.toggle('hidden', !state.open);
      drawer.setAttribute('aria-hidden', state.open ? 'false' : 'true');
    }
    // Keep background badges and Activity live without reconciling hidden rows.
    if (!state.open) return;

    var host = el('inference-queue-list');
    var summary = el('inference-queue-summary');
    var pauseButton = el('inference-queue-pause');
    var clearButton = el('inference-queue-clear');
    if (!drawer || !host || !summary || !pauseButton || !clearButton) return;

    var running = jobs.filter(function (job) {
      return ['starting', 'running', 'stopping'].indexOf(String(job.status || '')) !== -1;
    }).length;
    var queued = jobs.filter(function (job) { return String(job.status || '') === 'queued'; }).length;
    var backlogJobs = jobs.filter(function (job) { return String(job.status || '') === 'backlog'; });
    var backlog = backlogJobs.length;
    var counts = [
      running ? String(running) + ' running' : '',
      queued ? String(queued) + ' queued' : '',
      backlog ? String(backlog) + ' backlog' : ''
    ].filter(Boolean).join(' · ');
    if (document.getElementById('job-queue-tab-inference').getAttribute('aria-selected') === 'true') {
    summary.textContent = state.queue.paused
      ? (String(state.queue.pauseReason || '').startsWith('Inference paused after an execution error:')
        ? 'Inference paused · execution error'
        : String(state.queue.pauseReason || 'Inference is temporarily waiting.'))
      : (String(state.queue.waitReason || '').trim() || counts || 'No inference work');
    summary.classList.toggle('inference-queue-failure',
      state.queue.paused && String(state.queue.pauseReason || '').startsWith('Inference paused after an execution error:'));
    summary.title = summary.textContent;

    var hasPending = jobs.some(function (job) {
      return ['queued', 'backlog'].indexOf(String(job.status || '')) !== -1;
    });
    pauseButton.textContent = state.queue.paused ? 'Resume' : 'Pause';
    pauseButton.dataset.inferenceQueueAction = state.queue.paused ? 'resume_queue' : 'pause_queue';
    pauseButton.title = state.queue.paused
      ? 'Resume inference scheduling'
      : 'Pause inference scheduling after the current job';
    pauseButton.classList.toggle('hidden', !jobs.length && !state.queue.paused);
    clearButton.classList.toggle('hidden', !hasPending);
    clearButton.disabled = !hasPending;

    }
    var previousRows = new Map();
    Array.prototype.forEach.call(host.querySelectorAll('.inference-queue-row'), function (row) {
      previousRows.set(row.dataset.inferenceJobId, row);
    });
    var wanted = [];
    function addJob(job) {
      var row = previousRows.get(String(job.jobId || '')) || createRow(job);
      syncRow(row, job, queued);
      wanted.push(row);
    }
    if (!jobs.length) {
      var empty = host.querySelector('.inference-queue-empty') || document.createElement('div');
      empty.className = 'inference-queue-empty';
      empty.textContent = 'No queued or backlogged inference.';
      reconcileQueueChildren(host, [empty]);
      return;
    }

    var queuedJobs = jobs.filter(function (job) { return String(job.status || '') === 'queued'; });
    var activeJobs = jobs.filter(function (job) {
      var status = String(job.status || '');
      return status !== 'queued' && status !== 'backlog';
    });

    activeJobs.forEach(addJob);

    if (queued) {
      var queuedHeading = host.querySelector('.inference-queued-heading');
      if (!queuedHeading) {
        queuedHeading = document.createElement('div');
        queuedHeading.className = 'inference-backlog-heading inference-queued-heading';

        var queuedCopy = document.createElement('div');
        var queuedTitle = document.createElement('strong');
        queuedTitle.textContent = 'Queue';
        var queuedCount = document.createElement('span');
        queuedCopy.appendChild(queuedTitle);
        queuedCopy.appendChild(queuedCount);
        queuedHeading.appendChild(queuedCopy);

        var queuedActions = document.createElement('div');
        queuedActions.className = 'inference-queue-section-actions';
        var moveAll = document.createElement('button');
        moveAll.type = 'button';
        moveAll.className = 'review-captions-btn';
        moveAll.dataset.inferenceQueueAction = 'move_all_to_backlog';
        moveAll.textContent = 'Move all to Backlog';
        queuedActions.appendChild(moveAll);
        queuedHeading.appendChild(queuedActions);
      }
      queuedHeading.querySelector('span').textContent = String(queued);
      wanted.push(queuedHeading);
    }

    queuedJobs.forEach(addJob);

    if (backlogJobs.length) {
      var heading = host.querySelector('.inference-backlog-heading:not(.inference-queued-heading)');
      if (!heading) {
        heading = document.createElement('div');
        heading.className = 'inference-backlog-heading';
        var headingCopy = document.createElement('div');
        var headingTitle = document.createElement('strong');
        headingTitle.textContent = 'Backlog';
        var headingCount = document.createElement('span');
        headingCopy.appendChild(headingTitle);
        headingCopy.appendChild(headingCount);
        heading.appendChild(headingCopy);

        var backlogActions = document.createElement('div');
        backlogActions.className = 'inference-queue-section-actions';
        var addAll = document.createElement('button');
        addAll.type = 'button';
        addAll.className = 'review-captions-btn';
        addAll.dataset.inferenceQueueAction = 'add_all_to_queue';
        addAll.textContent = 'Add all to Queue';
        backlogActions.appendChild(addAll);
        heading.appendChild(backlogActions);
      }
      heading.querySelector('span').textContent = String(backlogJobs.length);
      wanted.push(heading);
      backlogJobs.forEach(addJob);
    }
    reconcileQueueChildren(host, wanted);
  }

  function refresh() {
    if (state.pending) return Promise.resolve(state.queue);
    state.pending = true;
    return requestJson('/fs/inference').then(function (payload) {
      state.queue = payload.queue || { jobs: [], paused: false, pauseReason: '' };
      reportExecutionFailure(state.queue);
      render();
      window.dispatchEvent(new CustomEvent('webcap:inference-queue-snapshot', {
        detail: { queue: state.queue }
      }));
      return state.queue;
    }).catch(function (err) {
      if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Inference Queue', err);
      return state.queue;
    }).then(function (queue) {
      state.pending = false;
      return queue;
    });
  }

  function schedule() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = 0;
    state.timer = setTimeout(function () {
      refresh().then(schedule);
    }, state.open ? 2000 : (hasActiveQueueWork() ? 4000 : 15000));
  }

  function setOpen(open, internal) {
    if (window.isOperationsDrawerMounted && !internal) {
      if (open) window.openOperationsDrawer('queues');
      else window.closeOperationsDrawer(false);
      return;
    }
    var wasOpen = state.open;
    state.open = !!open;
    if (state.open && !wasOpen) window.dispatchEvent(new Event('webcap:job-queues-opened'));
    if (state.open && !internal && typeof window.setDirectorChatOpen === 'function') window.setDirectorChatOpen(false);
    if (state.open && !internal && typeof window.setActivityDrawerOpen === 'function') {
      window.setActivityDrawerOpen(false);
    }
    if (state.open) {
      refresh().then(schedule);
      return;
    }
    render();
    schedule();
  }

  function syncSurface(workspace) {
    state.workspace = String(workspace || '');
    render();
    refresh().then(schedule);
  }

  function openJobScreen(jobId) {
    var job = state.queue.jobs.find(function (entry) {
      return String(entry.jobId || '') === String(jobId || '');
    });
    if (!job) throw new Error('Inference job is no longer in the queue: ' + String(jobId || ''));
    // Route from this authoritative queue snapshot, not a potentially stale Activity poll.
    window.openActivityItemDestination(Object.assign({}, job, {
      id: String(job.jobId || ''),
      kind: String(job.client || 'generate')
    }));
  }

  function action(operation, jobId, position, toBoundary) {
    var payload = {
      operation: operation,
      jobId: String(jobId || '')
    };
    if (operation === 'reorder' && position != null) payload.position = position;
    if (operation === 'reorder_up' || operation === 'reorder_down') {
      payload.operation = 'reorder';
      payload.direction = operation === 'reorder_up'
        ? (toBoundary ? 'top' : 'up')
        : (toBoundary ? 'bottom' : 'down');
    }
    return postJson('/fs/inference', payload).then(function () {
      window.dispatchEvent(new CustomEvent('webcap:inference-queue-changed', {
        detail: { operation: operation, jobId: String(jobId || '') }
      }));
      return refresh();
    }).catch(function (err) {
      if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Inference Queue', err);
    });
  }

  window.reorderInferenceQueueToPosition = function (id, position) { return action('reorder', id, position); };

  function bind() {
    var toggles = document.querySelectorAll('[data-inference-queue-toggle]');
    var drawer = el('inference-queue-drawer');
    var close = el('inference-queue-close');
    var pause = el('inference-queue-pause');
    var clear = el('inference-queue-clear');
    var list = el('inference-queue-list');
    if (!toggles.length || !drawer || !close || !pause || !clear || !list) return;

    Array.prototype.forEach.call(toggles, function (toggle) {
      toggle.onclick = function () {
        if (window.isOperationsDrawerMounted) {
          if (window.isOperationsDrawerVisible()) window.selectOperationsSection('queues');
          else window.openOperationsDrawer('queues');
        } else setOpen(!state.open);
      };
    });
    close.onclick = function () { setOpen(false); };
    pause.onclick = function () {
      action(pause.dataset.inferenceQueueAction || 'pause_queue');
    };
    clear.onclick = function () { action('clear_all'); };
    var failureSource = el('inference-queue-error-source');
    if (failureSource) failureSource.onclick = function () {
      if (failureSource.dataset.jobId) openJobScreen(failureSource.dataset.jobId);
    };
    el('inference-queue-error-copy').onclick = function () {
      var failure = formatExecutionFailure(state.queue.pauseReason);
      navigator.clipboard.writeText(failure.full).catch(function (err) {
        window.reportConsoleError('Inference Queue · Copy Error', err);
      });
    };
    list.onclick = function (event) {
      var destination = event.target.closest('[data-inference-job-destination]');
      if (destination) { openJobScreen(destination.dataset.jobId); return; }
      var actionButton = event.target.closest('[data-inference-queue-action]');
      if (actionButton) {
        action(actionButton.dataset.inferenceQueueAction, actionButton.dataset.jobId, null, event.shiftKey);
        return;
      }
      var link = event.target.closest('[data-inference-queue-open]');
      if (link) openJobScreen(link.dataset.jobId);
    };
    document.addEventListener('pointerdown', function (event) {
      if (window.isOperationsDrawerMounted || !state.open || drawer.contains(event.target)) return;
      var toggle = event.target.closest('[data-inference-queue-toggle]');
      if (toggle) return;
      setOpen(false);
    });
    window.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && state.open && !window.isOperationsDrawerMounted) setOpen(false);
    });
  }

  window.syncInferenceQueueSurface = syncSurface;
  window.refreshInferenceQueue = refresh;
  window.getInferenceQueueSnapshot = function () { return state.queue; };
  window.setInferenceQueueOpen = setOpen;
  bind();
  if (typeof window.deriveShellNavigationState === 'function') {
    syncSurface(window.deriveShellNavigationState().activity);
  }
})();
