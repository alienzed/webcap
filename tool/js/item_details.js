// Per-item tags and metadata loading
var captionItemTagsByMedia = {}; // Unscoped tags only.
var itemTagsClipboard = null; // { unscoped: [], groups: { requirement: [] } }
var mediaMetadataLoading = false;
var reportedOptionalAnalysisWarnings = {};

function isMediaMetadataLoading() {
  return !!mediaMetadataLoading;
}

window.isMediaMetadataLoading = isMediaMetadataLoading;

function normalizeItemTag(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function getUnscopedTagsForMediaKey(mediaKey) {
  var tags = captionItemTagsByMedia[mediaKey];
  return Array.isArray(tags) ? tags.slice() : [];
}

function getTagsForMediaKey(mediaKey) {
  var seen = {};
  var out = [];
  getUnscopedTagsForMediaKey(mediaKey).concat(
    typeof getChecklistAssignedTermsForMediaKey === 'function'
      ? getChecklistAssignedTermsForMediaKey(mediaKey)
      : []
  ).forEach(function (rawTag) {
    var tag = normalizeItemTag(rawTag);
    var low = tag.toLowerCase();
    if (!tag || seen[low]) return;
    seen[low] = true;
    out.push(tag);
  });
  return out;
}

function hasUnscopedTagForMediaKey(mediaKey, tagText) {
  var target = normalizeItemTag(tagText).toLowerCase();
  if (!target) return false;
  return getUnscopedTagsForMediaKey(mediaKey).some(function (tag) {
    return normalizeItemTag(tag).toLowerCase() === target;
  });
}

function getTagClipboardTags() {
  var clipboard = itemTagsClipboard && typeof itemTagsClipboard === 'object'
    ? itemTagsClipboard
    : { unscoped: [], groups: {} };
  var seen = {};
  var out = [];
  (Array.isArray(clipboard.unscoped) ? clipboard.unscoped : []).forEach(function (tag) {
    var clean = normalizeItemTag(tag);
    var low = clean.toLowerCase();
    if (!clean || seen[low]) return;
    seen[low] = true;
    out.push(clean);
  });
  var groups = clipboard.groups && typeof clipboard.groups === 'object' ? clipboard.groups : {};
  Object.keys(groups).forEach(function (requirement) {
    (Array.isArray(groups[requirement]) ? groups[requirement] : []).forEach(function (tag) {
      var clean = normalizeItemTag(tag);
      var low = clean.toLowerCase();
      if (!clean || seen[low]) return;
      seen[low] = true;
      out.push(clean);
    });
  });
  return out;
}

function getTagClipboardAnnotationCount() {
  var clipboard = itemTagsClipboard && typeof itemTagsClipboard === 'object'
    ? itemTagsClipboard
    : { unscoped: [], groups: {} };
  var count = Array.isArray(clipboard.unscoped) ? clipboard.unscoped.length : 0;
  var groups = clipboard.groups && typeof clipboard.groups === 'object' ? clipboard.groups : {};
  Object.keys(groups).forEach(function (requirement) {
    count += Array.isArray(groups[requirement]) ? groups[requirement].length : 0;
  });
  return count;
}

function hasTagClipboardTags() {
  return getTagClipboardAnnotationCount() > 0;
}

function updateTagClipboardUi() {
  var copyBtn = ui && ui.itemTagsCopyBtnEl;
  var pasteBtn = ui && ui.itemTagsPasteBtnEl;
  var hasSelection = !!(state && state.currentItem && state.currentItem.key);
  var clipboardCount = getTagClipboardAnnotationCount();
  if (copyBtn) {
    copyBtn.disabled = !hasSelection;
  }
  if (pasteBtn) {
    pasteBtn.classList.toggle('hidden', clipboardCount <= 0);
    pasteBtn.disabled = !hasSelection || clipboardCount <= 0;
    pasteBtn.title = clipboardCount > 0
      ? 'Paste ' + clipboardCount + ' copied tag' + (clipboardCount === 1 ? '' : 's')
      : 'Paste copied tags';
  }
}

function copyTagsForMediaKey(mediaKey) {
  var key = String(mediaKey || '').trim();
  if (!key) {
    setStatus('No media item selected to copy tags.');
    return false;
  }
  var unscoped = getUnscopedTagsForMediaKey(key)
    .map(function (tag) { return normalizeItemTag(tag); })
    .filter(Boolean);
  var groups = {};
  if (typeof getChecklistAssignmentsForMediaKey === 'function') {
    var assignmentMap = getChecklistAssignmentsForMediaKey(key);
    Object.keys(assignmentMap).forEach(function (requirement) {
      var terms = getChecklistAssignedTagsForMediaKey(key, requirement);
      if (terms.length) groups[requirement] = terms;
    });
  }
  var flattened = getTagsForMediaKey(key);
  if (!flattened.length) {
    setStatus('No tags to copy.');
    return false;
  }
  itemTagsClipboard = {
    unscoped: unscoped,
    groups: groups
  };
  var annotationCount = getTagClipboardAnnotationCount();
  updateTagClipboardUi();
  setStatus('Copied ' + annotationCount + ' annotation' + (annotationCount === 1 ? '' : 's') + '.');
  return true;
}

function copyCurrentItemTagsToClipboard() {
  if (!state || !state.currentItem || !state.currentItem.key) {
    setStatus('Select a media item to copy tags.');
    return false;
  }
  return copyTagsForMediaKey(state.currentItem.key);
}

function mergeTagsIntoMediaKey(mediaKey, rawTags) {
  var key = String(mediaKey || '').trim();
  var incoming = Array.isArray(rawTags) ? rawTags : [];
  if (!key || !incoming.length) {
    return { added: 0, alreadyPresent: 0 };
  }
  var shouldSyncTemplate = shouldLiveSyncEditorToTemplateForMediaKey(key);
  var current = getUnscopedTagsForMediaKey(key);
  var seen = {};
  current.forEach(function (tag) {
    var low = normalizeItemTag(tag).toLowerCase();
    if (low) seen[low] = true;
  });
  var next = current.slice();
  var added = 0;
  var alreadyPresent = 0;
  incoming.forEach(function (rawTag) {
    var tag = normalizeItemTag(rawTag);
    var low = tag.toLowerCase();
    if (!tag) return;
    if (seen[low]) {
      alreadyPresent += 1;
      return;
    }
    seen[low] = true;
    next.push(tag);
    ensureCaptionHelperPhraseInCatalog(tag, true);
    added += 1;
  });
  if (!added) {
    return { added: 0, alreadyPresent: alreadyPresent };
  }
  captionItemTagsByMedia[key] = next;
  saveItemTagsToFolderState(key);
  refreshTagDrivenPanelsForMediaKey(key);
  if (shouldSyncTemplate) {
    syncEditorToCurrentTemplatePreview();
  }
  return { added: added, alreadyPresent: alreadyPresent };
}

function pasteClipboardTagsToMediaKey(mediaKey) {
  var key = String(mediaKey || '').trim();
  var clipboardCount = getTagClipboardAnnotationCount();
  var clipboard = itemTagsClipboard && typeof itemTagsClipboard === 'object'
    ? itemTagsClipboard
    : { unscoped: [], groups: {} };
  if (!key) {
    setStatus('No media item selected to paste tags into.');
    return false;
  }
  if (!clipboardCount) {
    setStatus('No copied annotations to paste.');
    return false;
  }
  if (!confirm('Merge ' + clipboardCount + ' copied annotation' + (clipboardCount === 1 ? '' : 's') + ' into this item?')) {
    setStatus('Paste tags cancelled.');
    return false;
  }

  var unscopedResult = mergeTagsIntoMediaKey(key, clipboard.unscoped || []);
  var assigned = 0;
  var alreadyAssigned = 0;
  var groups = clipboard.groups && typeof clipboard.groups === 'object' ? clipboard.groups : {};
  Object.keys(groups).forEach(function (requirement) {
    (Array.isArray(groups[requirement]) ? groups[requirement] : []).forEach(function (term) {
      if (hasChecklistAssignedTagForMediaKey(key, requirement, term)) {
        alreadyAssigned += 1;
        return;
      }
      if (assignChecklistTagToMediaKey(key, requirement, term, {
        consumeUnscoped: false,
        skipSave: true,
        skipRefresh: true,
        skipUndo: true
      })) assigned += 1;
    });
  });
  if (assigned) {
    saveMediaAnnotationState(key);
    refreshTagDrivenPanelsForMediaKey(key);
    if (shouldLiveSyncEditorToTemplateForMediaKey(key)) syncEditorToCurrentTemplatePreview();
  }
  updateTagClipboardUi();
  setStatus(
    'Merged ' + (unscopedResult.added + assigned) + ' annotation' +
    ((unscopedResult.added + assigned) === 1 ? '' : 's') +
    ' (' + (unscopedResult.alreadyPresent + alreadyAssigned) + ' already present).'
  );
  return true;
}

function pasteClipboardTagsToCurrentItem() {
  if (!state || !state.currentItem || !state.currentItem.key) {
    setStatus('Select a media item to paste tags into.');
    return false;
  }
  return pasteClipboardTagsToMediaKey(state.currentItem.key);
}

function canonicalizeMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildPluralTokenVariants(token) {
  var t = String(token || '').toLowerCase().trim();
  if (!t) return [];
  var out = [t];
  var seen = {};
  function push(v) {
    var key = String(v || '').trim();
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(key);
  }
  seen[t] = true;

  // Plural -> singular
  if (t.length > 3 && t.slice(-3) === 'ies') push(t.slice(0, -3) + 'y');
  if (t.length > 2 && t.slice(-2) === 'es') push(t.slice(0, -2));
  if (t.length > 1 && t.slice(-1) === 's') push(t.slice(0, -1));

  // Singular -> plural
  if (t.length > 1 && t.slice(-1) === 'y') push(t.slice(0, -1) + 'ies');
  push(t + 's');
  push(t + 'es');

  return out;
}

function captionContainsTagWithAllowances(captionText, tagText, preparedCaptionTokens) {
  var captionTokens = preparedCaptionTokens || canonicalizeMatchText(captionText).split(' ').filter(Boolean);
  var tagTokens = canonicalizeMatchText(tagText).split(' ').filter(Boolean);
  if (!captionTokens.length || !tagTokens.length) return false;
  if (captionTokens.length < tagTokens.length) return false;

  var lastIdx = tagTokens.length - 1;
  var lastTokenVariants = {};
  buildPluralTokenVariants(tagTokens[lastIdx]).forEach(function (variant) {
    lastTokenVariants[variant] = true;
  });

  for (var i = 0; i <= captionTokens.length - tagTokens.length; i += 1) {
    var matched = true;
    var tokenIndex = i;
    for (var j = 0; j < tagTokens.length; j += 1) {
      var expected = tagTokens[j];
      // Natural captions may insert a linking verb between tag words.
      // Do not skip other words (especially negation) or alter the tag itself.
      if (j > 0 && captionTokens[tokenIndex] !== expected &&
          /^(is|are|was|were)$/.test(captionTokens[tokenIndex])) {
        tokenIndex += 1;
      }
      var actual = captionTokens[tokenIndex];
      if (j === lastIdx) {
        if (!lastTokenVariants[actual]) {
          matched = false;
          break;
        }
      } else if (actual !== expected) {
        matched = false;
        break;
      }
      tokenIndex += 1;
    }
    if (matched) return true;
  }
  return false;
}

function tagAppearsInCurrentCaption(tagText) {
  var tag = normalizeItemTag(tagText);
  if (!tag) return false;
  var captionText = '';
  if (ui && ui.editorEl && typeof ui.editorEl.value === 'string') {
    captionText = ui.editorEl.value;
  } else if (state && state.currentItem && typeof state.currentItem.caption === 'string') {
    captionText = state.currentItem.caption;
  }
  var rendered = renderChecklistTermWithAffixes(tag, state && state.currentItem ? state.currentItem.key : '');
  if (rendered && rendered.toLowerCase() !== tag.toLowerCase() && captionContainsPhrase(captionText, rendered)) {
    return true;
  }
  return captionContainsTagWithAllowances(captionText, tag);
}

function hasTagForMediaKey(mediaKey, tagText) {
  var target = String(tagText || '').trim().toLowerCase();
  if (!mediaKey || !target) return false;
  var tags = getTagsForMediaKey(mediaKey);
  for (var i = 0; i < tags.length; i++) {
    if (String(tags[i] || '').trim().toLowerCase() === target) return true;
  }
  return false;
}

function getMediaItemByFileName(fileName) {
  var target = String(fileName || '');
  if (!target || typeof state === 'undefined' || !Array.isArray(state.items)) return null;
  for (var i = 0; i < state.items.length; i++) {
    var item = state.items[i];
    if (!item || item.fileName !== target) continue;
    return item;
  }
  return null;
}

function getMetadataForMedia(fileName) {
  var item = getMediaItemByFileName(fileName);
  if (!item || !item.metadata) return null;
  return item.metadata;
}

function getResolutionForMedia(fileName) {
  var row = getMetadataForMedia(fileName);
  if (!row || !row.resolution || row.resolution === '-') return '';
  return String(row.resolution);
}

function normalizeRatingValue(value) {
  var n = Number(value);
  if (!isFinite(n)) return 0;
  var rating = Math.round(n);
  if (rating < 0) rating = 0;
  if (rating > 5) rating = 5;
  return rating;
}

function getRatingForMediaKey(mediaKey) {
  if (!mediaKey || !state || typeof state.ratings !== 'object' || !state.ratings) return 0;
  return normalizeRatingValue(state.ratings[mediaKey]);
}

function buildPreviewHeaderStars(mediaKey, rating) {
  var wrap = document.createElement('span');
  wrap.className = 'preview-header-stars';
  wrap.setAttribute('aria-label', rating > 0 ? (rating + ' out of 5 stars') : 'Unrated');
  for (var i = 1; i <= 5; i++) {
    var star = document.createElement('button');
    star.type = 'button';
    star.className = 'preview-header-star' + (i <= rating ? ' active' : '');
    star.setAttribute('aria-label', 'Set rating to ' + i + ' star' + (i === 1 ? '' : 's'));
    star.title = 'Set rating to ' + i + ' star' + (i === 1 ? '' : 's');
    star.textContent = i <= rating ? '\u2605' : '\u2606';
    star.onclick = (function (value) {
      return function (e) {
        e.preventDefault();
        e.stopPropagation();
        setRatingForMediaKey(mediaKey, value);
      };
    })(i);
    wrap.appendChild(star);
  }
  return wrap;
}

function getPreviewHeaderResolution(resolution) {
  var match = String(resolution || '').match(/^(\d+)\s*[x×]\s*(\d+)$/i);
  if (!match) return null;
  return { width: Number(match[1]), height: Number(match[2]) };
}

function appendPreviewHeaderMetaField(container, text, className) {
  if (!text) return;
  if (container.childNodes.length) {
    var separator = document.createElement('span');
    separator.className = 'preview-header-meta-separator';
    separator.textContent = '·';
    container.appendChild(separator);
  }
  var field = document.createElement('span');
  field.className = 'preview-header-meta-field ' + className;
  field.textContent = text;
  container.appendChild(field);
}

function renderPreviewHeaderMetadata(container, fileName, resolution, metadata) {
  container.innerHTML = '';
  var dimensions = getPreviewHeaderResolution(resolution);
  var aspect = String(metadata.aspect || metadata.aspect_ratio || '').trim();
  var isVideo = isPreviewVideoFileName(fileName);
  var fields = [];
  if (dimensions) fields.push({ text: dimensions.width + ' × ' + dimensions.height, className: 'preview-header-meta-resolution' });
  if (aspect && aspect !== '-') fields.push({ text: aspect, className: 'preview-header-meta-aspect' });
  if (isVideo) {
    var fps = parseFloat(metadata.fps);
    var duration = parseFloat(metadata.duration);
    var frames = parseFloat(metadata.frames || metadata.frame_count);
    if (isFinite(fps) && fps > 0) fields.push({ text: fps.toFixed(2) + ' fps', className: 'preview-header-meta-fps' });
    if (isFinite(duration) && duration > 0) fields.push({ text: duration.toFixed(2) + 's', className: 'preview-header-meta-duration' });
    if (isFinite(frames) && frames > 0) fields.push({ text: Math.round(frames) + 'f', className: 'preview-header-meta-frames' });
  } else if (dimensions) {
    fields.push({ text: ((dimensions.width * dimensions.height) / 1000000).toFixed(1) + ' MP', className: 'preview-header-meta-megapixels' });
  }
  fields.forEach(function (field) {
    appendPreviewHeaderMetaField(container, field.text, field.className);
  });
  container.classList.toggle('hidden', !fields.length);
  return fields.map(function (field) { return field.text; }).join(' · ');
}

function renderPreviewHeaderMeta(visibleMediaOverride) {
  if (!ui || !ui.previewHeaderEl || !ui.previewHeaderPositionEl) return;
  var previewShellEl = document.getElementById('preview-shell');
  var positionEl = ui.previewHeaderPositionEl || document.getElementById('preview-header-position');
  var previewStageEl = ui.previewStageEl || document.getElementById('preview-stage');
  var overlayStatusEl = ui.previewStageStatusEl || document.getElementById('preview-stage-status');
  var workflowActionsEl = ui.previewWorkflowActionsEl || document.getElementById('preview-workflow-actions');
  var ratingEl = ui.previewActionRatingEl || document.getElementById('preview-action-rating');
  var metadataEl = document.getElementById('preview-header-meta');
  var gridOpen = typeof isMediaGridSurfaceOpen === 'function' && isMediaGridSurfaceOpen();
  var focusOpen = isFocusedAnnotationOpen();
  var captionFocusOpen = isFocusedCaptionOpen();
  var visibleMedia = Array.isArray(visibleMediaOverride)
    ? visibleMediaOverride
    : (typeof getFilteredMediaItems === 'function' ? getFilteredMediaItems(false) : []);
  var hasItem = !!(state.currentItem && state.currentItem.fileName);
  var sidebarCollapsed = !!(ui.appEl && ui.appEl.classList.contains('left-rail-collapsed'));
  function clearPreviewTooltip() {
    [previewShellEl, previewStageEl, ui.previewEl].forEach(function (el) {
      if (el) el.removeAttribute('title');
    });
  }
  function setPreviewTooltip(text) {
    [previewShellEl, previewStageEl, ui.previewEl].forEach(function (el) {
      if (el) el.title = text;
    });
  }
  function clearPreviewHeaderUi() {
    positionEl.textContent = '';
    positionEl.classList.add('hidden');
    if (metadataEl) {
      metadataEl.innerHTML = '';
      metadataEl.classList.add('hidden');
    }
    clearPreviewTooltip();
    if (overlayStatusEl) {
      overlayStatusEl.innerHTML = '';
      overlayStatusEl.classList.add('hidden');
    }
    if (ratingEl) {
      ratingEl.innerHTML = '';
      ratingEl.classList.add('hidden');
    }
  }
  function updateWorkflowVisibility() {
    if (!workflowActionsEl) return;
    var buttons = [
      ui.previewFocusBtnEl,
      ui.previewFocusCaptionBtnEl,
      ui.previewFocusCaptionSkipBtnEl
    ];
    var showWorkflow = buttons.some(function (button) {
      return !!(button && !button.classList.contains('hidden'));
    });
    workflowActionsEl.classList.toggle('hidden', !showWorkflow);
  }
  function appendOverlayWarning(text) {
    if (!overlayStatusEl || !text) return;
    var pill = document.createElement('span');
    pill.className = 'preview-stage-status-pill';
    pill.textContent = text;
    overlayStatusEl.appendChild(pill);
    overlayStatusEl.classList.remove('hidden');
  }
  if (gridOpen) {
    if (previewShellEl) previewShellEl.classList.remove('preview-header-active');
    ui.previewHeaderEl.classList.add('hidden');
    clearPreviewHeaderUi();
    if (workflowActionsEl) workflowActionsEl.classList.add('hidden');
    return;
  }

  if (ui.previewFocusBtnEl) {
    ui.previewFocusBtnEl.classList.toggle('hidden', !hasItem || focusOpen || captionFocusOpen);
    ui.previewFocusBtnEl.disabled = false;
  }
  syncFocusedCaptionControls();
  updateWorkflowVisibility();

  if (!hasItem) {
    if (previewShellEl) previewShellEl.classList.remove('preview-header-active');
    ui.previewHeaderEl.classList.add('hidden');
    clearPreviewHeaderUi();
    return;
  }

  clearPreviewHeaderUi();
  var currentItem = state.currentItem;
  var currentMediaKey = currentItem.key || currentItem.fileName;
  var rating = getRatingForMediaKey(currentMediaKey);
  var resolution = getResolutionForMedia(currentItem.fileName);
  var metadata = getMetadataForMedia(currentItem.fileName) || {};
  var aspect = String(metadata.aspect || '').trim();
  var currentIndex = -1;
  for (var i = 0; i < visibleMedia.length; i += 1) {
    var visibleItem = visibleMedia[i];
    if ((visibleItem && (visibleItem.key || visibleItem.fileName)) === currentMediaKey) {
      currentIndex = i;
      break;
    }
  }
  if (!focusOpen && currentIndex >= 0 && visibleMedia.length > 0) {
    positionEl.textContent = 'Item ' + (currentIndex + 1) + ' / ' + visibleMedia.length;
    positionEl.classList.remove('hidden');
  }
  if (aspect && typeof hasSupportedAspectBucket === 'function' && !hasSupportedAspectBucket(aspect)) {
    appendOverlayWarning('Invalid AR');
  }
  if (ratingEl) {
    ratingEl.appendChild(buildPreviewHeaderStars(currentMediaKey, rating));
    ratingEl.classList.remove('hidden');
  }
  var metadataText = metadataEl ? renderPreviewHeaderMetadata(metadataEl, currentItem.fileName, resolution, metadata) : '';
  var tooltipLines = [currentItem.fileName];
  if (metadataText) tooltipLines.push(metadataText);
  else if (resolution) tooltipLines.push(resolution);
  setPreviewTooltip(tooltipLines.join('\n'));
  if (previewShellEl) previewShellEl.classList.add('preview-header-active');
  ui.previewHeaderEl.classList.remove('hidden');
}

function parseRequirementProgressTerms(raw) {
  var seen = {};
  return String(raw || '')
    .split(',')
    .map(function (part) { return normalizeItemTag(part); })
    .filter(function (term) {
      var key = String(term || '').toLowerCase();
      if (!term || seen[key]) return false;
      seen[key] = true;
      return true;
    });
}

function computeRequirementProgressForMediaKey(mediaKey) {
  var key = String(mediaKey || '').trim();
  if (!key) return { completed: 0, total: 0, missing: [] };
  if (checklistRequirementProgressCache[key]) {
    return checklistRequirementProgressCache[key];
  }

  var requirements = Array.isArray(checklistItems) ? checklistItems : [];
  var configuredRequirements = getChecklistConfiguredRequirementsMap();
  var completed = 0;
  var total = 0;
  var missing = [];
  for (var i = 0; i < requirements.length; i++) {
    var requirementLabel = String(requirements[i] || '').trim();
    if (!requirementLabel) continue;
    var terms = getChecklistAssignedTagsForMediaKey(key, requirementLabel);
    if (!configuredRequirements[requirementLabel] && !terms.length) continue;
    total += 1;
    if (terms.length) {
      completed += 1;
    } else {
      missing.push(requirementLabel);
    }
  }
  var progress = { completed: completed, total: total, missing: missing };
  checklistRequirementProgressCache[key] = progress;
  return progress;
}

function computeReviewedProgressForMediaKey(mediaKey) {
  var requirements = Array.isArray(checklistItems) ? checklistItems : [];
  var checkedMap = (typeof getChecklistCheckedMapForMediaKey === 'function')
    ? getChecklistCheckedMapForMediaKey(mediaKey)
    : {};
  var completed = 0;
  var total = 0;
  var missing = [];
  for (var requirementIdx = 0; requirementIdx < requirements.length; requirementIdx++) {
    var requirementLabel = String(requirements[requirementIdx] || '').trim();
    if (!requirementLabel) continue;
    total += 1;
    if (checkedMap[requirementLabel]) {
      completed += 1;
    } else {
      missing.push(requirementLabel);
    }
  }
  return { completed: completed, total: total, missing: missing };
}

function getCurrentCaptionTextForMatch() {
  if (ui && ui.editorEl && typeof ui.editorEl.value === 'string') {
    return ui.editorEl.value;
  }
  if (state && state.currentItem && typeof state.currentItem.caption === 'string') {
    return state.currentItem.caption;
  }
  return '';
}

function getUniqueNormalizedTagsForMediaKey(mediaKey) {
  var seen = {};
  return getTagsForMediaKey(mediaKey).map(function (tag) {
    return normalizeItemTag(tag);
  }).filter(function (tag) {
    var key = tag.toLowerCase();
    if (!tag || seen[key]) return false;
    seen[key] = true;
    return true;
  });
}

function computeTagMatchProgressForText(mediaKey, captionText) {
  var annotations = [];
  getChecklistAssignmentEntriesForMediaKey(mediaKey).forEach(function (entry) {
    annotations.push({
      label: entry.requirement + ' / ' + entry.term,
      requirement: entry.requirement,
      term: entry.term,
      rendered: renderChecklistGroupTermWithAffixes(entry.requirement, entry.term, mediaKey)
    });
  });
  getUnscopedTagsForMediaKey(mediaKey).forEach(function (tag) {
    annotations.push({
      label: tag + ' / unscoped',
      term: tag,
      rendered: renderChecklistTermWithAffixes(tag, mediaKey)
    });
  });

  var completed = 0;
  var missing = [];
  annotations.forEach(function (annotation) {
    var matches = annotation.requirement
      ? checklistGroupTermAppearsInCaptionText(annotation.requirement, annotation.term, mediaKey, captionText)
      : (
          (annotation.rendered && captionContainsPhrase(captionText, annotation.rendered)) ||
          captionContainsTagWithAllowances(captionText, annotation.term)
        );
    if (matches) completed += 1;
    else missing.push(annotation.label);
  });
  return { completed: completed, total: annotations.length, missing: missing };
}

// Filtering needs a boolean, not a full progress/tooltip report for every item.
// Short-circuit on the first missing annotation and tokenize the caption only once.
function hasTagMismatchForText(mediaKey, captionText) {
  var grouped = getChecklistAssignmentEntriesForMediaKey(mediaKey);
  var unscoped = getUnscopedTagsForMediaKey(mediaKey);
  if (!grouped.length && !unscoped.length) return true;

  var captionTokens = canonicalizeMatchText(captionText).split(' ').filter(Boolean);
  for (var i = 0; i < grouped.length; i += 1) {
    var entry = grouped[i];
    if (!checklistGroupTermAppearsInCaptionText(
      entry.requirement, entry.term, mediaKey, captionText, captionTokens
    )) return true;
  }
  for (var j = 0; j < unscoped.length; j += 1) {
    var tag = unscoped[j];
    var rendered = renderChecklistTermWithAffixes(tag, mediaKey);
    if (!((rendered && captionContainsPhrase(captionText, rendered)) ||
      captionContainsTagWithAllowances(captionText, tag, captionTokens))) return true;
  }
  return false;
}

function computeTagMatchProgressForMediaKey(mediaKey) {
  return computeTagMatchProgressForText(mediaKey, getCurrentCaptionTextForMatch());
}

function formatProgressTooltip(progress, emptyText, completeText, missingPrefix) {
  if (!progress || progress.total <= 0) return emptyText;
  if (!progress.missing || !progress.missing.length) return completeText;
  return missingPrefix + progress.missing.join(', ');
}

function appendMetadataProgressRow(listEl, label, progress, options) {
  var row = document.createElement('div');
  row.className = 'item-metadata-row';
  var labelEl = document.createElement('strong');
  labelEl.textContent = label;
  var valueEl = document.createElement('span');
  valueEl.textContent = String(progress.completed) + '/' + String(progress.total);
  valueEl.title = formatProgressTooltip(
    progress,
    options.emptyText,
    options.completeText,
    options.missingPrefix
  );
  if (progress.total > 0) {
    valueEl.classList.add(progress.completed >= progress.total ? 'item-metadata-value-ok' : 'item-metadata-value-error');
  } else if (options.emptyIsError) {
    valueEl.classList.add('item-metadata-value-error');
  }
  row.appendChild(labelEl);
  row.appendChild(valueEl);
  listEl.appendChild(row);
}

function setRatingForMediaKey(mediaKey, rating, options) {
  if (!mediaKey) return;
  var opts = options || {};
  if (!state.ratings || typeof state.ratings !== 'object') {
    state.ratings = {};
  }
  var previous = getRatingForMediaKey(mediaKey);
  var next = normalizeRatingValue(rating);
  if (previous !== next && typeof recordUndoOperation === 'function') {
    recordUndoOperation({
      type: 'rating',
      mediaKey: mediaKey,
      previousRating: previous,
      nextRating: next
    });
  }
  if (next <= 0) {
    delete state.ratings[mediaKey];
  } else {
    state.ratings[mediaKey] = next;
  }
  setMediaRating(state.folder, mediaKey, next).catch(function (err) {
    console.error('[webcap] MEDIA RATING SAVE FAILED:', err);
    setStatus('MEDIA RATING SAVE FAILED: ' + (err && err.message ? err.message : err));
  });
  if (!opts.deferUiRefresh) {
    renderItemMetadataPanel();
    renderFileList();
  }
  if (isFocusedAnnotationOpen()) {
    syncFocusedAnnotationQueue({ anchorMediaKey: mediaKey });
  }
}

function renderItemMetadataPanel(options) {
  var opts = options || {};
  renderItemAnalysisPanel();
  if (!opts.skipHeader) {
    renderPreviewHeaderMeta(opts.visibleMedia);
  }
  var listEl = document.getElementById('item-metadata-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!state.currentItem || !state.currentItem.fileName) {
    listEl.textContent = 'Select a media item.';
    return;
  }

  var currentMediaKey = state.currentItem.key || state.currentItem.fileName;
  var currentRating = getRatingForMediaKey(currentMediaKey);
  var starsRow = document.createElement('div');
  starsRow.className = 'item-metadata-stars-row';
  for (var s = 1; s <= 5; s++) {
    (function (value) {
      var starBtn = document.createElement('button');
      starBtn.type = 'button';
      starBtn.className = 'item-metadata-star-btn' + (value <= currentRating ? ' active' : '');
      starBtn.setAttribute('aria-label', 'Set rating to ' + value + ' stars');
      starBtn.title = 'Set rating to ' + value + ' stars';
      starBtn.textContent = value <= currentRating ? '\u2605' : '\u2606';
      starBtn.onclick = function () {
        setRatingForMediaKey(currentMediaKey, value);
      };
      starsRow.appendChild(starBtn);
    })(s);
  }
  listEl.appendChild(starsRow);

  var row = getMetadataForMedia(state.currentItem.fileName);
  var progress = computeRequirementProgressForMediaKey(currentMediaKey);
  var reviewedProgress = computeReviewedProgressForMediaKey(currentMediaKey);
  var tagMatchProgress = computeTagMatchProgressForMediaKey(currentMediaKey);
  var appendProgressRows = function () {
    appendMetadataProgressRow(listEl, 'Requirement Progress', progress, {
      emptyText: 'No requirement groups with configured terms.',
      completeText: 'All requirement groups completed.',
      missingPrefix: 'Missing requirement groups: '
    });
    appendMetadataProgressRow(listEl, 'Reviewed Progress', reviewedProgress, {
      emptyText: 'No review groups configured.',
      completeText: 'All review groups checked.',
      missingPrefix: 'Unchecked review groups: '
    });
    appendMetadataProgressRow(listEl, 'Tag Match', tagMatchProgress, {
      emptyText: 'No item tags.',
      completeText: 'All item tags are found in the caption.',
      missingPrefix: 'Tags not found in caption: ',
      emptyIsError: true
    });
  };

  if (!row) {
    var unavailable = document.createElement('div');
    unavailable.textContent = 'Metadata unavailable.';
    listEl.appendChild(unavailable);
    appendProgressRows();
    return;
  }
  var fieldOrder = [
    ['resolution', 'Resolution'],
    ['size', 'Size'],
    ['aspect', 'Aspect'],
    ['scene_complexity_label', 'Scene Complexity'],
    ['fps', 'FPS'],
    ['duration', 'Duration'],
    ['frames', 'Frames'],
    ['codec', 'Codec'],
    // ['bitrate', 'Bitrate'],
    // ['color', 'Color'],
  ];
  var hasAny = false;
  for (var i = 0; i < fieldOrder.length; i++) {
    var key = fieldOrder[i][0];
    var label = fieldOrder[i][1];
    var value = row[key];
    if (value === undefined || value === null) continue;
    var text = String(value).trim();
    if (!text || text === '-') continue;
    hasAny = true;
    var itemRow = document.createElement('div');
    itemRow.className = 'item-metadata-row';
    var labelEl = document.createElement('strong');
    labelEl.textContent = label;
    var valueEl = document.createElement('span');
    valueEl.textContent = text;
    if (key === 'aspect' && typeof hasSupportedAspectBucket === 'function' && !hasSupportedAspectBucket(text)) {
      valueEl.classList.add('item-metadata-value-error');
      valueEl.title = 'Aspect ratio is outside supported buckets (square, 4:3, 3:4, 16:9, 9:16).';
    } else if (key === 'scene_complexity_label') {
      var sceneComplexity = (typeof getSceneComplexityFromMetadata === 'function') ? getSceneComplexityFromMetadata(row) : null;
      if (sceneComplexity && sceneComplexity.error) {
        valueEl.classList.add('item-metadata-value-error');
        valueEl.title = String(sceneComplexity.error);
      }
    }
    itemRow.appendChild(labelEl);
    itemRow.appendChild(valueEl);
    listEl.appendChild(itemRow);
  }
  if (!hasAny) {
    var unavailable2 = document.createElement('div');
    unavailable2.textContent = 'Metadata unavailable.';
    listEl.appendChild(unavailable2);
  }
  appendProgressRows();
}

function appendItemPanelSectionTitle(listEl, title) {
  var heading = document.createElement('div');
  heading.className = 'item-panel-section-title';
  heading.textContent = title;
  listEl.appendChild(heading);
}

function appendItemPanelEmptyRow(listEl, text) {
  var empty = document.createElement('div');
  empty.className = 'item-panel-empty';
  empty.textContent = text;
  listEl.appendChild(empty);
}

function buildQaFileFocusList(fileNames) {
  var seen = {};
  var files = [];
  (Array.isArray(fileNames) ? fileNames : []).forEach(function (fileName) {
    var text = String(fileName || '').trim();
    if (!text || seen[text]) return;
    seen[text] = true;
    files.push(text);
  });
  return files;
}

function appendQaFileLinks(containerEl, fileNames, focusFiles, source) {
  var files = buildQaFileFocusList(fileNames);
  if (!files.length) return;
  var focus = buildQaFileFocusList(focusFiles && focusFiles.length ? focusFiles : files);
  var wrap = document.createElement('div');
  wrap.className = 'item-analysis-file-links';
  var labelEl = document.createElement('span');
  labelEl.className = 'item-analysis-file-links-label';
  labelEl.textContent = 'Files:';
  wrap.appendChild(labelEl);

  var maxShown = 4;
  files.slice(0, maxShown).forEach(function (fileName, index) {
    if (index > 0) {
      var separator = document.createElement('span');
      separator.className = 'item-analysis-file-links-separator';
      separator.textContent = ',';
      wrap.appendChild(separator);
    }
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item-analysis-file-link';
    btn.textContent = fileName;
    btn.title = 'Open ' + fileName + (focus.length > 1 ? ' and focus the related files' : '');
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
    });
    btn.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      selectByFileName(fileName, focus, source || 'Quality Assurance');
      
    };
    wrap.appendChild(btn);
  });

  if (files.length > maxShown) {
    var more = document.createElement('span');
    more.className = 'item-analysis-file-links-more';
    more.textContent = ' +' + (files.length - maxShown) + ' more';
    wrap.appendChild(more);
  }

  containerEl.appendChild(wrap);
}

