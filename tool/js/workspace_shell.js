var workspaceState = {
  surface: 'default',
  previousSurface: 'default',
  sidebarHidden: false
};

var shellNavigationState = {
  activity: 'prep',
  workspaceRoot: 'prep',
  contextKind: 'set',
  immersive: false
};

var shellSystemStatusState = {
  pending: false,
  timer: 0,
  gpu: null,
  ram: null,
  disk: null,
  error: ''
};
var SHELL_SYSTEM_STATUS_INTERVAL_MS = 30000;
var shellTrainingHistorySets = [];
var shellRecentSetsLoading = null;
var SHELL_RECENT_SETS_SESSION_KEY = 'webcap.recentSets';
var shellRecentSets = loadShellRecentSets();

function loadShellRecentSets() {
  try {
    var saved = JSON.parse(sessionStorage.getItem(SHELL_RECENT_SETS_SESSION_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter(Boolean).slice(0, 8) : [];
  } catch (err) {
    console.warn('[Workspace] Could not restore recent Sets:', err);
    return [];
  }
}

function rememberShellRecentSet(folder) {
  var target = String(folder || '').replace(/^[/\\]+|[/\\]+$/g, '');
  if (!target) return;
  shellRecentSets = [{ folder: target, label: shellSetLabel(target) }].concat(
    shellRecentSets.filter(function (item) { return item && item.folder !== target; })
  ).slice(0, 8);
  try {
    sessionStorage.setItem(SHELL_RECENT_SETS_SESSION_KEY, JSON.stringify(shellRecentSets));
  } catch (err) {
    console.warn('[Workspace] Could not persist recent Sets:', err);
  }
}

var initialShellLocationRoute = parseShellLocationRoute();
var initialShellLocationRestored = false;
var initialShellLocationRestoring = false;
var WORKBENCH_RAIL_SESSION_KEY = 'webcap.workbenchRailCollapsedByView';
var workbenchRailCollapsedByView = loadWorkbenchRailSessionState();

function loadWorkbenchRailSessionState() {
  try {
    var saved = sessionStorage.getItem(WORKBENCH_RAIL_SESSION_KEY);
    return saved ? JSON.parse(saved) : {};
  } catch (err) {
    console.warn('[Workspace] Could not restore workbench rail state:', err);
    return {};
  }
}

function getWorkspaceViewMode() {
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  if (surface === 'grid' || surface === 'focus') return surface;
  return 'single';
}

function getWorkbenchRailViewMode() {
  return getWorkspaceViewMode();
}

function isWorkbenchRailAvailable() {
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  return surface === 'default' || surface === 'focus';
}

function isWorkbenchRailCollapsed() {
  var viewMode = getWorkbenchRailViewMode();
  if (Object.prototype.hasOwnProperty.call(workbenchRailCollapsedByView, viewMode)) {
    return !!workbenchRailCollapsedByView[viewMode];
  }
  return viewMode === 'grid';
}

function setWorkbenchRailCollapsed(collapsed) {
  var viewMode = getWorkbenchRailViewMode();
  workbenchRailCollapsedByView[viewMode] = !!collapsed;
  try {
    sessionStorage.setItem(WORKBENCH_RAIL_SESSION_KEY, JSON.stringify(workbenchRailCollapsedByView));
  } catch (err) {
    console.warn('[Workspace] Could not persist workbench rail state:', err);
  }
  syncWorkbenchRailUi();
}

function syncWorkbenchRailUi() {
  if (!ui || !ui.appEl) return;
  var toggleBtn = document.getElementById('workbench-rail-toggle-btn');
  var available = isWorkbenchRailAvailable();
  var collapsed = available && isWorkbenchRailCollapsed();
  ui.appEl.classList.toggle('workbench-rail-collapsed', collapsed);
  // Rail layout changes do not fire window resize; reposition the open editor dock.
  if (typeof syncCaptionAssistEditorDock === 'function') {
    window.requestAnimationFrame(syncCaptionAssistEditorDock);
  }
  if (!toggleBtn) return;
  toggleBtn.classList.toggle('hidden', !available);
  toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  toggleBtn.setAttribute('aria-label', collapsed ? 'Expand workbench rail' : 'Collapse workbench rail');
  toggleBtn.title = collapsed ? 'Expand workbench rail' : 'Collapse workbench rail';
  toggleBtn.innerHTML = collapsed ? '&#9664;' : '&#9654;';
}
function syncWorkspaceHeaderUi() {
  if (!ui || !ui.appEl) return;
  var viewMode = getWorkspaceViewMode();
  ui.appEl.classList.remove('workspace-view-single', 'workspace-view-grid', 'workspace-view-focus');
  ui.appEl.classList.add('workspace-view-' + viewMode);
  var viewButtons = {
    focus: document.getElementById('preview-open-focused-btn')
  };
  Object.keys(viewButtons).forEach(function (key) {
    var btn = viewButtons[key];
    if (!btn) return;
    var active = key === viewMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  syncWorkbenchRailUi();
}

function normalizeShellRouteWorkspace(value) {
  var workspace = String(value || '').trim().toLowerCase();
  if (workspace === 'training') return 'training';
  if (workspace === 'generate') return 'generate';
  if (workspace === 'test') return 'test';
  if (workspace === 'storyboard') return 'storyboard';
  if (workspace === 'storage') return 'storage';
  if (workspace === 'media') return 'media';
  if (workspace === 'review') return 'review';
  if (workspace === 'grid') return 'grid';
  return 'prep';
}

function parseShellLocationRoute() {
  var hash = String(window.location && window.location.hash || '');
  if (!hash || hash.indexOf('#/') !== 0) return null;
  var body = hash.slice(2);
  var queryIndex = body.indexOf('?');
  var workspace = normalizeShellRouteWorkspace(queryIndex >= 0 ? body.slice(0, queryIndex) : body);
  var params = new URLSearchParams(queryIndex >= 0 ? body.slice(queryIndex + 1) : '');
  var folder = String(params.get('folder') || '').replace(/^[/\\]+|[/\\]+$/g, '');
  var scope = params.get('scope') === 'global' ? 'global' : 'set';
  return {
    workspace: workspace, folder: folder, scope: scope,
    evaluationMethod: workspace === 'test' ? (['finder', 'analytics', 'references'].includes(params.get('method')) ? params.get('method') : 'tests') : '',
    storyId: String(params.get('story') || ''),
    sceneId: String(params.get('scene') || '')
  };
}

function currentShellRouteWorkspace() {
  var navigation = deriveShellNavigationState();
  if (navigation.activity === 'generate') return 'generate';
  if (navigation.activity === 'test') return 'test';
  if (navigation.activity === 'storyboard') return 'storyboard';
  if (navigation.activity === 'storage') return 'storage';
  if (navigation.activity === 'media') return 'media';
  if (navigation.workspaceRoot === 'training') return 'training';
  if (navigation.workspaceRoot === 'review') return 'review';
  if (navigation.workspaceRoot === 'grid') return 'grid';
  return 'prep';
}

function syncShellLocationRoute(options) {
  var opts = options || {};
  if (!window.history || typeof window.history.replaceState !== 'function') return;
  if (initialShellLocationRoute && !initialShellLocationRestored) return;
  var workspace = currentShellRouteWorkspace();
  var params = new URLSearchParams();
  var folder = String(state && state.folder || '');
  if (folder && workspace !== 'storyboard' && workspace !== 'generate') params.set('folder', folder);
  if (workspace === 'training' && getTrainingWorkspaceEntryKind() === 'global') params.set('scope', 'global');
  if (workspace === 'media') window.appendMediaExplorerRouteParams(params);
  if (workspace === 'test') {
    var evaluationMethod = window.epochFinderCurrentMode();
    if (evaluationMethod !== 'tests') params.set('method', evaluationMethod);
  }
  if (workspace === 'storyboard') {
    var storyTarget = window.getStoryboardRouteTarget();
    if (storyTarget.storyId) params.set('story', storyTarget.storyId);
    if (storyTarget.storyId && storyTarget.sceneId) params.set('scene', storyTarget.sceneId);
  }
  var nextHash = '#/' + workspace + (params.toString() ? '?' + params.toString() : '');
  if (window.location.hash === nextHash) return;
  var nextUrl = window.location.pathname + window.location.search + nextHash;
  if (opts.push && workspace === 'test') window.history.pushState(null, '', nextUrl);
  else window.history.replaceState(null, '', nextUrl);
}

function applyInitialShellLocationRoute() {
  initialShellLocationRoute = parseShellLocationRoute();
  if (!initialShellLocationRoute) return null;
  if (initialShellLocationRoute.folder) {
    state.folder = initialShellLocationRoute.folder;
    state.dirStack = [{ name: '' }].concat(initialShellLocationRoute.folder.split('/').filter(Boolean).map(function (name) {
      return { name: name };
    }));
  }
  return initialShellLocationRoute;
}

function restoreInitialShellLocationRoute() {
  if (initialShellLocationRestored || initialShellLocationRestoring) return;
  var route = initialShellLocationRoute;
  if (route && route.workspace === 'storyboard') {
    // Keep the incoming bookmark authoritative until the requested Scene is selected.
    // A Story load renders its first Scene before the asynchronous focus handoff.
    initialShellLocationRestoring = true;
    return Promise.resolve().then(function () {
      return window.openStoryboardActivity({ storyId: route.storyId, sceneId: route.sceneId });
    }).finally(function () {
      initialShellLocationRestoring = false;
      initialShellLocationRestored = true;
      initialShellLocationRoute = null;
      var selected = window.getStoryboardRouteTarget();
      // Do not silently replace a missing Story/Scene link with the first Story.
      // The Storyboard owner already reports the concrete navigation failure.
      if ((!route.storyId || selected.storyId === route.storyId) &&
          (!route.sceneId || selected.sceneId === route.sceneId)) {
        syncShellLocationRoute();
      }
    });
  }
  initialShellLocationRestored = true;
  initialShellLocationRoute = null;
  if (!route) {
    syncShellLocationRoute();
    return;
  }
  if (route.workspace === 'training') {
    openTrainingSurface(route.scope === 'global' ? 'global' : 'set');
  } else if (route.workspace === 'review') {
    setWorkspaceSurface('reviewOutput');
  } else if (route.workspace === 'grid' && typeof openMediaGridSurface === 'function') {
    openMediaGridSurface();
  } else if (route.workspace === 'generate' && typeof window.openGenerateActivity === 'function') {
    window.openGenerateActivity();
  } else if (route.workspace === 'test') {
    openTestGenerationsFromShell();
    if (currentShellRouteWorkspace() === 'test') window.epochFinderShowMode(route.evaluationMethod);
  } else if (route.workspace === 'media' && typeof window.openMediaExplorerActivity === 'function') {
    window.openMediaExplorerActivity();
  } else if (route.workspace === 'storage' && typeof window.openStorageActivity === 'function') {
    window.openStorageActivity();
  } else {
    setWorkspaceSurface('default', { skipRemember: true });
  }
  syncShellLocationRoute();
}

function normalizeWorkspaceSurface(surface) {
  var value = String(surface || '').trim().toLowerCase();
  if (value === 'grid') return 'grid';
  if (value === 'focus') return 'focus';
  if (value === 'reviewoutput') return 'reviewOutput';
  if (value === 'training') return 'training';
  if (value === 'configeditor') return 'configEditor';
  if (value === 'dashboard') return 'dashboard';
  return 'default';
}

function setShellImmersive(nextImmersive) {
  shellNavigationState.immersive = !!nextImmersive;
  var frame = document.getElementById('app-frame');
  if (frame) frame.classList.toggle('shell-immersive', shellNavigationState.immersive);
}

function toggleShellImmersive() {
  setShellImmersive(!shellNavigationState.immersive);
}

function deriveShellNavigationState() {
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  var generateOpen = !!document.querySelector('.generate-workspace:not(.hidden)');
  var testOpen = !!document.querySelector('.test-generations-pane:not(.hidden)');
  var storyboardOpen = !!document.querySelector('.storyboard-workspace:not(.hidden)');
  var storageOpen = !!document.querySelector('.storage-workspace:not(.hidden)');
  var mediaOpen = !!document.querySelector('.media-explorer-workspace:not(.hidden)');
  var activity = mediaOpen ? 'media' : (storageOpen ? 'storage' : (generateOpen ? 'generate' : (storyboardOpen ? 'storyboard' : (testOpen ? 'test' : (surface === 'training' ? 'training' : 'prep')))));
  var workspaceRoot = mediaOpen ? 'media' : storageOpen
    ? 'storage'
    : (generateOpen
      ? 'generate'
      : (storyboardOpen
        ? 'storyboard'
        : (testOpen
          ? 'test'
          : (surface === 'training'
            ? 'training'
            : (surface === 'reviewOutput'
              ? 'review'
              : (surface === 'grid' ? 'grid' : (surface === 'focus' ? 'focus' : (surface === 'configEditor' ? 'config' : 'prep'))))))));
  var contextKind = activity === 'media' || activity === 'storyboard' || activity === 'generate' || activity === 'storage'
    ? 'none'
    : (activity === 'training' && getTrainingWorkspaceEntryKind() === 'global'
      ? 'global'
      : (state && state.folder ? 'set' : 'none'));
  shellNavigationState.activity = activity;
  shellNavigationState.workspaceRoot = workspaceRoot;
  shellNavigationState.contextKind = contextKind;
  return shellNavigationState;
}

function formatShellGpuMemory(value) {
  var mib = Number(value);
  if (!isFinite(mib) || mib < 0) return '';
  return (mib / 1024).toFixed(1) + ' GiB';
}

function formatShellDiskSpace(value) {
  var bytes = Number(value);
  if (!isFinite(bytes) || bytes < 0) return '';
  return (bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 * 1024 ? 0 : 1) + ' GiB';
}

var shellWorkloadState = {
  trainingActive: false,
  testingActive: false,
  generatingActive: false,
  inferenceActive: false,
  directorActive: false,
  managedActive: false,
  managedLabels: [],
  managedLane: '',
  activityOpen: false,
  activityUnseen: 0
};

function shellManagedActivityLabel(item) {
  item = item && typeof item === 'object' ? item : {};
  var kind = String(item.kind || '');
  var operation = String(item.operation || '');
  var client = String(item.client || '');
  if (kind === 'training') return 'Training';
  if (kind === 'test') return 'Testing';
  if (kind === 'test-batch') return 'Batch Test';
  if (kind === 'storage') return 'Storage';
  if (kind === 'director') {
    if (operation === 'caption_vision_validate') return 'Vision QA';
    if (operation === 'vision_image_caption') return 'Vision sight';
    if (operation === 'vision_schema_suggest' || client === 'schema') return 'Schema Assist';
    if (client === 'caption') return 'Caption Assist';
    return 'Director';
  }
  if (kind === 'storyboard') return 'Storyboard';
  if (kind === 'generate') return 'Inference';
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Work';
}

function shellManagedActivityLane(active, gpuOwner) {
  var owner = String(gpuOwner || '').trim();
  if (owner === 'llm' || owner === 'inference' || owner === 'training') return owner;
  var items = Array.isArray(active) ? active : [];
  for (var i = 0; i < items.length; i += 1) {
    var lane = String(items[i] && items[i].lane || '').trim();
    if (lane === 'llm' || lane === 'inference' || lane === 'training') return lane;
  }
  return items.length ? 'work' : '';
}

function setShellManagedActivity(active, gpuOwner, activityPanel) {
  var labels = [];
  (Array.isArray(active) ? active : []).forEach(function (item) {
    var label = shellManagedActivityLabel(item);
    if (label && labels.indexOf(label) === -1) labels.push(label);
  });
  var owner = String(gpuOwner || '').trim();
  if (!labels.length && owner) {
    labels.push(owner === 'llm' ? 'LLM' : (owner === 'inference' ? 'Inference' : (owner === 'training' ? 'Training' : owner)));
  }
  shellWorkloadState.managedActive = !!(labels.length || owner);
  shellWorkloadState.managedLabels = labels.slice(0, 4);
  shellWorkloadState.managedLane = shellManagedActivityLane(active, owner);
  if (activityPanel) {
    shellWorkloadState.activityOpen = !!activityPanel.open;
    shellWorkloadState.activityUnseen = Math.max(0, Number(activityPanel.unseen) || 0);
  }
  renderShellSystemStatus();
}

function getShellWorkloadStatus() {
  if (shellWorkloadState.managedActive) {
    return {
      key: 'active',
      lane: shellWorkloadState.managedLane || 'work',
      label: shellWorkloadState.managedLabels.length ? shellWorkloadState.managedLabels.join(' + ') : 'Working'
    };
  }
  if (shellWorkloadState.trainingActive) return { key: 'active', lane: 'training', label: 'Training' };
  if (shellWorkloadState.testingActive) return { key: 'active', lane: 'inference', label: 'Testing' };
  if (shellWorkloadState.generatingActive) return { key: 'active', lane: 'inference', label: 'Generating' };
  if (shellWorkloadState.inferenceActive) return { key: 'active', lane: 'inference', label: 'Inference' };
  if (shellWorkloadState.directorActive) return { key: 'active', lane: 'llm', label: 'Director' };
  return { key: 'idle', lane: 'idle', label: 'Idle' };
}

function shellWorkloadIcon(lane) {
  if (lane === 'llm') {
    return '<svg class="shell-workload-icon shell-workload-icon--llm" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M1.5 9.5h2.2l1.8-5 2.4 8 2.2-6 1.7 3h2.7"></path>' +
    '</svg>';
  }
  if (lane === 'inference') {
    return '<svg class="shell-workload-icon shell-workload-icon--inference" viewBox="0 0 16 16" aria-hidden="true">' +
      '<rect x="2.25" y="3" width="11.5" height="10" rx="1.5"></rect>' +
      '<circle cx="5.1" cy="6.05" r="1.05"></circle>' +
      '<path d="M3.6 11l2.55-2.55 1.85 1.8 1.42-1.42L12.4 11"></path>' +
    '</svg>';
  }
  if (lane === 'training') {
    return '<svg class="shell-workload-icon shell-workload-icon--training" viewBox="0 0 16 16" aria-hidden="true">' +
      '<ellipse cx="7.05" cy="8.05" rx="4.15" ry="3.05"></ellipse>' +
      '<circle cx="12.15" cy="7.25" r="1.35"></circle>' +
      '<path d="M3.55 5.95L2.2 4.9M3.45 10.2l-1.35 1.05M9.1 5.35l1-1.25M9.25 10.65l1.15 1.25M2.95 8.05L1.6 7.5"></path>' +
      '<path d="M5.1 6.45c1.15.45 2.2.45 3.45 0M5.05 9.6c1.2-.45 2.35-.45 3.55 0"></path>' +
    '</svg>';
  }
  return '<svg class="shell-workload-icon shell-workload-icon--idle" viewBox="0 0 16 16" aria-hidden="true">' +
    '<circle class="shell-workload-ring" cx="8" cy="8" r="5.25"></circle>' +
    '<circle class="shell-workload-dot" cx="8" cy="2.75" r="1.35"></circle>' +
  '</svg>';
}

function setShellTrainingActive(active) {
  shellWorkloadState.trainingActive = !!active;
  renderShellSystemStatus();
}

function setShellTestingActive(active) {
  shellWorkloadState.testingActive = !!active;
  renderShellSystemStatus();
}

function setShellGeneratingActive(active) {
  shellWorkloadState.generatingActive = !!active;
  renderShellSystemStatus();
}

function setShellInferenceActive(active) {
  shellWorkloadState.inferenceActive = !!active;
  renderShellSystemStatus();
}

function setShellDirectorActive(active) {
  shellWorkloadState.directorActive = !!active;
  renderShellSystemStatus();
}

function renderShellSystemStatus() {
  var host = document.getElementById('shell-gpu-status');
  if (!host) return;

  // The status contents are refreshed frequently; delegate the click on the stable host.
  host.onclick = function (event) {
    if (event.target.closest('.shell-workload-indicator')) window.toggleActivityProgressFollower();
  };
  var parts = [];
  var workload = getShellWorkloadStatus();
  var laneLabel = workload.lane === 'llm'
    ? 'LLM'
    : (workload.lane === 'inference'
      ? 'Inference'
      : (workload.lane === 'training' ? 'Training' : ''));
  var workloadTitle = workload.key === 'idle'
    ? 'Idle'
    : ((laneLabel ? laneLabel + ' · ' : '') + workload.label);
  parts.push(
    '<button type="button" class="shell-workload-indicator is-' + workload.key + ' is-' + workload.lane + '" title="' + escapeHtml(workloadTitle) + ' · Activity panel" aria-label="Activity panel' + (shellWorkloadState.activityUnseen && !shellWorkloadState.activityOpen ? ' · ' + shellWorkloadState.activityUnseen + ' new' : '') + '" aria-expanded="' + (shellWorkloadState.activityOpen ? 'true' : 'false') + '" aria-controls="activity-monitor-drawer">' +
      shellWorkloadIcon(workload.lane) +
      (shellWorkloadState.activityUnseen && !shellWorkloadState.activityOpen
        ? '<span class="shell-workload-badge" aria-hidden="true">' + (shellWorkloadState.activityUnseen > 99 ? '99+' : String(shellWorkloadState.activityUnseen)) + '</span>'
        : '') +
    '</button>'
  );
  var gpu = shellSystemStatusState.gpu;
  if (gpu && gpu.available) {
    var gpus = Array.isArray(gpu.gpus) ? gpu.gpus : [];
    if (gpus.length) {
      var primary = gpus[0];
      var utilization = Number(primary.utilization);
      var memoryUsed = formatShellGpuMemory(primary.memoryUsed);
      var memoryTotal = formatShellGpuMemory(primary.memoryTotal);
      var gpuSummary = '<span class="shell-system-label">GPU</span>' +
        (isFinite(utilization) ? '<strong>' + Math.round(utilization) + '%</strong>' : '') +
        (memoryUsed && memoryTotal
          ? '<span class="shell-system-divider" aria-hidden="true">·</span><span class="shell-system-label">VRAM</span><strong>' +
            escapeHtml(memoryUsed) + ' / ' + escapeHtml(memoryTotal) + '</strong>'
          : '');
      parts.push('<span class="shell-system-gpu" title="Live GPU utilization and VRAM use.">' + gpuSummary + '</span>');
    }
  } else if (gpu && gpu.unsupported) {
    parts.push('<span class="shell-system-gpu" title="' + escapeHtml(gpu.error || 'Live GPU telemetry is unsupported on this system.') + '">' +
      '<span class="shell-system-label">GPU</span> <strong>' + escapeHtml(gpu.label || 'Telemetry unavailable') + '</strong></span>');
  } else if (gpu && !gpu.available) {
    parts.push('<span class="is-warning" title="' + escapeHtml(gpu.error || 'GPU telemetry unavailable.') + '">GPU telemetry unavailable</span>');
  }

  var ram = shellSystemStatusState.ram;
  if (ram && ram.available) {
    var ramUsed = formatShellDiskSpace(ram.used);
    var ramTotal = formatShellDiskSpace(ram.total);
    var ramFree = formatShellDiskSpace(ram.free);
    var ramUsedBytes = Number(ram.used);
    var ramTotalBytes = Number(ram.total);
    var ramPercent = isFinite(ramUsedBytes) && isFinite(ramTotalBytes) && ramTotalBytes > 0
      ? Math.round(ramUsedBytes / ramTotalBytes * 100)
      : null;
    var ramTitle = 'Physical RAM in use' + (ramFree ? ' · ' + ramFree + ' available' : '');
    parts.push('<span class="shell-system-ram" title="' + escapeHtml(ramTitle) + '"><span class="shell-system-label">RAM</span> ' +
      '<strong>' + escapeHtml(ramUsed || '—') + ' / ' + escapeHtml(ramTotal || '—') +
      (ramPercent === null ? '' : ' (' + ramPercent + '%)') + '</strong></span>');
  } else if (ram && !ram.available) {
    parts.push('<span class="is-warning" title="' + escapeHtml(ram.error || 'RAM status unavailable.') + '">RAM unavailable</span>');
  }

  var disk = shellSystemStatusState.disk;
  if (disk && disk.available) {
    var freeText = formatShellDiskSpace(disk.free);
    var totalText = formatShellDiskSpace(disk.total);
    var free = Number(disk.free);
    var total = Number(disk.total);
    var low = isFinite(free) && isFinite(total) && total > 0 && (free / total) < 0.10;
    var diskTitle = 'Free space on the volume containing ' + String(disk.path || 'WebCap filesystem') +
      (totalText ? ' · ' + totalText + ' total' : '');
    parts.push('<span class="shell-system-disk' + (low ? ' is-warning' : '') + '" title="' + escapeHtml(diskTitle) + '"><span class="shell-system-label">Disk</span> ' +
      '<strong class="shell-system-value">' + escapeHtml(freeText || '—') + ' free</strong></span>');
  } else if (disk && !disk.available) {
    parts.push('<span class="is-warning" title="' + escapeHtml(disk.error || 'Disk status unavailable.') + '">Disk unavailable</span>');
  }

  host.innerHTML = parts.join('<span class="shell-system-divider" aria-hidden="true">·</span>');
  host.classList.toggle('hidden', !parts.length);
}

function scheduleShellSystemStatusRefresh() {
  if (shellSystemStatusState.timer) clearTimeout(shellSystemStatusState.timer);
  shellSystemStatusState.timer = setTimeout(refreshShellSystemStatus, SHELL_SYSTEM_STATUS_INTERVAL_MS);
}

function refreshShellSystemStatus() {
  if (shellSystemStatusState.pending) return;
  shellSystemStatusState.pending = true;
  fetch('/fs/system_status')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || !payload.ok) {
          throw new Error((payload && payload.error) || 'System status unavailable.');
        }
        return payload;
      });
    })
    .then(function (payload) {
      shellSystemStatusState.gpu = payload.gpu || null;
      shellSystemStatusState.ram = payload.ram || null;
      shellSystemStatusState.disk = payload.disk || null;
      window.updateActivitySystemTelemetry(payload);
      shellSystemStatusState.error = '';
      renderShellSystemStatus();
    })
    .catch(function (err) {
      shellSystemStatusState.error = String(err && err.message ? err.message : err);
      if (!shellSystemStatusState.gpu && !shellSystemStatusState.ram && !shellSystemStatusState.disk) {
        renderShellSystemStatus();
        var host = document.getElementById('shell-gpu-status');
        if (host) {
          host.innerHTML += '<span class="shell-system-divider" aria-hidden="true">·</span>' +
            '<span class="is-warning" title="' + escapeHtml(shellSystemStatusState.error) + '">System status unavailable</span>';
        }
      }
    })
    .then(function () {
      shellSystemStatusState.pending = false;
      scheduleShellSystemStatusRefresh();
    });
}

