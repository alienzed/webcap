function activateFocusSet(fileNames, source, reportType) {
  var seen = {};
  var keys = [];
  var names = (fileNames || []).map(function (name) { return String(name || ''); }).filter(Boolean);
  reportType = String(reportType || '');
  names.forEach(function (fileName) {
    for (var i = 0; i < state.items.length; i += 1) {
      var item = state.items[i];
      if (item.fileName !== fileName) {
        continue;
      }
      if (!seen[item.fileName]) {
        keys.push(item.fileName);
        seen[item.fileName] = true;
      }
    }
  });

  if (!keys.length) {
    clearFocusSet();
    return;
  }

  state.focusSet = {
    keys: keys,
    source: String(source || ''),
    reportType: reportType
  };
  updateFocusSetUi();
  renderFileList(ui.filterEl.value);
  pruneCandidatesScopeChanged();
  duplicateCandidatesScopeChanged();
}

function getFocusSetReportLabel(reportType) {
  if (reportType === 'dashboardDistribution') return 'Distribution & Balance';
  if (reportType === 'qa') return window.qaFocusReturnLabel();
  if (reportType === 'review') return 'Review Set';
  if (reportType === 'pruneCandidates') return 'Prune Candidates';
  if (reportType === 'duplicateCandidates') return 'Duplicates';
  return '';
}

function getReviewWorkspaceShellContext() {
  var totalCount = Array.isArray(state && state.items) ? state.items.length : 0;
  var visibleCount = typeof getFilteredMediaItems === 'function' ? getFilteredMediaItems(false).length : 0;
  var focusSetCount = state && state.focusSet && state.focusSet.keys ? state.focusSet.keys.length : 0;
  var parts = [totalCount ? (visibleCount + ' of ' + totalCount + ' visible') : 'No media loaded'];
  if (focusSetCount) {
    parts.push('Focus set: ' + focusSetCount + ' item' + (focusSetCount === 1 ? '' : 's'));
  } else if (state && state.supersetActive) {
    parts.push('SuperSet results');
  }
  return parts.join(' · ');
}

function refreshReviewOutputSummary() {
  if (typeof window.syncApplicationShellContext === 'function') window.syncApplicationShellContext();
  if (typeof refreshReviewWorkspaceBaseline === 'function') refreshReviewWorkspaceBaseline();
}

var reviewWorkspaceState = { detailTab: 'qa', metadataScopeKey: '', reportReady: false, reportScopeKey: '' };