function appendQaTagSuggestions(containerEl, suggestions) {
  var tags = buildQaFileFocusList(suggestions);
  if (!tags.length) return;

  var wrap = document.createElement('div');
  wrap.className = 'item-analysis-tag-suggestions';

  var labelEl = document.createElement('span');
  labelEl.className = 'item-analysis-tag-suggestions-label';
  labelEl.textContent = 'Add:';
  wrap.appendChild(labelEl);

  tags.forEach(function (tag, index) {
    if (index > 0) {
      var separator = document.createElement('span');
      separator.className = 'item-analysis-tag-suggestions-separator';
      separator.textContent = ',';
      wrap.appendChild(separator);
    }

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'phrase-copy-item-btn item-tag-pill-suggested item-analysis-tag-suggestion';
    btn.textContent = tag;
    btn.title = 'Add suggested tag';
    btn.addEventListener('mousedown', function (e) {
      e.preventDefault();
    });
    btn.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof addTagToCurrentMedia === 'function') {
        addTagToCurrentMedia(tag);
      }
    };
    wrap.appendChild(btn);
  });

  containerEl.appendChild(wrap);
}

function appendQaSignalRow(listEl, severity, label, text, isPositive, options) {
  var row = document.createElement('div');
  row.className = 'item-metadata-row' + (isPositive ? '' : ' item-analysis-warning-row');
  var labelEl = document.createElement('strong');
  labelEl.textContent = severity + ' - ' + label;
  var bodyEl = document.createElement('div');
  bodyEl.className = 'item-analysis-signal-body';
  var valueEl = document.createElement('span');
  valueEl.className = isPositive ? 'item-metadata-value-ok' : 'item-metadata-value-error';
  valueEl.textContent = text;
  bodyEl.appendChild(valueEl);
  if (options && options.fileNames && options.fileNames.length) {
    appendQaFileLinks(bodyEl, options.fileNames, options.focusFiles, options.focusSource);
  }
  if (options && options.suggestions && options.suggestions.length) {
    appendQaTagSuggestions(bodyEl, options.suggestions);
  }
  row.appendChild(labelEl);
  row.appendChild(bodyEl);
  listEl.appendChild(row);
}