function renderApplicationHeaderBreadcrumb(navigation) {
  var host = document.getElementById('app-header-breadcrumb');
  var separator = document.getElementById('app-header-context-separator');
  if (!host || !separator) return;

  var entries = state && Array.isArray(state.dirStack) ? state.dirStack : [];
  var showPath = navigation.contextKind === 'set' && entries.length > 0;
  host.innerHTML = '';
  host.classList.toggle('hidden', !showPath);
  separator.classList.toggle('hidden', !showPath);
  if (!showPath) return;

  entries.forEach(function (entry, index) {
    if (index > 0) {
      var divider = document.createElement('span');
      divider.className = 'app-header-breadcrumb-separator';
      divider.setAttribute('aria-hidden', 'true');
      divider.textContent = '›';
      host.appendChild(divider);
    }

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'app-header-breadcrumb-item';
    button.setAttribute('data-dir-index', String(index));
    var label = String(entry && entry.name || '').trim();
    if (!label && index === 0 && typeof ROOT_FOLDER_LABEL === 'string') label = ROOT_FOLDER_LABEL;
    if (!label) label = index === 0 ? 'root' : 'folder';
    button.textContent = label;
    button.title = index === entries.length - 1
      ? 'Open this set in Prep'
      : 'Open ' + label + ' in Prep';
    if (index === entries.length - 1) {
      button.classList.add('is-current');
      button.setAttribute('aria-current', 'location');
    }
    host.appendChild(button);
  });
}