function setReviewDetailTab(tab, options) {
  var opts = options || {};
  var allowed = ['qa', 'captions', 'metadata', 'report', 'prune', 'duplicates'];
  var value = allowed.indexOf(tab) !== -1 ? tab : 'qa';
  reviewWorkspaceState.detailTab = value;

  Array.prototype.forEach.call(document.querySelectorAll('[data-review-detail-tab]'), function (button) {
    var active = button.getAttribute('data-review-detail-tab') === value;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  [
    ['captions', 'caption-sheet-pane'],
    ['metadata', 'review-metadata-pane'],
    ['report', 'review-report-pane'],
    ['prune', 'prune-candidates-pane'],
    ['duplicates', 'duplicate-candidates-pane']
  ].forEach(function (entry) {
    var pane = document.getElementById(entry[1]);
    if (pane) pane.classList.toggle('hidden', entry[0] !== value);
  });

  if (ui && ui.appEl) ui.appEl.classList.toggle('qa-utility-open', value !== 'qa');

  if (value === 'qa') {
    if (typeof renderQaWorkbench === 'function') renderQaWorkbench(true);
    return;
  }
  if (value === 'captions') {
    showCaptionSheet();
    return;
  }
  if (value === 'metadata') {
    refreshReviewWorkspaceBaseline(true);
    return;
  }
  if (value === 'report' && !opts.skipReportBuild && !reviewWorkspaceState.reportReady) {
    buildReviewReport();
    return;
  }
  if (value === 'prune') {
    renderPruneCandidatesReport();
    ensurePruneCandidatesForCurrentFolder(false).then(renderPruneCandidatesReport).catch(renderPruneCandidatesReport);
    return;
  }
  if (value === 'duplicates') {
    renderDuplicateCandidatesReport();
    ensureDuplicateCandidatesForCurrentFolder(false).catch(function () {});
  }
}

function refreshReviewWorkspaceBaseline(forceMetadata) {
  if (!state || normalizeWorkspaceSurface(workspaceState.surface) !== 'reviewOutput') return;
  var availability = getReviewAvailability();
  var items = availability.enabled ? getVisibleReviewItems() : [];
  renderCaptionSheet(items);
  var key = String(state.folder || '') + '|' + items.map(function (item) { return item.fileName; }).join('\n');
  if (key !== reviewWorkspaceState.reportScopeKey) {
    reviewWorkspaceState.reportScopeKey = key;
    reviewWorkspaceState.reportReady = false;
    var report = document.getElementById('review-report');
    if (report) report.srcdoc = '';
    if (reviewWorkspaceState.detailTab === 'report') buildReviewReport();
  }
  if (!forceMetadata && key === reviewWorkspaceState.metadataScopeKey) return;
  reviewWorkspaceState.metadataScopeKey = key;
  if (typeof renderReviewWorkspaceMetadata === 'function') {
    renderReviewWorkspaceMetadata(state.folder, items.map(function (item) { return item.fileName; }));
  }
  if (reviewWorkspaceState.detailTab === 'qa' && typeof renderQaWorkbench === 'function') {
    renderQaWorkbench();
  }
}

function updateFocusSetUi() {
  var focusSet = state && state.focusSet;
  var hasFocusSet = !!(focusSet && focusSet.keys && focusSet.keys.length);
  var reportLabel = hasFocusSet ? getFocusSetReportLabel(String(focusSet.reportType || '')) : '';
  var count = hasFocusSet ? focusSet.keys.length : 0;
  var source = hasFocusSet ? String(focusSet.source || '').trim() : '';
  if (ui.focusSetBannerEl) {
    ui.focusSetBannerEl.classList.toggle('hidden', !hasFocusSet);
  }
  if (ui.mediaListWrapperEl) {
    ui.mediaListWrapperEl.classList.toggle('focus-set-active', hasFocusSet);
  }
  if (ui.currentFolderRow) {
    ui.currentFolderRow.classList.toggle('focus-set-scope-header', hasFocusSet);
  }
  if (ui.focusSetBannerMetaEl) {
    if (hasFocusSet) {
      ui.focusSetBannerMetaEl.textContent = count + ' item' + (count === 1 ? '' : 's') + (source ? ' - ' + source : '');
    } else {
      ui.focusSetBannerMetaEl.textContent = '';
    }
  }
  if (ui.focusSetGridBtn) {
    ui.focusSetGridBtn.classList.toggle('hidden', !hasFocusSet);
  }
  if (ui.focusSetReturnBtn) {
    ui.focusSetReturnBtn.classList.toggle('hidden', !(hasFocusSet && reportLabel));
    ui.focusSetReturnBtn.title = reportLabel ? 'Return to ' + reportLabel : 'Return to report';
    ui.focusSetReturnBtn.setAttribute('aria-label', reportLabel ? 'Return to ' + reportLabel : 'Return to report');
  }
  if (ui.focusSetExitBtn) {
    ui.focusSetExitBtn.title = 'Exit focus set';
    ui.focusSetExitBtn.setAttribute('aria-label', 'Exit focus set');
  }
  updateSidebarSurfaceTools();
  mediaGridUpdateEntryVisibility();
  refreshReviewOutputSummary();
}

function clearFocusSet() {
  state.focusSet = null;
  state.duplicateCandidatesParentFocusSet = undefined;
  updateFocusSetUi();
  renderFileList(ui.filterEl.value);
  pruneCandidatesScopeChanged();
  duplicateCandidatesScopeChanged();
}

function rerunFocusSetReport() {
  var focusSet = state && state.focusSet;
  var reportType = String(focusSet && focusSet.reportType || '');
  if (!reportType) return;
  if (reportType === 'dashboardDistribution') {
    window.returnToSetDashboardDistribution();
    return;
  }
  if (reportType === 'qa') {
    returnToQaWorkbenchFromFocusSet();
    return;
  }
  if (reportType === 'duplicateCandidates') {
    returnToDuplicateCandidatesReport();
    return;
  }
  clearFocusSet();
  setTimeout(function () {
    if (reportType === 'review') {
      runReview();
    } else if (reportType === 'pruneCandidates') {
      openPruneCandidatesReport();
    }
  }, 0);
}

function exitFocusSetToBrowsing() {
  state.focusSet = null;
  state.duplicateCandidatesParentFocusSet = undefined;
  updateFocusSetUi();
  pruneCandidatesScopeChanged();
  duplicateCandidatesScopeChanged();
  if (ui.editorEl) ui.editorEl.removeAttribute('readonly');
  clearEditorAndPreview();
  refreshCurrentDirectory();
}

function wireReviewActions() {
  document.getElementById('caption-sheet-copy').onclick = copyCaptionSheet;
  Array.prototype.forEach.call(document.querySelectorAll('[data-review-detail-tab]'), function (button) {
    button.onclick = function () {
      setReviewDetailTab(button.getAttribute('data-review-detail-tab'));
    };
  });
  addEventListener('message', function (event) {
    var data = event.data;
    if (!data) {
      return;
    }
    if (data.type === 'media-preview-reselect') {
      reselectCurrentMediaFromPreview();
      return;
    }
    if (data.type === 'media-preview-open-grid') {
      if (typeof isMediaGridSurfaceOpen === 'function' && isMediaGridSurfaceOpen()) {
        return;
      }
      if (typeof openMediaGridSurface === 'function') {
        openMediaGridSurface();
      }
      return;
    }
    if (data.type === 'media-preview-wheel-navigate') {
      handlePreviewWheelNavigate(data.deltaY);
      return;
    }
    if (data.type === 'caption-review-select') {
      selectByFileName(data.fileName, data.focusFiles, data.focusSource, data.reportType);
      return;
    }
    if (data.type === 'caption-review-token') {
      applyTokenFilter(data.token);
      return;
    }
    if (data.type === 'caption-review-phrase') {
      if (typeof setFilterFromVariableTerm === 'function') {
        setFilterFromVariableTerm(data.phrase);
      } else {
        applyTokenFilter(data.phrase);
      }
    }
  });
}

function updateReviewButtonAvailability() {
  var availability = getReviewAvailability();
  if (ui.reviewSetBtn) {
    ui.reviewSetBtn.disabled = !availability.enabled;
    ui.reviewSetBtn.title = availability.message;
  }
  refreshReviewOutputSummary();
}

function renderCaptionSheet(items) {
  var text = items.length ? buildCombinedCaptionsText(items) : '';
  var field = ui.captionSheetTextEl;
  var copy = document.getElementById('caption-sheet-copy');
  var status = document.getElementById('caption-sheet-copy-status');
  if (!field || !copy || !status) throw new Error('Combined Captions copy controls are missing.');
  if (field.value !== text) {
    field.value = text;
    status.textContent = '';
  }
  copy.disabled = !text;
  if (ui.captionSheetSummaryEl) ui.captionSheetSummaryEl.textContent = items.length + ' visible caption' + (items.length === 1 ? '' : 's');
}

function copyCaptionSheet() {
  var text = ui.captionSheetTextEl.value;
  var status = document.getElementById('caption-sheet-copy-status');
  if (!text) return;
  copyTextToClipboard(text, function () {
    if (ui.captionSheetTextEl.value === text) status.textContent = 'Copied';
  }, function (err) {
    if (ui.captionSheetTextEl.value === text) status.textContent = 'Could not copy captions. Try again.';
    reportConsoleError('Combined Captions', err);
  });
}

function showCaptionSheet() {
  var availability = getReviewAvailability();
  if (!availability.enabled) {
    renderCaptionSheet([]);
    setStatus(availability.message + '.');
    return;
  }
  if (state.currentItem && state.currentItem.fileName) {
    savePathCaption();
  }
  var items = getVisibleReviewItems();
  renderCaptionSheet(items);
  if (!items.length) {
    setStatus('No visible media items to review.');
    return;
  }
  setStatus('Caption sheet ready: ' + items.length + ' files');
}

function updateSetFolderScopedUi() {
  var inSetFolder = isSetFolderPath(state.folder);
  var reviewAvailable = getReviewAvailability().enabled;
  var reviewBtn = document.getElementById('sidebar-open-review-output-btn');
  var trainingBtn = document.getElementById('sidebar-open-training-btn');
  var intelligenceBtn = document.getElementById('set-intelligence-open-btn');
  var dashboardBtn = document.getElementById('set-dashboard-open-btn');
  var drawer = document.getElementById('sidebar-set-actions-drawer');
  var createSetBtn = document.getElementById('create-set-from-results-btn');
  if (reviewBtn) reviewBtn.classList.toggle('hidden', !reviewAvailable);
  if (trainingBtn) trainingBtn.classList.toggle('hidden', !inSetFolder);
  if (intelligenceBtn) intelligenceBtn.classList.toggle('hidden', !inSetFolder || !Array.isArray(state.items) || !state.items.length);
  if (dashboardBtn) dashboardBtn.classList.toggle('hidden', !inSetFolder || !Array.isArray(state.items) || !state.items.length);
  if (drawer) drawer.classList.toggle('hidden', !inSetFolder && (!createSetBtn || createSetBtn.classList.contains('hidden')));
}

function getReviewAvailability() {
  if (!isSetFolderPath(state.folder)) {
    return {
      enabled: false,
      message: 'Review Set is only available inside a set folder'
    };
  }
  if (!Array.isArray(state.items) || !state.items.length) {
    return {
      enabled: false,
      message: 'Review Set requires at least one media file in this set folder'
    };
  }
  var visibleCount = getVisibleReviewItems().length;
  if (!visibleCount) {
    return {
      enabled: false,
      message: 'Review Set requires at least one visible media item'
    };
  }
  return {
    enabled: true,
    message: 'Review the current set'
  };
}

function getVisibleReviewItems() {
  var visibleRows = Array.prototype.slice.call(
    ui.mediaListEl ? ui.mediaListEl.querySelectorAll('.media-item[data-type="media"]') : []
  );
  var visibleKeys = visibleRows
    .map(function (row) { return String(row.getAttribute('data-key') || '').trim(); })
    .filter(Boolean);
  return visibleKeys.map(function (key) {
    var item = (state.items || []).find(function (it) { return it && it.key === key; });
    var tags = [];
    if (item && typeof getTagsForMediaKey === 'function') {
      tags = getTagsForMediaKey(item.key);
    }
    return {
      key: item ? item.key : key,
      fileName: item ? item.fileName : key,
      caption: item ? item.caption || '' : '',
      tags: Array.isArray(tags) ? tags : []
    };
  });
}

function buildReviewScopeSummary(items) {
  var summary = {
    total: 0,
    images: 0,
    videos: 0,
    withCaption: 0,
    missingCaption: 0
  };
  (items || []).forEach(function (row) {
    if (!row || !row.fileName) return;
    summary.total += 1;
    if (isPreviewVideoFileName(row.fileName)) {
      summary.videos += 1;
    } else {
      summary.images += 1;
    }
    if (String(row.caption || '').trim()) {
      summary.withCaption += 1;
    } else {
      summary.missingCaption += 1;
    }
  });
  return summary;
}

function buildReviewReport() {
  var availability = getReviewAvailability();
  if (!availability.enabled) {
    setStatus(availability.message + '.');
    updateReviewButtonAvailability();
    return;
  }
  if (!state.items.length) {
    setStatus('No media files loaded');
    return;
  }
  if (state.currentItem && state.currentItem.fileName) savePathCaption();
  state.currentItem = null;
  renderChecklistPanel();
  ui.editorEl.setAttribute('readonly', 'readonly');
  renderFileList(ui.filterEl.value);
  var runSeq = (state.reviewSeq || 0) + 1;
  state.reviewSeq = runSeq;
  setStatus('Building combined captions and stats...');
  var results = getVisibleReviewItems();
  if (!results.length) {
    setStatus('No visible media items to review.');
    updateReviewButtonAvailability();
    return;
  }
  try {
    if (state.reviewSeq !== runSeq) return;
    var options = getOptionsFromDom();
    var report = compute(results, {
      requiredPhrase: options.requiredPhrase,
      reviewRules: options.reviewRules
    });
    renderReviewSetPreview(report, results.map(function (row) { return row.fileName; }), buildReviewScopeSummary(results));
    reviewWorkspaceState.reportReady = true;
    setStatus('Review ready: ' + results.length + ' files');
  } catch (err) {
    setStatus(String(err && err.message ? err.message : err));
  }
}

function runReview() {
  if (typeof setWorkspaceWorkflowMode === 'function') {
    setWorkspaceWorkflowMode('review');
  }
  if (typeof setWorkspaceSurface === 'function') {
    setWorkspaceSurface('reviewOutput');
  }
  setReviewDetailTab('report', { skipReportBuild: true });
  buildReviewReport();
}

function selectByFileName(fileName, focusFiles, focusSource, reportType, options) {
  if (!fileName) {
    return;
  }
  var opts = options || {};
  if (typeof isMediaGridSurfaceOpen === 'function' && isMediaGridSurfaceOpen() && typeof closeMediaGridSurface === 'function') {
    closeMediaGridSurface();
  }

  function doSelect() {
    var target = null;
    var clearedTextFilter = false;
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i].fileName === fileName) {
        target = state.items[i];
        break;
      }
    }
    if (!target) {
      setStatus('File not found in current folder: ' + fileName);
      return;
    }

    if (!opts.preserveMediaFilters && ui.filterEl.value && !isMediaItemInCurrentFilteredList(target)) {
      var currentTextFilter = ui.filterEl.value;
      ui.filterEl.value = '';
      if (isMediaItemInCurrentFilteredList(target)) {
        clearedTextFilter = true;
        ui.filterEl.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        ui.filterEl.value = currentTextFilter;
      }
    }

    selectPathMedia(target).then(function () {
      if (typeof scrollCurrentMediaRowIntoView === 'function') {
        scrollCurrentMediaRowIntoView();
      }
      if (clearedTextFilter) {
        setStatus('Selected ' + fileName + '; cleared the text filter to reach it.');
      }
    }).catch(function (err) {
      setStatus(String(err && err.message ? err.message : err));
    });
  }

  if (focusFiles && focusFiles.length) {
    activateFocusSet(focusFiles, focusSource || 'Focused Items', reportType || '');
    setTimeout(doSelect, 0);
  } else {
    doSelect();
  }
}

function applyTokenFilter(token) {
  var value = String(token || '').trim();
  ui.filterEl.value = value;
  var ev = new Event('input', { bubbles: true });
  ui.filterEl.dispatchEvent(ev);
  if (value) {
    setStatus('Filter applied from token: ' + value);
  }
}