function normalizeTagsForQa(tags) {
  var out = [];
  var seen = {};
  (Array.isArray(tags) ? tags : []).forEach(function (tag) {
    var clean = normalizeItemTag(tag).toLowerCase();
    if (!clean || seen[clean]) return;
    seen[clean] = true;
    out.push(clean);
  });
  return out;
}

function buildQaTagNeighborRows(mediaKey) {
  var currentTags = normalizeTagsForQa(getTagsForMediaKey(mediaKey));
  var rows = [];
  if (!currentTags.length || !state || !Array.isArray(state.items)) {
    return { currentTags: currentTags, rows: rows };
  }
  state.items.forEach(function (item) {
    if (!item || !item.key || item.key === mediaKey) return;
    var otherTags = normalizeTagsForQa(getTagsForMediaKey(item.key));
    if (!otherTags.length) return;
    var otherLookup = {};
    otherTags.forEach(function (tag) { otherLookup[tag] = true; });
    var shared = currentTags.filter(function (tag) { return !!otherLookup[tag]; });
    if (!shared.length) return;
    var unionLookup = {};
    currentTags.forEach(function (tag) { unionLookup[tag] = true; });
    otherTags.forEach(function (tag) { unionLookup[tag] = true; });
    var unionCount = Object.keys(unionLookup).length;
    rows.push({
      item: item,
      otherTags: otherTags,
      sharedTags: shared,
      sharedCount: shared.length,
      overlapCurrent: shared.length / currentTags.length,
      overlapOther: shared.length / otherTags.length,
      jaccard: unionCount ? (shared.length / unionCount) : 0
    });
  });
  rows.sort(function (a, b) {
    return (
      b.overlapCurrent - a.overlapCurrent ||
      b.sharedCount - a.sharedCount ||
      b.overlapOther - a.overlapOther ||
      a.item.fileName.localeCompare(b.item.fileName)
    );
  });
  return { currentTags: currentTags, rows: rows };
}