function handleApplicationHeaderBreadcrumbClick(event) {
  var button = event && event.target ? event.target.closest('.app-header-breadcrumb-item') : null;
  if (!button) return;
  var index = Number(button.getAttribute('data-dir-index'));
  if (!isFinite(index) || !state || !Array.isArray(state.dirStack) || !state.dirStack.length) return;
  var lastIndex = state.dirStack.length - 1;

  if (index === lastIndex) {
    if (deriveShellNavigationState().activity !== 'prep') openPrepActivity();
    return;
  }

  if (deriveShellNavigationState().activity !== 'prep') openPrepActivity();
  navigateToDirStackIndex(index);
}

function shellSetLabel(folder) {
  var parts = String(folder || '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(folder || '');
}

function refreshApplicationDirectorModels() {
  var control = document.getElementById('app-header-director-control');
  var select = document.getElementById('app-header-director-model');
  if (!control || !select) return Promise.resolve();

  select.disabled = true;
  select.innerHTML = '<option value="">Loading models...</option>';

  return fetch('/fs/storyboard/director').then(function (response) {
    return response.json().then(function (payload) {
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(payload && payload.error ? payload.error : 'Could not load Director models.');
      }
      var models = Array.isArray(payload.models) ? payload.models : [];
      if (!payload.available || !models.length) {
        select.innerHTML = '<option value="">Director unavailable</option>';
        selectDirectorModelOption(select, getDirectorModelPreference());
        select.disabled = true;
        if (payload.error) window.reportConsoleError('Director', new Error(payload.error));
        return;
      }
      var preferred = getDirectorModelPreference();
      var selected = renderDirectorModelOptions(select, models, preferred, true);
      if (!preferred && selected) setDirectorModelPreference('webcap.director.model', selected);
      select.value = selected;
      select.disabled = false;
    });
  }).catch(function (err) {
    select.innerHTML = '<option value="">Director unavailable</option>';
    selectDirectorModelOption(select, getDirectorModelPreference());
    select.disabled = true;
    if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Director', err);
  });
}