function computeQaSimilaritySignal(mediaKey) {
  var summary = buildQaTagNeighborRows(mediaKey);
  var currentTags = summary.currentTags;
  var neighbors = summary.rows;
  if (currentTags.length < 2) return null;
  var strong = neighbors.filter(function (row) {
    return row.sharedCount >= 2 && row.overlapCurrent >= 0.67 && row.overlapOther >= 0.67;
  });
  if (!strong.length) return null;
  var sharedCounts = {};
  strong.forEach(function (row) {
    row.sharedTags.forEach(function (tag) {
      sharedCounts[tag] = (sharedCounts[tag] || 0) + 1;
    });
  });
  var sharedSummary = Object.keys(sharedCounts)
    .sort(function (a, b) { return sharedCounts[b] - sharedCounts[a] || a.localeCompare(b); })
    .slice(0, 4);
  var fileNames = strong.slice(0, 3).map(function (row) { return row.item.fileName; });
  var focusFiles = strong.map(function (row) { return row.item.fileName; });
  return {
    severity: 'Check',
    label: strong.length > 1 ? 'Similar Cluster' : 'Very Similar Item',
    text:
      (strong.length > 1 ? 'Starting to look a lot like ' + strong.length + ' other items.' : 'Very similar tag set found in another item.') +
      ' Shared tags: ' + sharedSummary.join(', ') + '.',
    fileNames: fileNames,
    focusFiles: focusFiles,
    focusSource: 'Quality Assurance'
  };
}