function refreshApplicationHeaderModels() {
  var refresh = document.getElementById('app-header-models-refresh');
  if (!refresh) throw new Error('Shared model refresh button is missing.');
  refresh.disabled = true;
  return Promise.all([
    refreshApplicationDirectorModels(),
    refreshApplicationVisionModels(true)
  ]).then(function (results) {
    refresh.disabled = false;
    return results;
  }, function (err) {
    refresh.disabled = false;
    throw err;
  });
}

function refreshApplicationVisionModels(forceReload) {
  var control = document.getElementById('app-header-vision-control');
  var select = document.getElementById('app-header-vision-model');
  if (!control || !select) return Promise.resolve();

  select.disabled = true;
  select.innerHTML = '<option value="">Loading vision models...</option>';
  var url = '/caption/vision-capabilities' + (forceReload ? '?reload=1' : '');

  return fetch(url).then(function (response) {
    return response.json().then(function (payload) {
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(payload && payload.error ? payload.error : 'Could not load Vision models.');
      }
      var models = Array.isArray(payload.models) ? payload.models : [];
      if (!payload.available || !models.length) {
        control.classList.add('hidden');
        select.innerHTML = '<option value="">Vision unavailable</option>';
        select.disabled = true;
        window.dispatchEvent(new CustomEvent('webcap:vision-capabilities-refreshed', { detail: payload }));
        return;
      }

      var preferred = getVisionModelPreference();
      var selected = renderDirectorModelOptions(select, models, preferred || payload.defaultModel);
      select.value = selected;
      select.disabled = false;
      control.classList.remove('hidden');
      window.dispatchEvent(new CustomEvent('webcap:vision-capabilities-refreshed', { detail: payload }));
    });
  }).catch(function (err) {
    control.classList.add('hidden');
    select.innerHTML = '<option value="">Vision unavailable</option>';
    select.disabled = true;
    if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Vision', err);
  });
}


function renderApplicationSetSelector() {
  var control = document.getElementById('app-header-set-control');
  var select = document.getElementById('app-header-set-select');
  if (!control || !select) return;
  var currentFolder = String(state && state.folder || '');
  var history = Array.isArray(shellTrainingHistorySets) ? shellTrainingHistorySets.slice() : [];
  var historySeen = {};
  history.forEach(function (item) {
    if (item && item.folder) historySeen[item.folder] = true;
  });

  var recent = (Array.isArray(shellRecentSets) ? shellRecentSets : []).filter(function (item) {
    return item && item.folder && !historySeen[item.folder];
  });
  if (currentFolder && !historySeen[currentFolder] && !recent.some(function (item) { return item.folder === currentFolder; })) {
    recent.unshift({ folder: currentFolder, label: shellSetLabel(currentFolder) });
  }

  var html = '<option value="">Select set…</option>';
  if (recent.length) {
    html += '<optgroup label="Recent Sets">' + recent.map(function (item) {
      return '<option value="' + escapeHtml(item.folder) + '">' + escapeHtml(item.label || shellSetLabel(item.folder)) + '</option>';
    }).join('') + '</optgroup>';
  }
  if (history.length) {
    html += '<optgroup label="Training History">' + history.map(function (item) {
      return '<option value="' + escapeHtml(item.folder) + '">' + escapeHtml(item.label || shellSetLabel(item.folder)) + '</option>';
    }).join('') + '</optgroup>';
  }
  select.innerHTML = html;
  select.value = currentFolder;
  control.classList.toggle('hidden', !recent.length && !history.length && !currentFolder);
}

function syncApplicationRecentSetsFromJobs(jobs) {
  var seen = {};
  shellTrainingHistorySets = [];
  (Array.isArray(jobs) ? jobs : []).some(function (job) {
    var status = String(job && job.status || '');
    if (status !== 'completed' && status !== 'finished_early') return false;
    var folder = String(job && job.folder || '').replace(/^[/\\]+|[/\\]+$/g, '');
    if (!folder || seen[folder] || job.sourceAvailable === false) return false;
    seen[folder] = true;
    shellTrainingHistorySets.push({
      folder: folder,
      label: shellSetLabel(folder)
    });
    return shellTrainingHistorySets.length >= 12;
  });
  renderApplicationSetSelector();
  return shellTrainingHistorySets;
}

function refreshApplicationRecentSets(force) {
  if (!force && shellRecentSetsLoading) return shellRecentSetsLoading;
  shellRecentSetsLoading = fetch('/fs/training_history/all')
    .then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Could not load recent Sets.');
        }
        var jobs = payload.history && Array.isArray(payload.history.jobs) ? payload.history.jobs : [];
        return syncApplicationRecentSetsFromJobs(jobs);
      });
    })
    .catch(function (err) {
      console.error('[Workspace] Could not load recent Sets:', err);
      throw err;
    })
    .then(function (value) {
      shellRecentSetsLoading = null;
      return value;
    }, function (err) {
      shellRecentSetsLoading = null;
      throw err;
    });
  return shellRecentSetsLoading;
}

function setApplicationSetContext(folder) {
  var targetFolder = String(folder || '').replace(/^[/\\]+|[/\\]+$/g, '');
  if (!targetFolder) throw new Error('A Set folder is required.');
  if (!state.dirStack || !state.dirStack.length) throw new Error('A library root must be selected before switching Sets.');
  if (String(state.folder || '') === targetFolder) return;
  rememberShellRecentSet(targetFolder);
  if (deriveShellNavigationState().activity === 'test') {
    if (typeof window.prepareTestBenchSetSwitch !== 'function') throw new Error('Test Generations Set switching is unavailable.');
    window.prepareTestBenchSetSwitch(targetFolder);
  }
  if (typeof clearFocusSet === 'function' && state.focusSet && state.focusSet.keys && state.focusSet.keys.length) {
    clearFocusSet();
  }
  state.dirStack = [state.dirStack[0]].concat(targetFolder.split('/').filter(Boolean).map(function (name) {
    return { name: name };
  }));
  state.folder = targetFolder;
  state.currentItem = null;
  clearEditorAndPreview();
  clearCaptionFilterInputs();
  refreshCurrentDirectory();
}

function syncApplicationShellContext() {
  var navigation = deriveShellNavigationState();
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  var folder = String(state && state.folder || '');
  var workspaceTitle = document.getElementById('app-header-workspace-title');
  var workspaceContext = document.getElementById('app-header-workspace-context');
  var setControl = document.getElementById('app-header-set-control');
  var modelControl = document.getElementById('app-header-model-control');
  var generateModelControl = document.getElementById('app-header-generate-model-control');
  var modelSelect = document.getElementById('app-header-model-profile-select');
  renderApplicationSetSelector();
  var workingModelProfileId = getWorkingModelProfileId();
  if (modelSelect && workingModelProfileId && Array.prototype.some.call(modelSelect.options, function (option) {
    return String(option.value || '') === workingModelProfileId;
  })) {
    modelSelect.value = workingModelProfileId;
  }
  var previewHeader = document.getElementById('preview-header');
  var annotationActions = document.getElementById('workbench-annotation-actions');
  var sidebarToggle = document.getElementById('sidebar-collapse-toggle-btn');
  var generateOpen = navigation.activity === 'generate';
  var testOpen = navigation.activity === 'test';
  var storyboardOpen = navigation.activity === 'storyboard';
  // Closing Studio hides its Director workbench, never its persistent chat.
  if (!storyboardOpen && typeof window.closeStudioDirectorOnExit === 'function') {
    window.closeStudioDirectorOnExit();
  }
  var storageOpen = navigation.activity === 'storage';
  if (setControl) setControl.classList.toggle('hidden', generateOpen || storyboardOpen || navigation.activity === 'media');
  // Leaving Prep suspends its embedded read-only workspaces even when another activity owns the shell.
  if (navigation.activity !== 'prep' && surface === 'dashboard') window.closeSetDashboard({keepSurface: true});
  var dashboardBtn = document.getElementById('set-dashboard-header-btn');
  dashboardBtn.classList.toggle('hidden', navigation.activity !== 'prep' || !isSetFolderContext(folder, state.items));
  dashboardBtn.setAttribute('aria-pressed', surface === 'dashboard' ? 'true' : 'false');
  if (typeof window.syncInferenceQueueSurface === 'function') {
    window.syncInferenceQueueSurface(navigation.activity);
  }
  var contextText = '';

  if (generateOpen || storyboardOpen || storageOpen || navigation.activity === 'media') {
    contextText = '';
  } else if (testOpen) {
    contextText = folder ? '' : 'Select a set';
  } else if (surface === 'training') {
    contextText = getTrainingWorkspaceEntryKind() === 'global'
      ? 'Global'
      : (folder ? '' : 'Select a set');
  } else if (!folder && navigation.contextKind !== 'set') {
    contextText = typeof ROOT_FOLDER_LABEL === 'string' && ROOT_FOLDER_LABEL ? ROOT_FOLDER_LABEL : 'root';
  }

  if (workspaceTitle) {
    if (navigation.activity === 'media') workspaceTitle.textContent = 'Media Explorer';
    else if (storageOpen) workspaceTitle.textContent = 'Storage';
    else if (generateOpen) workspaceTitle.textContent = 'Generate';
    else if (storyboardOpen) workspaceTitle.textContent = 'Studio';
    else if (testOpen) workspaceTitle.textContent = 'Evaluation';
    else if (surface === 'training') workspaceTitle.textContent = 'Training';
    else if (surface === 'reviewOutput') workspaceTitle.textContent = 'Quality Assurance';
    else if (surface === 'grid') workspaceTitle.textContent = 'Grid';
    else if (surface === 'focus') workspaceTitle.textContent = 'Focus';
    else workspaceTitle.textContent = 'Prep';
  }

  renderApplicationHeaderBreadcrumb(navigation);

  if (workspaceContext) {
    workspaceContext.textContent = contextText;
  }

  var previewContextRelevant = navigation.activity !== 'media' && !generateOpen && !testOpen && !storyboardOpen && !storageOpen && (surface === 'default' || surface === 'focus');
  previewHeader.classList.toggle('shell-context-hidden', !previewContextRelevant);
  annotationActions.classList.toggle('shell-context-hidden', navigation.activity === 'media' || generateOpen || testOpen || storyboardOpen || storageOpen || surface !== 'default');

  var modelRelevant = navigation.activity === 'training' || navigation.activity === 'test';
  if (modelControl) modelControl.classList.toggle('hidden', !modelRelevant);
  if (generateModelControl) generateModelControl.classList.toggle('hidden', !generateOpen);
  if (modelSelect && !modelSelect.disabled) {
    modelSelect.title = navigation.activity === 'test'
      ? 'Select the Base Model for Evaluation. Active and queued tests keep their captured model.'
      : '';
  }

  if (sidebarToggle) {
    var sidebarToggleVisible = navigation.activity !== 'media' && !generateOpen && !testOpen && !storyboardOpen && !storageOpen && (surface === 'default' || surface === 'training');
    sidebarToggle.classList.toggle('hidden', !sidebarToggleVisible);
    if (typeof updateSidebarCollapseUi === 'function') {
      updateSidebarCollapseUi(ui && ui.appEl ? ui.appEl.classList.contains('left-rail-collapsed') : false);
    }
  }

  var prepBtn = document.getElementById('activity-prep-btn');
  var generateBtn = document.getElementById('activity-generate-btn');
  var trainingBtn = document.getElementById('activity-training-btn');
  var testBtn = document.getElementById('activity-test-btn');
  var storyboardBtn = document.getElementById('activity-storyboard-btn');
  var storageBtn = document.getElementById('activity-storage-btn');
  var mediaBtn = document.getElementById('activity-media-explorer-btn');

  if (prepBtn) {
    var prepActive = navigation.activity === 'prep';
    prepBtn.classList.toggle('active', prepActive);
    prepBtn.setAttribute('aria-pressed', prepActive ? 'true' : 'false');
    prepBtn.setAttribute('aria-current', prepActive ? 'page' : 'false');
  }
  if (generateBtn) {
    var generateActive = navigation.activity === 'generate';
    generateBtn.classList.toggle('active', generateActive);
    generateBtn.setAttribute('aria-pressed', generateActive ? 'true' : 'false');
    generateBtn.setAttribute('aria-current', generateActive ? 'page' : 'false');
  }
  if (trainingBtn) {
    var trainingActive = navigation.activity === 'training';
    trainingBtn.classList.toggle('active', trainingActive);
    trainingBtn.setAttribute('aria-pressed', trainingActive ? 'true' : 'false');
    trainingBtn.setAttribute('aria-current', trainingActive ? 'page' : 'false');
  }
  if (testBtn) {
    var testActive = navigation.activity === 'test';
    testBtn.classList.toggle('active', testActive);
    testBtn.setAttribute('aria-pressed', testActive ? 'true' : 'false');
    testBtn.setAttribute('aria-current', testActive ? 'page' : 'false');
  }
  if (storyboardBtn) {
    var storyboardActive = navigation.activity === 'storyboard';
    storyboardBtn.classList.toggle('active', storyboardActive);
    storyboardBtn.setAttribute('aria-pressed', storyboardActive ? 'true' : 'false');
    storyboardBtn.setAttribute('aria-current', storyboardActive ? 'page' : 'false');
  }
  if (mediaBtn) {
    var mediaActive = navigation.activity === 'media';
    mediaBtn.classList.toggle('active', mediaActive);
    mediaBtn.setAttribute('aria-pressed', mediaActive ? 'true' : 'false');
    mediaBtn.setAttribute('aria-current', mediaActive ? 'page' : 'false');
  }
  if (storageBtn) {
    var storageActive = navigation.activity === 'storage';
    storageBtn.classList.toggle('active', storageActive);
    storageBtn.setAttribute('aria-pressed', storageActive ? 'true' : 'false');
    storageBtn.setAttribute('aria-current', storageActive ? 'page' : 'false');
  }
}


var testGenerationsSetGuide = null;

function closeTestGenerationsSetGuide() {
  var guide = testGenerationsSetGuide;
  if (!guide) return;
  testGenerationsSetGuide = null;
  document.removeEventListener('keydown', guide.onKeyDown, true);
  window.removeEventListener('resize', guide.position);
  window.removeEventListener('scroll', guide.position, true);
  guide.root.remove();
}

function showTestGenerationsSetGuide() {
  if (testGenerationsSetGuide) return;
  var target = document.getElementById('media-list-wrapper');
  if (!target) throw new Error('Prep media list is unavailable for Evaluation Set selection.');
  var root = document.createElement('div');
  root.id = 'test-generations-set-guide';
  root.className = 'test-generations-set-guide';
  root.innerHTML =
    '<div class="test-generations-set-guide-shade"></div>'.repeat(4) +
    '<div class="test-generations-set-guide-highlight" aria-hidden="true"></div>' +
    '<section class="test-generations-set-guide-note" role="status" aria-live="polite">' +
      '<strong>Please select a Set</strong>' +
      '<p>Open a folder containing media to continue to Evaluation.</p>' +
      '<button type="button" class="review-captions-btn">Cancel</button>' +
    '</section>';
  document.body.appendChild(root);
  var shades = Array.from(root.querySelectorAll('.test-generations-set-guide-shade'));
  var highlight = root.querySelector('.test-generations-set-guide-highlight');
  var note = root.querySelector('.test-generations-set-guide-note');

  function setBounds(element, x, y, width, height) {
    element.style.left = x + 'px';
    element.style.top = y + 'px';
    element.style.width = Math.max(0, width) + 'px';
    element.style.height = Math.max(0, height) + 'px';
  }

  function position() {
    var rect = target.getBoundingClientRect();
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var left = Math.max(0, Math.min(vw, rect.left - 5));
    var right = Math.max(left, Math.min(vw, rect.right + 5));
    var top = Math.max(0, Math.min(vh, rect.top - 5));
    var bottom = Math.max(top, Math.min(vh, rect.bottom + 5));
    setBounds(shades[0], 0, 0, vw, top);
    setBounds(shades[1], 0, bottom, vw, vh - bottom);
    setBounds(shades[2], 0, top, left, bottom - top);
    setBounds(shades[3], right, top, vw - right, bottom - top);
    setBounds(highlight, left, top, right - left, bottom - top);

    var noteWidth = Math.min(290, vw - 24);
    var placement = 'right';
    var x = right + 20;
    if (x + noteWidth > vw - 12) {
      placement = 'left';
      x = left - noteWidth - 20;
    }
    if (x < 12) {
      placement = 'above';
      x = Math.max(12, (vw - noteWidth) / 2);
    }
    var y = placement === 'above'
      ? (top > 145 ? top - 132 : Math.max(12, vh - 142))
      : Math.max(12, Math.min(top + 24, vh - 142));
    note.dataset.placement = placement;
    note.style.width = noteWidth + 'px';
    note.style.left = x + 'px';
    note.style.top = y + 'px';
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeTestGenerationsSetGuide();
  }

  testGenerationsSetGuide = { root: root, position: position, onKeyDown: onKeyDown };
  shades.forEach(function (shade) {
    shade.onclick = closeTestGenerationsSetGuide;
  });
  note.querySelector('button').onclick = closeTestGenerationsSetGuide;
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', position);
  window.addEventListener('scroll', position, true);
  position();
}