function computeQaMissingTagSignal(mediaKey) {
  var summary = buildQaTagNeighborRows(mediaKey);
  var currentTags = summary.currentTags;
  var neighbors = summary.rows.filter(function (row) {
    return row.sharedCount >= 2 && row.overlapCurrent >= 0.5;
  }).slice(0, 6);
  if (currentTags.length < 2 || neighbors.length < 2) return null;
  var currentLookup = {};
  currentTags.forEach(function (tag) { currentLookup[tag] = true; });
  var counts = {};
  neighbors.forEach(function (row) {
    row.otherTags.forEach(function (tag) {
      if (currentLookup[tag]) return;
      counts[tag] = (counts[tag] || 0) + 1;
    });
  });
  var minSupport = Math.max(2, Math.ceil(neighbors.length * 0.75));
  var suggestions = Object.keys(counts)
    .filter(function (tag) { return counts[tag] >= minSupport; })
    .sort(function (a, b) { return counts[b] - counts[a] || a.localeCompare(b); })
    .slice(0, 4);
  if (!suggestions.length) return null;
  var summaryBits = suggestions.map(function (tag) {
    return tag + ' (' + counts[tag] + '/' + neighbors.length + ')';
  });
  var evidenceFiles = neighbors.slice(0, 4).map(function (row) { return row.item.fileName; });
  var focusFiles = neighbors.map(function (row) { return row.item.fileName; });
  return {
    severity: 'Info',
    label: suggestions.length === 1 ? 'Likely Missing Tag' : 'Likely Missing Tags',
    text: 'Similar items often also include: ' + summaryBits.join(', ') + '.',
    suggestions: suggestions,
    fileNames: evidenceFiles,
    focusFiles: focusFiles,
    focusSource: 'Quality Assurance'
  };
}

function renderItemAnalysisPanel() {
  var listEl = document.getElementById('item-analysis-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!state.currentItem || !state.currentItem.fileName) {
    listEl.textContent = 'Select a media item.';
    return;
  }

  var mediaKey = state.currentItem.key || state.currentItem.fileName;
  var similaritySignal = computeQaSimilaritySignal(mediaKey);
  var missingTagSignal = computeQaMissingTagSignal(mediaKey);
  var currentTags = normalizeTagsForQa(getTagsForMediaKey(mediaKey));

  appendItemPanelSectionTitle(listEl, 'Similarity');
  if (similaritySignal) {
    appendQaSignalRow(
      listEl,
      similaritySignal.severity,
      similaritySignal.label,
      similaritySignal.text,
      false,
      similaritySignal
    );
  } else if (currentTags.length < 2) {
    appendItemPanelEmptyRow(listEl, 'Add at least 2 tags to compare this item against the set.');
  } else {
    appendItemPanelEmptyRow(listEl, 'No strong tag-similarity cluster detected.');
  }

  appendItemPanelSectionTitle(listEl, 'Suggestions');
  if (missingTagSignal) {
    appendQaSignalRow(
      listEl,
      missingTagSignal.severity,
      missingTagSignal.label,
      missingTagSignal.text,
      true,
      missingTagSignal
    );
  } else if (currentTags.length < 2) {
    appendItemPanelEmptyRow(listEl, 'Tag suggestions appear once this item has a clearer tag footprint.');
  } else {
    appendItemPanelEmptyRow(listEl, 'No likely missing tags inferred from similar items.');
  }
}

function saveItemTagsToFolderState(mediaKey) {
  var key = String(mediaKey || (state.currentItem && state.currentItem.key) || '').trim();
  if (!key) return Promise.reject(new Error('Tag save requires a media key.'));
  return saveMediaAnnotationState(key);
}

function shouldLiveSyncEditorToTemplateForMediaKey(mediaKey) {
  return !!(
    state &&
    state.currentItem &&
    state.currentItem.key &&
    state.currentItem.key === mediaKey &&
    !state.currentItem.hasCaption &&
    typeof state.currentItem.primerPreviewText === 'string' &&
    ui &&
    ui.editorEl &&
    !ui.editorEl.readOnly &&
    String(ui.editorEl.value || '') === state.currentItem.primerPreviewText
  );
}

function syncEditorToCurrentTemplatePreview() {
  refreshCurrentPrimerDerivedUi();
}

function refreshTagDrivenPanelsForMediaKey(mediaKey) {
  var key = String(mediaKey || '').trim();
  renderFileList();
  updateBalanceDistributionWheel();
  if (state && state.currentItem && state.currentItem.key === key) {
    syncCaptionAssistTagsForMediaKey(key);
  }
  if (state && state.currentItem && state.currentItem.key === key && typeof renderChecklistPanel === 'function') {
    renderChecklistPanel();
    return;
  }
  renderItemTagsPanel();
  renderItemMetadataPanel();
  renderAnnotateStrip();
}

function updateTagOrderForMediaKey(mediaKey, nextTags) {
  var key = String(mediaKey || '').trim();
  var next = Array.isArray(nextTags) ? nextTags.slice() : [];
  if (!key || !next.length) return false;
  var shouldSyncTemplate = shouldLiveSyncEditorToTemplateForMediaKey(key);
  captionItemTagsByMedia[key] = next;
  saveItemTagsToFolderState(key);
  refreshTagDrivenPanelsForMediaKey(key);
  if (shouldSyncTemplate) {
    refreshCurrentPrimerDerivedUi();
  }
  return true;
}


function swapTagOrderForMediaKey(mediaKey, firstTagText, secondTagText) {
  var key = String(mediaKey || '').trim();
  var firstTarget = normalizeItemTag(firstTagText).toLowerCase();
  var secondTarget = normalizeItemTag(secondTagText).toLowerCase();
  if (!key || !firstTarget || !secondTarget || firstTarget === secondTarget) return false;
  var current = getUnscopedTagsForMediaKey(key);
  if (current.length < 2) return false;
  var firstIdx = -1;
  var secondIdx = -1;
  for (var i = 0; i < current.length; i++) {
    var currentTag = normalizeItemTag(current[i]).toLowerCase();
    if (currentTag === firstTarget && firstIdx < 0) firstIdx = i;
    if (currentTag === secondTarget && secondIdx < 0) secondIdx = i;
  }
  if (firstIdx < 0 || secondIdx < 0 || firstIdx === secondIdx) return false;
  var next = current.slice();
  var temp = next[firstIdx];
  next[firstIdx] = next[secondIdx];
  next[secondIdx] = temp;
  return updateTagOrderForMediaKey(key, next);
}

function addTagToMediaKey(mediaKey, tagText, options) {
  var opts = options || {};
  var key = String(mediaKey || '').trim();
  var tag = normalizeItemTag(tagText);
  if (!key || !tag) return false;
  var shouldSyncTemplate = shouldLiveSyncEditorToTemplateForMediaKey(key);
  if (opts.reviewRequirementLabel) {
    throw new Error('Group annotations must use assignChecklistTagToMediaKey().');
  }
  var current = getUnscopedTagsForMediaKey(key);
  var low = tag.toLowerCase();
  var exists = current.some(function (t) { return String(t).toLowerCase() === low; });
  if (exists) return false;
  if (!opts.skipUndo && typeof recordUndoOperation === 'function') {
    recordUndoOperation({
      type: 'tag',
      mediaKey: key,
      tagText: tag,
      previousValue: false,
      nextValue: true
    });
  }
  current.push(tag);
  captionItemTagsByMedia[key] = current;
  ensureCaptionHelperPhraseInCatalog(tag, !opts.skipSave);
  if (!opts.skipSave) {
    saveItemTagsToFolderState(key);
  }
  if (!opts.skipRefresh) {
    refreshTagDrivenPanelsForMediaKey(key);
  }
  if (shouldSyncTemplate) {
    syncEditorToCurrentTemplatePreview();
  }
  return true;
}

function addTagToCurrentMedia(tagText, options) {
  if (!state.currentItem || !state.currentItem.key) {
    setStatus('Select a media item to add tags.');
    return false;
  }
  var added = addTagToMediaKey(state.currentItem.key, tagText, options);
  if (!added) {
    setStatus('Tag already assigned.');
    return false;
  }
  setStatus('Tag added: ' + normalizeItemTag(tagText));
  return true;
}