function openTestGenerationsFromShell() {
  if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return;
  if (!state.folderStateWritable || !isSetFolderContext(state.folder, state.items)) {
    openPrepActivity();
    showTestGenerationsSetGuide();
    return;
  }
  closeTestGenerationsSetGuide();
  if (typeof window.closeMediaExplorerActivity === 'function') window.closeMediaExplorerActivity();
  if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') stopFocusedAnnotation();
  if (typeof window.closeGenerateActivity === 'function') window.closeGenerateActivity();
  if (typeof window.closeStoryboardActivity === 'function') window.closeStoryboardActivity();
  if (typeof window.closeStorageActivity === 'function') window.closeStorageActivity();
  if (typeof window.openTestBenchActivity !== 'function') throw new Error('Test Bench activity is not available.');
  window.openTestBenchActivity();
}

function completePendingTestGenerationsSetGuide() {
  if (!testGenerationsSetGuide) return;
  if (!state.folderStateWritable || !isSetFolderContext(state.folder, state.items)) return;
  openTestGenerationsFromShell();
}

function openPrepActivity() {
  closeTestGenerationsSetGuide();
  if (typeof window.closeMediaExplorerActivity === 'function') window.closeMediaExplorerActivity();
  if (typeof window !== 'undefined' && typeof window.closeGenerateActivity === 'function') window.closeGenerateActivity();
  if (typeof window !== 'undefined' && typeof window.closeTestBenchActivity === 'function') window.closeTestBenchActivity();
  if (typeof window !== 'undefined' && typeof window.closeStoryboardActivity === 'function') window.closeStoryboardActivity();
  if (typeof window !== 'undefined' && typeof window.closeStorageActivity === 'function') window.closeStorageActivity();
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  if (surface === 'grid') {
    closeMediaGridSurface();
  } else if (surface === 'focus') {
    stopFocusedAnnotation();
  }
  if ((surface === 'dashboard' || !state.currentItem) && isSetFolderContext(state.folder, state.items)) window.openSetDashboard();
  else setWorkspaceSurface('default');
}

function syncWorkspaceConfigEditorUi() {
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  if (surface === 'training') {
    if (typeof syncTrainingWorkspaceDetailUi === 'function') syncTrainingWorkspaceDetailUi();
    return;
  }

  var toolbar = document.getElementById('config-editor-toolbar');
  var backBtn = document.getElementById('config-editor-back-btn');
  var fileLabel = document.getElementById('config-editor-current-file');
  var saveBtn = document.getElementById('config-editor-save-btn');
  var editorWrapper = ui && ui.appEl ? ui.appEl.querySelector('.editor-wrapper') : null;
  var isConfigEditor = surface === 'configEditor';
  var hasConfigFile = !!(state && state.currentConfigFile && state.currentConfigFile.file);

  if (ui && ui.appEl) ui.appEl.classList.remove('training-config-selected');
  if (editorWrapper) editorWrapper.classList.remove('hidden');
  if (toolbar) toolbar.classList.toggle('hidden', !isConfigEditor || !hasConfigFile);
  if (backBtn) {
    backBtn.textContent = 'Back';
    backBtn.title = 'Return to the previous workspace.';
  }
  if (fileLabel) fileLabel.textContent = hasConfigFile ? state.currentConfigFile.file : 'No config selected.';
  if (saveBtn) saveBtn.disabled = !isConfigEditor || !hasConfigFile;
}

function syncWorkspaceSurfaceUi() {
  if (!ui || !ui.appEl) return;
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  var reviewOutputSurface = document.getElementById('review-output-surface');
  var reviewDetailSurface = document.getElementById('review-detail-surface');
  var reviewOutputBtn = document.getElementById('sidebar-open-review-output-btn');
  var qaFocusBtn = document.getElementById('qa-focus-review-btn');
  var trainingNavigator = document.getElementById('training-navigator');
  var reviewOutputBackBtn = document.getElementById('review-output-back-btn');
  var workbenchTop = ui.appEl.querySelector('.workbench-top');
  var workbenchBottom = ui.appEl.querySelector('.workbench-bottom');

  ui.appEl.classList.remove(
    'workspace-surface-default',
    'workspace-surface-grid',
    'workspace-surface-focus',
    'workspace-surface-review-output',
    'workspace-surface-training',
    'workspace-surface-config-editor',
    'workspace-surface-dashboard'
  );
  ui.appEl.classList.add('workspace-surface-' + surface.replace(/[A-Z]/g, function (m) { return '-' + m.toLowerCase(); }));
  ui.appEl.classList.toggle('sidebar-hidden', !!workspaceState.sidebarHidden);

  if (reviewOutputSurface) {
    reviewOutputSurface.classList.toggle('hidden', surface !== 'reviewOutput');
  }
  if (reviewDetailSurface) {
    reviewDetailSurface.classList.toggle('hidden', surface !== 'reviewOutput');
  }
  if (trainingNavigator) {
    trainingNavigator.classList.toggle('hidden', surface !== 'training');
  }
  if (workbenchTop) {
    workbenchTop.classList.toggle('hidden', surface === 'reviewOutput');
  }
  if (workbenchBottom) {
    workbenchBottom.classList.toggle('workspace-bottom-config-editor', surface === 'configEditor' || surface === 'training');
  }
  if (reviewOutputBtn) {
    var reviewOutputActive = surface === 'reviewOutput';
    reviewOutputBtn.classList.toggle('active', reviewOutputActive);
    reviewOutputBtn.setAttribute('aria-pressed', reviewOutputActive ? 'true' : 'false');
  }
  var hasReviewContext = isSetFolderContext(state.folder, state.items);
  if (reviewOutputBtn) reviewOutputBtn.classList.toggle('hidden', !hasReviewContext);
  if (!qaFocusBtn) throw new Error('QA Focus Review Set Tools button is missing.');
  // The single Quality Assurance entry owns scan-to-review handoff.
  // Retain the legacy button and its handler for existing callers, but do not
  // present a competing Set Tools entry point.
  qaFocusBtn.classList.add('hidden');
  syncTrainingEntryChrome();
  if (reviewOutputBackBtn) {
    reviewOutputBackBtn.classList.toggle('hidden', surface !== 'reviewOutput');
  }
  if (surface === 'reviewOutput' && typeof refreshReviewWorkspaceBaseline === 'function') {
    refreshReviewWorkspaceBaseline();
  }
  if (typeof updateSidebarCollapseUi === 'function') {
    updateSidebarCollapseUi(ui.appEl.classList.contains('left-rail-collapsed'));
  }
  renderFileList();
  syncWorkbenchRailUi();
  syncWorkspaceConfigEditorUi();
  syncTrainingWorkspaceUi();
  syncApplicationShellContext();
}

function refreshWorkspaceWorkbenchSurface() {
  var surface = normalizeWorkspaceSurface(workspaceState.surface);
  if (surface === 'grid'
      && typeof isMediaGridSurfaceOpen === 'function'
      && isMediaGridSurfaceOpen()
      && typeof mediaGridRenderSharedWorkbench === 'function') {
    mediaGridRenderSharedWorkbench();
    return;
  }
  if ((surface === 'default' || surface === 'focus' || surface === 'grid')
      && typeof renderChecklistPanel === 'function') {
    renderChecklistPanel();
  }
}

function setWorkspaceSurface(surface, options) {
  var nextSurface = normalizeWorkspaceSurface(surface);
  var currentSurface = normalizeWorkspaceSurface(workspaceState.surface);
  var opts = options || {};
  if (nextSurface !== 'default' && isFocusedCaptionOpen()) {
    if (!stopFocusedCaption('Focus Caption ended.')) return false;
  }
  if (nextSurface !== 'grid' && mediaGridIsOpen()) {
    mediaGridCloseActivePresentation();
  }
  if (!opts.skipRemember && nextSurface !== currentSurface && nextSurface !== 'default') {
    workspaceState.previousSurface = currentSurface;
  }
  if (currentSurface === 'dashboard' && nextSurface !== 'dashboard') window.closeSetDashboard({keepSurface: true});
  workspaceState.surface = nextSurface;
  workspaceState.sidebarHidden = !!opts.sidebarHidden || nextSurface === 'focus' || nextSurface === 'grid';
  if (nextSurface === 'reviewOutput' && currentSurface !== 'reviewOutput' && typeof setReviewDetailTab === 'function') {
    setReviewDetailTab('qa');
  }
  if (nextSurface === 'training' && currentSurface !== 'training' && typeof setTrainingDetailTab === 'function') {
    setTrainingDetailTab(trainingWorkspaceState.entryMode === 'global' ? 'run-log' : 'items');
  }
  syncWorkspaceSurfaceUi();
  refreshWorkspaceWorkbenchSurface();
  syncShellLocationRoute();
}

function exitWorkspaceSurface(surfaceOverride) {
  var targetSurface = surfaceOverride ? normalizeWorkspaceSurface(surfaceOverride) : normalizeWorkspaceSurface(workspaceState.previousSurface);
  if (targetSurface === 'grid' || targetSurface === 'focus') {
    targetSurface = 'default';
  }
  if (targetSurface === 'dashboard' && isSetFolderContext(state.folder, state.items)) {
    return window.openSetDashboard();
  }
  setWorkspaceSurface(targetSurface === 'dashboard' ? 'default' : (targetSurface || 'default'), { skipRemember: true });
}