function removeTagFromMediaKey(mediaKey, tagText) {
  var key = String(mediaKey || '').trim();
  var target = normalizeItemTag(tagText).toLowerCase();
  if (!key || !target) return false;
  var shouldSyncTemplate = shouldLiveSyncEditorToTemplateForMediaKey(key);
  var current = getUnscopedTagsForMediaKey(key);
  if (!current.length) return false;
  var next = current.filter(function (tag) {
    return normalizeItemTag(tag).toLowerCase() !== target;
  });
  if (next.length === current.length) return false;
  var removedTag = current.find(function (tag) {
    return normalizeItemTag(tag).toLowerCase() === target;
  }) || tagText;
  recordUndoOperation({
    type: 'tag',
    mediaKey: key,
    tagText: normalizeItemTag(removedTag),
    previousValue: true,
    nextValue: false
  });
  if (next.length) captionItemTagsByMedia[key] = next;
  else delete captionItemTagsByMedia[key];
  // Removing an assigned term is a correction and does not invalidate an existing group review.
  saveItemTagsToFolderState(key);
  refreshTagDrivenPanelsForMediaKey(key);
  if (shouldSyncTemplate) {
    syncEditorToCurrentTemplatePreview();
  }
  return true;
}

function consumeUnscopedTagForMediaKey(mediaKey, tagText, options) {
  var opts = options || {};
  var key = String(mediaKey || '').trim();
  var target = normalizeItemTag(tagText).toLowerCase();
  if (!key || !target) return false;
  var current = getUnscopedTagsForMediaKey(key);
  var next = current.filter(function (tag) {
    return normalizeItemTag(tag).toLowerCase() !== target;
  });
  if (next.length === current.length) return false;
  if (next.length) captionItemTagsByMedia[key] = next;
  else delete captionItemTagsByMedia[key];
  if (!opts.skipUndo) {
    recordUndoOperation({
      type: 'tag',
      mediaKey: key,
      tagText: normalizeItemTag(tagText),
      previousValue: true,
      nextValue: false
    });
  }
  if (!opts.skipSave) saveItemTagsToFolderState(key);
  if (!opts.skipRefresh) refreshTagDrivenPanelsForMediaKey(key);
  return true;
}

function removeTagFromCurrentMedia(tagText) {
  if (!state.currentItem || !state.currentItem.key) {
    setStatus('Select a media item to remove tags.');
    return false;
  }
  var removed = removeTagFromMediaKey(state.currentItem.key, tagText);
  if (!removed) {
    setStatus('Tag not found.');
    return false;
  }
  setStatus('Tag removed: ' + normalizeItemTag(tagText));
  renderAnnotateStrip();
  
  return true;
}

function loadItemTagsFromFolderState(folderState) {
  var source = (folderState && typeof folderState.caption_tags_by_media === 'object' && folderState.caption_tags_by_media) || {};
  var next = {};
  Object.keys(source).forEach(function (mediaKey) {
    var list = Array.isArray(source[mediaKey]) ? source[mediaKey] : [];
    var seen = {};
    var clean = [];
    list.forEach(function (raw) {
      var tag = normalizeItemTag(raw);
      if (!tag) return;
      var low = tag.toLowerCase();
      if (seen[low]) return;
      seen[low] = true;
      clean.push(tag);
    });
    if (clean.length) {
      next[mediaKey] = clean;
    }
  });
  captionItemTagsByMedia = next;
  mergeCaptionHelperPhrasesFromTagsMap(captionItemTagsByMedia, false);
  renderItemTagsPanel();
}

function buildUnscopedTagUsageEntries(limit) {
  var counts = {};
  var labels = {};
  (state.items || []).forEach(function (item) {
    if (!item || !item.key) return;
    var seenOnItem = {};
    getUnscopedTagsForMediaKey(item.key).forEach(function (rawTag) {
      var tag = normalizeItemTag(rawTag);
      var key = tag.toLowerCase();
      if (!tag || seenOnItem[key]) return;
      seenOnItem[key] = true;
      labels[key] = labels[key] || tag;
      counts[key] = (counts[key] || 0) + 1;
    });
  });
  return Object.keys(counts)
    .sort(function (a, b) {
      return counts[b] - counts[a] || labels[a].localeCompare(labels[b]);
    })
    .slice(0, Math.max(1, Number(limit) || 10))
    .map(function (key) {
      return { term: labels[key], count: counts[key] };
    });
}

function renderItemTagsPanel() {
  var listEl = document.getElementById('item-tags-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!state.currentItem || !state.currentItem.key) {
    updateTagClipboardUi();
    listEl.textContent = 'Select a media item.';
    return;
  }
  updateTagClipboardUi();
  var key = state.currentItem.key;
  var tags = getTagsForMediaKey(key).slice();
  var unscopedTags = getUnscopedTagsForMediaKey(key);
  var assignmentEntries = getChecklistAssignmentEntriesForMediaKey(key);
  var row = getMetadataForMedia(state.currentItem.fileName);
  var suggestedTags = (typeof getSelectionPoseSuggestedTags === 'function')
    ? getSelectionPoseSuggestedTags(row, tags)
    : [];
  var selectedTagKeys = {};
  tags.forEach(function (tag) {
    var selectedKey = normalizeItemTag(tag).toLowerCase();
    if (selectedKey) selectedTagKeys[selectedKey] = true;
  });
  var suggestedTagKeys = {};
  suggestedTags.forEach(function (tag) {
    var suggestedKey = normalizeItemTag(tag).toLowerCase();
    if (suggestedKey) suggestedTagKeys[suggestedKey] = true;
  });
  var frequentTags = buildUnscopedTagUsageEntries(20).filter(function (entry) {
    var frequentKey = normalizeItemTag(entry.term).toLowerCase();
    return !selectedTagKeys[frequentKey] && !suggestedTagKeys[frequentKey];
  }).slice(0, 10);

  if (assignmentEntries.length || unscopedTags.length) {
    assignmentEntries.forEach(function (entry) {
      var rowEl = document.createElement('div');
      rowEl.className = 'row-inline';

      var tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      tagBtn.className = 'phrase-copy-item-btn';
      var inCaption = checklistGroupTermAppearsInCurrentCaption(entry.requirement, entry.term, key);
      tagBtn.classList.add(inCaption ? 'item-tag-pill-present' : 'item-tag-pill-missing');
      tagBtn.textContent = entry.term + ' · ' + entry.requirement;
      tagBtn.title = inCaption
        ? 'Remove ' + entry.requirement + ' / ' + entry.term + ' from caption'
        : 'Insert ' + entry.requirement + ' / ' + entry.term + ' at cursor';
      tagBtn.onclick = function () {
        toggleCaptionGroupTagAtCursor(entry.requirement, entry.term);
        renderItemTagsPanel();
      };
      tagBtn.oncontextmenu = function (event) {
        event.preventDefault();
        openChecklistTermAffixesModal(entry.requirement, entry.term);
      };

      var rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'stats-phrase-mini-btn';
      rmBtn.textContent = 'x';
      rmBtn.title = 'Remove assignment from ' + entry.requirement;
      rmBtn.onclick = function () {
        unassignChecklistTagFromMediaKey(key, entry.requirement, entry.term);
      };

      rowEl.appendChild(tagBtn);
      rowEl.appendChild(rmBtn);
      listEl.appendChild(rowEl);
    });

    unscopedTags.forEach(function (tag) {
      var rowEl = document.createElement('div');
      rowEl.className = 'row-inline';

      var tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      tagBtn.className = 'phrase-copy-item-btn';
      var inCaption = tagAppearsInCurrentCaption(tag);
      tagBtn.classList.add(inCaption ? 'item-tag-pill-present' : 'item-tag-pill-missing');
      tagBtn.textContent = tag + ' · unscoped';
      tagBtn.title = inCaption ? 'Remove unscoped tag from caption' : 'Insert unscoped tag at cursor';
      tagBtn.onclick = function () {
        toggleCaptionTagAtCursor(tag);
        renderItemTagsPanel();
      };

      var rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'stats-phrase-mini-btn';
      rmBtn.textContent = 'x';
      rmBtn.title = 'Remove unscoped tag';
      rmBtn.onclick = function () {
        removeTagFromMediaKey(key, tag);
      };

      rowEl.appendChild(tagBtn);
      rowEl.appendChild(rmBtn);
      listEl.appendChild(rowEl);
    });
  } else {
    var emptyEl = document.createElement('div');
    emptyEl.textContent = 'No tags.';
    listEl.appendChild(emptyEl);
  }

  if (suggestedTags.length || frequentTags.length) {
    var suggestedHeader = document.createElement('div');
    suggestedHeader.className = 'item-tags-suggested-header';
    suggestedHeader.textContent = 'Suggested';
    listEl.appendChild(suggestedHeader);

    suggestedTags.forEach(function (tag) {
      var suggestionRow = document.createElement('div');
      suggestionRow.className = 'row-inline';

      var suggestionBtn = document.createElement('button');
      suggestionBtn.type = 'button';
      suggestionBtn.className = 'phrase-copy-item-btn item-tag-pill-suggested';
      suggestionBtn.textContent = '+ ' + tag;
      suggestionBtn.title = 'Add suggested tag';
      suggestionBtn.onclick = function () {
        var added = addTagToMediaKey(key, tag);
        if (added) {
          setStatus('Suggested tag added: ' + tag);
        } else {
          setStatus('Tag already assigned.');
        }
      };

      suggestionRow.appendChild(suggestionBtn);
      listEl.appendChild(suggestionRow);
    });

    if (frequentTags.length) {
      var frequentList = document.createElement('div');
      frequentList.className = 'item-tags-frequent-list';
      frequentTags.forEach(function (entry) {
        var frequentRow = document.createElement('div');
        frequentRow.className = 'row-inline';
        var frequentBtn = document.createElement('button');
        frequentBtn.type = 'button';
        frequentBtn.className = 'phrase-copy-item-btn item-tag-pill-suggested';
        frequentBtn.textContent = '+ ' + entry.term;
        frequentBtn.title = 'Add frequently used tag';
        frequentBtn.onclick = function () {
          if (addTagToMediaKey(key, entry.term)) {
            setStatus('Frequently used tag added: ' + entry.term);
            renderItemTagsPanel();
          } else {
            setStatus('Tag already assigned.');
          }
        };
        var frequentMeta = document.createElement('span');
        frequentMeta.className = 'item-tags-frequent-meta';
        frequentMeta.textContent = entry.count + '×';
        frequentRow.appendChild(frequentBtn);
        frequentRow.appendChild(frequentMeta);
        frequentList.appendChild(frequentRow);
      });
      listEl.appendChild(frequentList);
    }
  }
}