function openTrainingSurface(mode, target) {
  if (typeof window.closeMediaExplorerActivity === 'function') window.closeMediaExplorerActivity();
  target = target && typeof target === 'object' ? target : {};
  if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return false;
  if (typeof window !== 'undefined' && typeof window.closeGenerateActivity === 'function') window.closeGenerateActivity();
  if (typeof window !== 'undefined' && typeof window.closeTestBenchActivity === 'function') window.closeTestBenchActivity();
  if (typeof window !== 'undefined' && typeof window.closeStoryboardActivity === 'function') window.closeStoryboardActivity();
  if (typeof window !== 'undefined' && typeof window.closeStorageActivity === 'function') window.closeStorageActivity();
  if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') {
    stopFocusedAnnotation();
  }
  var entryMode = mode === 'set' ? 'set' : 'global';
  var configFile = state.currentConfigFile;
  var shouldSaveConfig = isTrainingWorkspaceActive()
    && trainingWorkspaceState.entryMode === 'set'
    && getTrainingDetailTab() === 'config'
    && configFile
    && configFile.folder === state.folder
    && configFile.file;

  function enterTrainingSurface() {
    setTrainingWorkspaceEntryMode(entryMode, { resetDefaults: true });
    setWorkspaceSurface('training', { sidebarHidden: entryMode === 'global' });
    setTrainingDetailTab(entryMode === 'global' ? 'run-log' : 'items');
    syncTrainingEntryChrome();
    if (target.folder) openTrainingWorkspaceFolder(String(target.folder || ''));
  }

  if (!shouldSaveConfig) {
    enterTrainingSurface();
    return;
  }

  cancelEditorAutosaveForConfig(configFile.folder, configFile.file);
  Promise.resolve(saveCurrentEditorContent())
    .then(function () {
      enterTrainingSurface();
    })
    .catch(function (err) {
      setStatus('Could not save config: ' + String(err && err.message ? err.message : err));
    });
}

function closeTrainingWorkspaceConfigEditor() {
  var configFile = state && state.currentConfigFile;
  var isTrainingConfig = isTrainingWorkspaceActive() && configFile && configFile.folder === state.folder && configFile.file;
  if (!isTrainingConfig) {
    exitWorkspaceSurface();
    return;
  }
  cancelEditorAutosaveForConfig(configFile.folder, configFile.file);
  Promise.resolve(saveCurrentEditorContent())
    .then(function () {
      if (!state.currentConfigFile || state.currentConfigFile.folder !== configFile.folder || state.currentConfigFile.file !== configFile.file) return;
      state.currentConfigFile = null;
      clearEditorAndPreview();
      syncWorkspaceConfigEditorUi();
      syncTrainingWorkspaceConfigSelection();
      setStatus('Config saved. Back to Training Items.');
    })
    .catch(function (err) {
      setStatus('Could not save config: ' + String(err && err.message ? err.message : err));
    });
}

function initializeWorkspaceShell() {
  if (!ui || !ui.appEl || ui.appEl.__workspaceShellInitialized) return;
  var appEl = ui.appEl;
  appEl.__workspaceShellInitialized = true;
  appEl.classList.add('shell-revamp');
  syncWorkspaceSurfaceUi();
  renderShellSystemStatus();
  refreshShellSystemStatus();
  refreshApplicationRecentSets(false).catch(function () {});
}

function isApplicationOverlayOpen() {
  var root = document.getElementById('app-overlay-root');
  if (!root) return false;
  for (var i = 0; i < root.children.length; i += 1) {
    var child = root.children[i];
    if (child && !child.classList.contains('hidden')) return true;
  }
  return false;
}

function setShellMoreMenuOpen(open) {
  var button = document.getElementById('shell-more-btn');
  var menu = document.getElementById('shell-more-menu');
  if (!button || !menu) throw new Error('Shell More menu markup is incomplete.');
  var nextOpen = !!open;
  button.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  menu.classList.toggle('hidden', !nextOpen);
}

function wireShellMoreMenuUi() {
  var button = document.getElementById('shell-more-btn');
  var menu = document.getElementById('shell-more-menu');
  var wrap = document.getElementById('shell-more-wrap');
  if (!button || !menu || !wrap) throw new Error('Shell More menu markup is incomplete.');
  if (button.__workspaceWired) return;

  button.__workspaceWired = true;
  button.onclick = function (event) {
    event.stopPropagation();
    setShellMoreMenuOpen(button.getAttribute('aria-expanded') !== 'true');
  };

  menu.addEventListener('click', function (event) {
    if (event.target.closest('button')) setShellMoreMenuOpen(false);
  });

  document.addEventListener('click', function (event) {
    if (button.getAttribute('aria-expanded') !== 'true') return;
    if (wrap.contains(event.target)) return;
    setShellMoreMenuOpen(false);
  });

  document.addEventListener('keydown', function (event) {
    if (!event || event.key !== 'Escape' || event.defaultPrevented) return;
    if (button.getAttribute('aria-expanded') !== 'true') return;
    event.preventDefault();
    setShellMoreMenuOpen(false);
    button.focus();
  });
}