// Both the full metadata response and Sight reports identify the exact
// atomic media_metadata.json snapshot. Never replace a newer Sight with an older one.
function isCurrentSightMetadataSnapshot(item, revision) {
  return BigInt(revision) >= BigInt(item.sightEvidenceRevision || '0');
}

function refreshMediaResolutionCache(options) {
  options = options || {};
  function clearMetadataCache() {
    mediaMetadataLoading = false;
    if (Array.isArray(state.items)) {
      state.items.forEach(function (item) {
        if (!item) return;
        var sight = item.metadata && item.metadata.vision_sight;
        item.metadata = state.folder && sight && item.sightEvidenceRevision
          ? {vision_sight: sight} : null;
      });
    }
  }

  if (!state.folder || !Array.isArray(state.items) || !state.items.length) {
    clearMetadataCache();
    return Promise.resolve({ ok: true, folder: state.folder || '', rows: [] });
  }

  var requestFolder = state.folder;
  mediaMetadataLoading = true;
  setStatus('Checking metadata...');
  return new Promise(function (resolve) {
    var xhr = new XMLHttpRequest();
    var metadataUrl = '/fs/media_metadata?folder=' + encodeURIComponent(requestFolder);
    if (options.includeFaceFocus) metadataUrl += '&face_focus=1';
    if (options.includeSelectionPose) metadataUrl += '&selection_pose=1';
    xhr.open('GET', metadataUrl);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (state.folder !== requestFolder || (options.folderLoadSequence && options.folderLoadSequence !== folderLoadSequence)) {
        if (!options.folderLoadSequence || options.folderLoadSequence === folderLoadSequence) {
          mediaMetadataLoading = false;
        }
        resolve({ ok: false, stale: true, folder: requestFolder, rows: [] });
        return;
      }
      if (xhr.status !== 200) {
        mediaMetadataLoading = false;
        clearMetadataCache();
        var error = 'Metadata failed (' + xhr.status + ').';
        try {
          var errorPayload = JSON.parse(xhr.responseText || '{}');
          if (errorPayload && errorPayload.error) error += ' ' + errorPayload.error;
        } catch (_metadataErrorParseFailure) {
          // The HTTP status remains useful when an intermediary returned non-JSON.
        }
        setStatus(error);
        resolve({ ok: false, folder: requestFolder, error: error, rows: [] });
        return;
      }
      try {
        var rows = JSON.parse(xhr.responseText);
        var metadataRevision = xhr.getResponseHeader('X-WebCap-Metadata-Revision') || '0';
        var generatedCount = Number(xhr.getResponseHeader('X-WebCap-Metadata-Generated') || 0);
        var checkedCount = Number(xhr.getResponseHeader('X-WebCap-Metadata-Checked') || 0);
        var pendingCount = Number(xhr.getResponseHeader('X-WebCap-Metadata-Pending') || 0);
        var optionalWarningsHeader = xhr.getResponseHeader('X-WebCap-Optional-Analysis-Warnings') || '';
        var optionalWarnings = [];
        if (optionalWarningsHeader) {
          optionalWarnings = JSON.parse(optionalWarningsHeader);
          (optionalWarnings || []).forEach(function (warning) {
            var message = String(warning || '').trim();
            if (!message || reportedOptionalAnalysisWarnings[message]) return;
            reportedOptionalAnalysisWarnings[message] = true;
            reportConsoleWarning('Optional Analysis', message);
          });
        }
        var metadataByFile = {};
        (rows || []).forEach(function (row) {
          if (!row || !row.file) return;
          metadataByFile[row.file] = row;
        });
        if (Array.isArray(state.items)) {
          state.items.forEach(function (item) {
            if (!item || !item.fileName) return;
            var row = metadataByFile[item.fileName] || null;
            // A full metadata response can arrive after a newer authoritative
            // Sight report. Preserve that publication while applying other analysis.
            if (isCurrentSightMetadataSnapshot(item, metadataRevision)) {
              item.sightEvidenceRevision = metadataRevision;
            } else {
              row = Object.assign({}, row);
              if (item.metadata && item.metadata.vision_sight) row.vision_sight = item.metadata.vision_sight;
              else delete row.vision_sight;
            }
            item.metadata = row;
          });
        }
        mediaMetadataLoading = false;
        var metadataStatus = generatedCount
          ? ('Generated metadata for ' + generatedCount + ' media item' + (generatedCount === 1 ? '' : 's') + '.')
          : ('Metadata is current (' + checkedCount + ' media item' + (checkedCount === 1 ? '' : 's') + ' checked).');
        setStatus(options.successStatus || metadataStatus);
        if (!options.suppressUpdatedEvent) {
          window.dispatchEvent(new CustomEvent('webcap:media-metadata-updated', {
            detail: { folder: requestFolder, rows: rows, folderLoadSequence: options.folderLoadSequence || 0 }
          }));
        }
        if (state.currentItem) {
          setStatus(buildSelectedMediaStatus(state.currentItem));
          renderItemMetadataPanel();
        }
        resolve({
          ok: true,
          folder: requestFolder,
          rows: rows,
          generated: generatedCount,
          checked: checkedCount,
          pending: pendingCount,
          warnings: optionalWarnings.slice()
        });
      } catch (e) {
        mediaMetadataLoading = false;
        clearMetadataCache();
        setStatus('Metadata parse failed.');
        resolve({ ok: false, folder: requestFolder, error: String(e && e.message ? e.message : e), rows: [] });
      }
    };
    xhr.send();
  });
}

window.addTagToCurrentMedia = addTagToCurrentMedia;
window.getUnscopedTagsForMediaKey = getUnscopedTagsForMediaKey;
window.hasUnscopedTagForMediaKey = hasUnscopedTagForMediaKey;
window.hasTagForMediaKey = hasTagForMediaKey;
window.consumeUnscopedTagForMediaKey = consumeUnscopedTagForMediaKey;
window.removeTagFromCurrentMedia = removeTagFromCurrentMedia;