function wireWorkspaceHeaderUi() {
  wireShellMoreMenuUi();
  var directorSelect = document.getElementById('app-header-director-model');
  var modelsRefresh = document.getElementById('app-header-models-refresh');
  var visionSelect = document.getElementById('app-header-vision-model');
  if (directorSelect && !directorSelect.__directorWired) {
    directorSelect.__directorWired = true;
    directorSelect.onchange = function () {
      setDirectorModelPreference('webcap.director.model', String(this.value || ''));
    };
    window.addEventListener('webcap:director-model-changed', function (event) {
      var selected = String(event && event.detail && event.detail.modelId || '');
      if (!selected || selected === String(directorSelect.value || '')) return;
      selectDirectorModelOption(directorSelect, selected);
    });
    refreshApplicationDirectorModels();
  }
  if (modelsRefresh && !modelsRefresh.__modelsWired) {
    modelsRefresh.__modelsWired = true;
    modelsRefresh.onclick = function () {
      refreshApplicationHeaderModels().catch(function (err) {
        if (typeof window.reportConsoleError === 'function') window.reportConsoleError('Models', err);
      });
    };
  }
  if (visionSelect && !visionSelect.__visionWired) {
    visionSelect.__visionWired = true;
    visionSelect.onchange = function () {
      setVisionModelPreference(String(this.value || ''));
    };
    window.addEventListener('webcap:vision-model-changed', function (event) {
      var selected = String(event && event.detail && event.detail.modelId || '');
      if (!selected || selected === String(visionSelect.value || '')) return;
      if (Array.prototype.some.call(visionSelect.options, function (option) { return option.value === selected; })) {
        visionSelect.value = selected;
      }
    });
    refreshApplicationVisionModels(false);
  }

  var setSelect = document.getElementById('app-header-set-select');
  if (setSelect && !setSelect.__workspaceWired) {
    setSelect.__workspaceWired = true;
    setSelect.onchange = function () {
      var folder = String(this.value || '');
      if (!folder || folder === String(state && state.folder || '')) return;
      if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) {
        this.value = String(state && state.folder || '');
        return;
      }
      setApplicationSetContext(folder);
    };
  }
  var breadcrumb = document.getElementById('app-header-breadcrumb');
  if (breadcrumb && !breadcrumb.__workspaceWired) {
    breadcrumb.__workspaceWired = true;
    breadcrumb.onclick = handleApplicationHeaderBreadcrumbClick;
  }
  var qaFocusBtn = document.getElementById('qa-focus-review-btn');
  if (!qaFocusBtn) throw new Error('QA Focus Review Set Tools button is missing.');
  if (!qaFocusBtn.__workspaceWired) {
    qaFocusBtn.__workspaceWired = true;
    qaFocusBtn.onclick = qaStartFocusReview;
  }
  var reviewOutputBtn = document.getElementById('sidebar-open-review-output-btn');
  if (reviewOutputBtn && !reviewOutputBtn.__workspaceWired) {
    reviewOutputBtn.__workspaceWired = true;
    reviewOutputBtn.onclick = function () {
      setWorkspaceSurface('reviewOutput');
    };
  }
  var reviewOutputBackBtn = document.getElementById('review-output-back-btn');
  if (reviewOutputBackBtn && !reviewOutputBackBtn.__workspaceWired) {
    reviewOutputBackBtn.__workspaceWired = true;
    reviewOutputBackBtn.onclick = function () {
      exitWorkspaceSurface();
    };
  }
  var workbenchRailToggleBtn = document.getElementById('workbench-rail-toggle-btn');
  if (workbenchRailToggleBtn && !workbenchRailToggleBtn.__workspaceWired) {
    workbenchRailToggleBtn.__workspaceWired = true;
    workbenchRailToggleBtn.onclick = function () {
      setWorkbenchRailCollapsed(!isWorkbenchRailCollapsed());
    };
  }
  var trainingBtn = document.getElementById('sidebar-open-training-btn');
  if (trainingBtn && !trainingBtn.__workspaceWired) {
    trainingBtn.__workspaceWired = true;
    trainingBtn.onclick = function () {
      openTrainingSurface('set');
    };
  }
  var prepActivityBtn = document.getElementById('activity-prep-btn');
  if (prepActivityBtn && !prepActivityBtn.__workspaceWired) {
    prepActivityBtn.__workspaceWired = true;
    prepActivityBtn.onclick = openPrepActivity;
  }
  var generateActivityBtn = document.getElementById('activity-generate-btn');
  if (generateActivityBtn && !generateActivityBtn.__workspaceWired) {
    generateActivityBtn.__workspaceWired = true;
    generateActivityBtn.onclick = function () {
      if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return;
      if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') stopFocusedAnnotation();
      if (typeof window.closeStorageActivity === 'function') window.closeStorageActivity();
      if (typeof window.openGenerateActivity !== 'function') throw new Error('Generate activity is not available.');
      window.openGenerateActivity();
    };
  }
  var trainingActivityBtn = document.getElementById('activity-training-btn');
  if (trainingActivityBtn && !trainingActivityBtn.__workspaceWired) {
    trainingActivityBtn.__workspaceWired = true;
    trainingActivityBtn.onclick = function () {
      openTrainingSurface('global');
    };
  }
  var testActivityBtn = document.getElementById('activity-test-btn');
  if (testActivityBtn && !testActivityBtn.__workspaceWired) {
    testActivityBtn.__workspaceWired = true;
    testActivityBtn.onclick = function () {
      // Explicit navigation supersedes an unfinished bookmarked workspace restore.
      initialShellLocationRestored = true;
      initialShellLocationRoute = null;
      openTestGenerationsFromShell();
    };
  }
  var storyboardActivityBtn = document.getElementById('activity-storyboard-btn');
  if (storyboardActivityBtn && !storyboardActivityBtn.__workspaceWired) {
    storyboardActivityBtn.__workspaceWired = true;
    storyboardActivityBtn.onclick = function () {
      if (typeof window.closeMediaExplorerActivity === 'function') window.closeMediaExplorerActivity();
      if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return;
      if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') {
        stopFocusedAnnotation();
      }
      if (typeof window.closeGenerateActivity === 'function') window.closeGenerateActivity();
      if (typeof window.closeStorageActivity === 'function') window.closeStorageActivity();
      if (typeof window.openStoryboardActivity !== 'function') throw new Error('Storyboard activity is not available.');
      window.openStoryboardActivity();
    };
  }
  var mediaActivityBtn = document.getElementById('activity-media-explorer-btn');
  if (mediaActivityBtn && !mediaActivityBtn.__workspaceWired) {
    mediaActivityBtn.__workspaceWired = true;
    mediaActivityBtn.onclick = function () {
      if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return;
      if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') stopFocusedAnnotation();
      // Explicit navigation takes precedence over an unfinished startup restore.
      initialShellLocationRestored = true;
      initialShellLocationRoute = null;
      window.openMediaExplorerActivity();
    };
  }
  var storageActivityBtn = document.getElementById('activity-storage-btn');
  if (storageActivityBtn && !storageActivityBtn.__workspaceWired) {
    storageActivityBtn.__workspaceWired = true;
    storageActivityBtn.onclick = function () {
      if (typeof window.closeMediaExplorerActivity === 'function') window.closeMediaExplorerActivity();
      if (isFocusedCaptionOpen() && !stopFocusedCaption('Focus Caption ended.')) return;
      if (normalizeWorkspaceSurface(workspaceState.surface) === 'focus') stopFocusedAnnotation();
      if (typeof window.openStorageActivity !== 'function') throw new Error('Storage activity is not available.');
      window.openStorageActivity();
    };
  }
  var configEditorBackBtn = document.getElementById('config-editor-back-btn');
  if (configEditorBackBtn && !configEditorBackBtn.__workspaceWired) {
    configEditorBackBtn.__workspaceWired = true;
    configEditorBackBtn.onclick = function () {
      closeTrainingWorkspaceConfigEditor();
    };
  }
  if (!window.__webcapShellF11Bound) {
    window.__webcapShellF11Bound = true;
    document.addEventListener('keydown', function (event) {
      if (!event || event.key !== 'F11' || event.defaultPrevented || event.repeat) return;
      toggleShellImmersive();
    });
  }
  if (!window.__webcapEvaluationHistoryBound) {
    window.__webcapEvaluationHistoryBound = true;
    window.addEventListener('popstate', function () {
      var route = parseShellLocationRoute();
      // Method history is handled inside Evaluation; unrelated shell routes retain their existing behavior.
      if (!route || route.workspace !== 'test' || currentShellRouteWorkspace() !== 'test') return;
      window.epochFinderShowMode(route.evaluationMethod);
    });
  }
  if (!window.__webcapWorkingModelShellBound) {
    window.__webcapWorkingModelShellBound = true;
    window.addEventListener('webcap:working-model-changed', syncApplicationShellContext);
  }
  if (!window.__webcapShellEscapeBound) {
    window.__webcapShellEscapeBound = true;
    document.addEventListener('keydown', function (event) {
      if (!event || event.key !== 'Escape' || event.defaultPrevented) return;
      var openOverlay = document.querySelector('#app-overlay-root > :not(.hidden)[data-escape-close-id]');
      if (openOverlay) {
        var closeId = openOverlay.getAttribute('data-escape-close-id');
        var closeBtn = closeId ? document.getElementById(closeId) : null;
        if (closeBtn) {
          event.preventDefault();
          closeBtn.click();
          return;
        }
      }
      var genericModal = document.querySelector('#app-overlay-root > .modal:not(.hidden)');
      if (genericModal && genericModal.id) {
        var genericClose = genericModal.querySelector('[data-close-modal="' + genericModal.id + '"]');
        if (genericClose) {
          event.preventDefault();
          genericClose.click();
          return;
        }
      }
      if (typeof isFocusedAnnotationOpen === 'function' && isFocusedAnnotationOpen()) return;
    });
  }

  var configEditorSaveBtn = document.getElementById('config-editor-save-btn');
  if (configEditorSaveBtn && !configEditorSaveBtn.__workspaceWired) {
    configEditorSaveBtn.__workspaceWired = true;
    configEditorSaveBtn.onclick = function () {
      saveCurrentEditorContent();
    };
  }
  syncWorkspaceHeaderUi();
  syncWorkspaceSurfaceUi();
}

window.completePendingTestGenerationsSetGuide = completePendingTestGenerationsSetGuide;
window.getWorkspaceViewMode = getWorkspaceViewMode;
window.setWorkspaceSurface = setWorkspaceSurface;
window.exitWorkspaceSurface = exitWorkspaceSurface;
window.syncWorkspaceConfigEditorUi = syncWorkspaceConfigEditorUi;
window.syncApplicationShellContext = syncApplicationShellContext;
window.setApplicationSetContext = setApplicationSetContext;
window.rememberApplicationSetContext = rememberShellRecentSet;
window.refreshApplicationRecentSets = refreshApplicationRecentSets;
window.syncApplicationRecentSetsFromJobs = syncApplicationRecentSetsFromJobs;
window.deriveShellNavigationState = deriveShellNavigationState;
window.isApplicationOverlayOpen = isApplicationOverlayOpen;
window.setShellImmersive = setShellImmersive;
window.toggleShellImmersive = toggleShellImmersive;
window.parseShellLocationRoute = parseShellLocationRoute;
window.syncShellLocationRoute = syncShellLocationRoute;
window.applyInitialShellLocationRoute = applyInitialShellLocationRoute;
window.restoreInitialShellLocationRoute = restoreInitialShellLocationRoute;

function getThemedPreviewPlaceholderHtml(message) {
  var theme = typeof getCurrentAppTheme === 'function' ? getCurrentAppTheme() : 'light';
  var isDark = String(theme || '').toLowerCase() === 'dark';
  var bodyBg = isDark ? '#0f172a' : '#ffffff';
  var bodyColor = isDark ? '#cbd5e1' : '#666666';
  return '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
    '<style>html,body{margin:0;height:100%;}body{display:flex;align-items:center;justify-content:center;font-family:system-ui;padding:1rem;background:' + bodyBg + ';color:' + bodyColor + ';transition:background 120ms ease,color 120ms ease;}</style>' +
    '</head><body><div id="preview-empty-message">' + String(message || 'No media to preview.') + '</div><script>(function(){function applyTheme(){try{var theme=(document.documentElement&&document.documentElement.getAttribute("data-theme"))||(window.parent&&window.parent.document&&window.parent.document.documentElement&&window.parent.document.documentElement.getAttribute("data-theme"))||"light";theme=String(theme).toLowerCase()==="dark"?"dark":"light";var dark=theme==="dark";document.documentElement.setAttribute("data-theme",theme);document.documentElement.style.colorScheme=theme;document.body.style.background=dark?"#0f172a":"#ffffff";document.body.style.color=dark?"#cbd5e1":"#666666";}catch(_err){}}applyTheme();try{var parentRoot=window.parent&&window.parent.document&&window.parent.document.documentElement;if(parentRoot&&window.MutationObserver){new MutationObserver(applyTheme).observe(parentRoot,{attributes:true,attributeFilter:["data-theme"]});}}catch(_err){};})();</script></body></html>';
}

// Hide checklist panel and clear current media selection
function clearEditorAndPreview() {
  if (ui && ui.editorEl) {
    ui.editorEl.value = '';
  }
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = '';
  }
  if (ui && ui.previewEl) {
    var doc = ui.previewEl.contentDocument || ui.previewEl.contentdocument;
    if (doc) {
      doc.open();
      doc.write(getThemedPreviewPlaceholderHtml('No media to preview.'));
      doc.close();
    }
  }
  if (typeof setChecklistPanelVisible === 'function') {
    setChecklistPanelVisible(false);
  }
  state.currentItem = null;
  state.currentConfigFile = null;
  state.configLoadToken = Number(state.configLoadToken || 0) + 1;
  if (typeof syncVisionImageCaptionSelection === 'function') {
    syncVisionImageCaptionSelection('');
  }
  if (typeof updatePrimerCaptionResetUi === 'function') {
    updatePrimerCaptionResetUi();
  }
  renderItemTagsPanel();
  renderItemMetadataPanel();
  updatePreviewActionControls();
  if (typeof updateSidebarSurfaceTools === 'function') {
    updateSidebarSurfaceTools();
  }
  updateBalanceDistributionWheel();
}


window.setShellTrainingActive = setShellTrainingActive;
window.setShellTestingActive = setShellTestingActive;
window.setShellGeneratingActive = setShellGeneratingActive;
window.setShellInferenceActive = setShellInferenceActive;
window.setShellDirectorActive = setShellDirectorActive;
window.setShellManagedActivity = setShellManagedActivity;
