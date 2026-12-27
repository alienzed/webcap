function getPrimerTemplatePlaceholderItems() {
  var requirements = (
    typeof checklistItems !== 'undefined' &&
    Array.isArray(checklistItems) &&
    checklistItems.length
  )
    ? checklistItems.slice()
    : getDefaultRequirementItems().slice();
  var seen = {};
  var out = [];
  requirements.forEach(function (requirementLabel) {
    var label = String(requirementLabel || '').trim();
    if (!label) return;
    var key = typeof normalizeRequirementPrimerKey === 'function'
      ? normalizeRequirementPrimerKey(label)
      : label.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push({
      label: label,
      key: key,
      placeholder: '{' + key + '}'
    });
  });
  return out;
}

function insertPrimerTemplatePlaceholder(placeholderText) {
  var templateEl = document.getElementById('primer-template');
  if (!templateEl) return false;
  var insertion = String(placeholderText || '');
  if (!insertion) return false;
  var value = String(templateEl.value || '');
  var start = typeof templateEl.selectionStart === 'number' ? templateEl.selectionStart : value.length;
  var end = typeof templateEl.selectionEnd === 'number' ? templateEl.selectionEnd : value.length;
  templateEl.value = value.slice(0, start) + insertion + value.slice(end);
  if (state) state.folderHasSavedPrimerTemplate = true;
  var caret = start + insertion.length;
  templateEl.focus();
  templateEl.setSelectionRange(caret, caret);
  templateEl.dispatchEvent(new Event('input', { bubbles: true }));
  setStatus('Inserted placeholder: ' + insertion);
  return true;
}

function renderPrimerTemplatePlaceholderButtons() {
  var target = document.getElementById('primer-template-placeholders');
  if (!target) return;
  target.innerHTML = '';
  var items = getPrimerTemplatePlaceholderItems();
  if (!items.length) {
    var empty = document.createElement('div');
    empty.className = 'primer-template-placeholder-empty';
    empty.textContent = 'No requirement groups configured.';
    target.appendChild(empty);
    return;
  }
  items.forEach(function (item) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primer-template-placeholder-btn';
    btn.textContent = item.label;
    btn.title = 'Insert placeholder for ' + item.label;
    btn.addEventListener('click', function () {
      insertPrimerTemplatePlaceholder(item.placeholder);
    });
    target.appendChild(btn);
  });
}

function resetPrimerTemplateSectionCollapsed() {
  var sectionEl = document.getElementById('primer-template-section');
  if (sectionEl) {
    sectionEl.open = false;
  }
}

function openPrimerTemplateHelpInPreview() {
  if (typeof renderAdvancedHelpPreview !== 'function') {
    setStatus('Help preview unavailable.');
    return;
  }
  renderAdvancedHelpPreview(
    'Caption Template Help',
    '<p style="margin:0 0 10px 0;">Caption Template builds a starter caption from your tags and provides structure for Caption Assist. Saved Set templates take precedence over the app default.</p>' +
    '<h4 style="margin:12px 0 6px 0;font-size:14px;">How It Works</h4>' +
    '<ul style="margin:0 0 8px 18px;padding:0;">' +
    '<li style="margin:0 0 6px 0;">Write placeholders like <code>{position}</code>, <code>{lighting}</code>, and <code>{viewpoint}</code>.</li>' +
    '<li style="margin:0 0 6px 0;">Use the live group placeholder buttons under the template to insert the current requirement keys without typing them manually.</li>' +
    '<li style="margin:0 0 6px 0;">If a placeholder has no matching value, it disappears cleanly.</li>' +
    '<li style="margin:0 0 6px 0;">The built-in starter includes custom groups among the subject details. Use Template Assist to refine their placement from the group names and vocabulary, then review and accept the result.</li>' +
    '<li style="margin:0 0 6px 0;">Keep optional wording inside its placeholder: <code>{lighting| lighting.}</code> disappears entirely when lighting is absent.</li>' +
    '<li style="margin:0 0 6px 0;">Punctuation inside braces stays attached to the value, for example <code>{surface, }</code> becomes <code>wood floor, </code> only when a surface value exists.</li>' +
    '</ul>' +
    '<h4 style="margin:12px 0 6px 0;font-size:14px;">Default Template</h4>' +
    '<pre style="margin:0 0 8px 0;padding:10px;border-radius:6px;background:#f8fafc;overflow:auto;"><code>' + escapeHtml(getDefaultPrimerTemplate()) + '</code></pre>' +
    '<h4 style="margin:12px 0 6px 0;font-size:14px;">Example</h4>' +
    '<p style="margin:0 0 6px 0;">If the current item resolves to <code>standing</code>, <code>studio</code>, <code>smiling</code>, <code>soft</code>, and <code>front</code>, the result becomes:</p>' +
    '<p style="margin:0;"><code>standing studio, smiling,\nsoft lighting, front view.</code></p>'
  );
}

function statsGetPrimerOptionsFromDom() {
  var templateEl = document.getElementById('primer-template');
  return {
    template: templateEl ? templateEl.value : '',
    referenceCaptions: normalizePrimerReferenceCaptions(state.primerReferenceCaptions),
    mappings: []
  };
}

var primerResetUndoState = null; // { mediaKey, text }
var captionAssistPendingJobId = '';
var captionAssistApplyPending = false;
var captionAssistCandidate = null; // { mediaKey, text, missingGroups, omittedAssignments }
var captionAssistSavedCandidatesByMedia = {};
var captionAssistDraftSave = debounceCreate(350);

function persistCaptionAssistCandidate(candidate, defer) {
  if (!candidate || !candidate.mediaKey || !state.folderStateWritable) return;
  var key = candidate.mediaKey;
  var item = (state.items || []).find(function (row) { return row && row.key === key; });
  if (!item) return;
  var saved = {
    text: String(candidate.text || ''),
    annotationsAtGeneration: String(candidate.annotationsAtGeneration || ''),
    sourceCaption: String(candidate.sourceCaption === undefined ? item.caption || '' : candidate.sourceCaption),
    model: String(candidate.model || ''),
    sightFingerprint: String(candidate.sightFingerprint || ''),
    guidanceAtGeneration: String(candidate.guidanceAtGeneration || '')
  };
  if (JSON.stringify(captionAssistSavedCandidatesByMedia[key]) === JSON.stringify(saved)) return;
  captionAssistSavedCandidatesByMedia[key] = saved;
  if (defer) {
    var folder = String(state.folder || '');
    captionAssistDraftSave(function () {
      if (String(state.folder || '') === folder) saveFolderStateForCurrentRoot();
    });
  } else {
    saveFolderStateForCurrentRoot();
  }
}

function forgetCaptionAssistCandidate(mediaKey) {
  if (!Object.prototype.hasOwnProperty.call(captionAssistSavedCandidatesByMedia, mediaKey)) return;
  delete captionAssistSavedCandidatesByMedia[mediaKey];
  saveFolderStateForCurrentRoot();
}

function restoreCaptionAssistCandidate(mediaItem) {
  var saved = mediaItem && captionAssistSavedCandidatesByMedia[mediaItem.key];
  if (!saved) return false;
  var request = buildCaptionAssistRequest(mediaItem);
  captionAssistCandidate = {
    mediaKey: mediaItem.key,
    text: saved.text,
    annotationsAtGeneration: saved.annotationsAtGeneration,
    sourceCaption: saved.sourceCaption,
    model: saved.model,
    sightFingerprint: saved.sightFingerprint || '',
    guidanceAtGeneration: saved.guidanceAtGeneration || '',
    restoredFromSaved: true,
    missingGroups: getCaptionAssistMissingGroups(mediaItem.key),
    omittedAssignments: getCaptionAssistOmittedAssignments(mediaItem.key, saved.text, request.assignments, request.tags),
    omittedCorrections: getCaptionAssistOmittedCorrections(mediaItem.key, saved.text, request.assignments, request.tags)
  };
  syncCaptionAssistCandidateUi();
  var changed = saved.annotationsAtGeneration !== JSON.stringify([request.assignments, request.tags]) ||
    saved.sourceCaption !== String(mediaItem.caption || '') ||
    (saved.guidanceAtGeneration || '') !== captionAssistGuidanceSignature(request) ||
    (saved.model && saved.model !== String(request.model || '')) ||
    (saved.sightFingerprint && saved.sightFingerprint !== captionAssistSightFingerprint(request.openSight));
  setStatus(changed ? 'Saved caption candidate restored; inputs changed. Refresh Caption if needed.' : 'Saved caption candidate restored.');
  if (!changed) maybeRunCaptionAssistEnrichment();
  return true;
}
var captionAssistPresentationMediaKey = '';

function isCaptionAssistRunning() {
  return !!captionAssistPendingJobId;
}

function isCaptionAssistPresentationOpenFor(mediaKey) {
  var key = String(mediaKey || '').trim();
  return !!(key && captionAssistPresentationMediaKey === key);
}

function closeCaptionAssistPresentation() {
  captionAssistPresentationMediaKey = '';
}

function clearCaptionAssistCandidate() {
  cancelCaptionAssistEnrichment();
  captionAssistCandidate = null;
  cancelCurrentCaptionVision();
  clearCaptionVisionResult();
  syncCaptionAssistCandidateUi();
}

function useCaptionAssistCandidate() {
  if (captionAssistApplyPending) return Promise.resolve(false);
  var mediaItem = getPrimerResetCurrentMediaItem();
  if (!mediaItem || !captionAssistCandidate || captionAssistCandidate.mediaKey !== mediaItem.key) {
    setStatus('No AI caption candidate is available for this item.');
    syncCaptionAssistCandidateUi();
    return Promise.resolve(false);
  }

  cancelCaptionAssistEnrichment();
  var nextCaption = String(captionAssistCandidate.text || '');
  var folder = String(state.folder || '');
  var focused = isFocusedCaptionOpen();
  var qaReview = isFocusedQaReviewMode();
  var unchanged = nextCaption === String(mediaItem.caption || '');
  var priorQaFindings = qaReview ? qaFocusReviewFindings(mediaItem.key).slice() : [];
  var captionSaved = unchanged;
  cancelEditorAutosaveForCaption(folder, mediaItem.fileName);
  captionAssistApplyPending = true;
  syncCaptionAssistCandidateUi();

  // Save the accepted caption and its annotations before advancing.
  // QA Focus Review retains its own resolution flow.
  return (focused ? cancelCurrentCaptionVision() : Promise.resolve()).then(function () {
    if (unchanged) return true;
    return saveCaptionDirect(folder, mediaItem.fileName, nextCaption, mediaItem.key, {
      skipRenderFileList: true
    }).then(function () {
      captionSaved = true;
      return true;
    });
  }).then(function () {
    if (qaReview) return true;
    if (folder !== String(state.folder || '') || !state.currentItem || state.currentItem.key !== mediaItem.key) {
      throw new Error('The selected Set or item changed during Caption Assist acceptance.');
    }
    return saveMediaAnnotationState(mediaItem.key).then(function (ok) {
      if (!ok) throw new Error('Could not persist the accepted caption annotations.');
      if (folder !== String(state.folder || '') || !state.currentItem || state.currentItem.key !== mediaItem.key) {
        throw new Error('The selected Set or item changed during Caption Assist acceptance.');
      }
      return true;
    });
  }).then(function () {
    captionAssistCandidate = null;
    forgetCaptionAssistCandidate(mediaItem.key);
    // Applied drafts must not reappear from a same-caption prepared result.
    if (typeof forgetPreparedCaption === 'function') forgetPreparedCaption(folder,mediaItem.fileName);
    if (!focused) {
      // Standalone Apply saves the caption, consistently with Focus Caption.
      closeCaptionAssistPresentation();
      applyEditorTextAndTriggerInput(nextCaption);
      syncCaptionAssistCandidateUi();
      renderFileList();
      ui.editorEl.focus();
      setStatus('Caption saved.');
      return true;
    }
    syncCaptionAssistCandidateUi();
    ui.editorEl.value = nextCaption;
    setStatus(unchanged ? 'Caption accepted.' : 'Caption saved.');
    if (qaReview) {
      if (qaFocusReviewRefreshAfterApply(mediaItem.key, priorQaFindings)) {
        return presentFocusedReviewCandidate(mediaItem).then(function () {
          setStatus('Caption saved. Additional QA corrections remain on this item.');
          return true;
        });
      }
      return resolveFocusedQaReviewItem('applied');
    }
    // Refresh the list while Focus Caption still owns selection, then advance.
    renderFileList();
    return advanceFocusedCaption();
  }).catch(function (err) {
    reportConsoleError('Caption Assist · Apply Caption', err);
    setStatus((captionSaved ? 'Caption saved, but acceptance could not finish: ' :
      'Could not save AI caption candidate: ') + String(err && err.message ? err.message : err));
    return false;
  }).finally(function () {
    captionAssistApplyPending = false;
    syncCaptionAssistCandidateUi();
  });
}
function cancelCaptionAssistGeneration() {
  if (isFocusedCaptionOpen()) return cancelFocusedCaptionCurrentRequest();

  var pendingJobId = String(captionAssistPendingJobId || '');
  var wasRunning = !!pendingJobId;
  if (pendingJobId === 'prefetch') cancelCaptionPreparationLookup();
  closeCaptionAssistPresentation();
  captionAssistPendingJobId = '';
  captionAssistCandidate = null;
  updatePrimerCaptionResetUi();

  return cancelCurrentCaptionVision().then(function () {
    clearCaptionVisionResult();
    if (!pendingJobId || pendingJobId === 'submitting' || pendingJobId === 'prefetch') return false;
    return cancelCaptionAssistJob(pendingJobId).catch(function (err) {
      reportConsoleWarning(
        'Caption Assist',
        'Could not cancel active Caption Assist job: ' + String(err && err.message ? err.message : err)
      );
      return false;
    });
  }).then(function () {
    syncCaptionAssistCandidateUi();
    if (wasRunning) setStatus('Caption Assist generation cancelled.');
    return wasRunning;
  });
}

function dismissCaptionAssistCandidate() {
  if (captionAssistCandidate) persistCaptionAssistCandidate(captionAssistCandidate, false);
  if (isFocusedCaptionOpen()) {
    if (!stopFocusedCaption('Focus Caption ended.')) return Promise.resolve(false);
    renderFileList();
    return Promise.resolve(true);
  }
  if (isCaptionAssistRunning()) return cancelCaptionAssistGeneration();
  closeCaptionAssistPresentation();
  clearCaptionAssistCandidate();
  setStatus('AI caption candidate dismissed.');
  return Promise.resolve(true);
}

var primerTemplateTask = null;
var primerTemplateTaskSequence = 0;
var primerTemplateModeRegistered = false;

// The existing template field remains the single saved template owner.
function setPrimerTemplateFromDashboard(value, referenceCaptions, alreadySaved) {
  if (Array.isArray(referenceCaptions)) state.primerReferenceCaptions = normalizePrimerReferenceCaptions(referenceCaptions);
  var field = document.getElementById('primer-template');
  field.value = String(value || '');
  if (alreadySaved) {
    state.folderHasSavedPrimerTemplate = true;
    refreshPrimerPreviewForCurrentItem();
    if (typeof updatePrimerCaptionResetUi === 'function') updatePrimerCaptionResetUi();
  } else {
    field.dispatchEvent(new Event('input', {bubbles: true}));
  }
}

function wireStatsPrimerAutoSave() {
  wirePrimerTemplateAssistUi();
  var statsFields = [
    document.getElementById('stats-required-phrase'),
    document.getElementById('primer-template')
  ];
  statsFields.forEach(function (el) {
    if (el && !el.__autoSaveBound) {
      el.__autoSaveBound = true;
      el.addEventListener('input', function () {
        if (state && el.id === 'primer-template') {
          state.folderHasSavedPrimerTemplate = true;
        }
        refreshPrimerPreviewForCurrentItem();
        scheduleFolderStateSnapshotSave();
        if (typeof updatePrimerCaptionResetUi === 'function') {
          updatePrimerCaptionResetUi();
        }
      });
    }
  });
}

function getPrimerResetCurrentMediaItem() {
  if (!state || !state.currentItem || !state.currentItem.fileName || !state.currentItem.key) return null;
  return state.currentItem;
}

var captionApplyConfirmation = null;

function syncCaptionApplyConfirmationUi() {
  var applyCaptionBtn = ui && ui.editorApplyPrimerBtn ? ui.editorApplyPrimerBtn : null;
  if (!applyCaptionBtn) return;
  var mediaItem = getPrimerResetCurrentMediaItem();
  var editorText = String((ui && ui.editorEl && ui.editorEl.value) || '');
  var confirmation = captionApplyConfirmation;
  if (!confirmation || !mediaItem || confirmation.mediaKey !== mediaItem.key || confirmation.text !== editorText) {
    captionApplyConfirmation = null;
    applyCaptionBtn.classList.remove('is-caption-apply-saving', 'is-caption-apply-saved', 'is-caption-apply-autosaved');
    applyCaptionBtn.disabled = false;
    applyCaptionBtn.textContent = 'Apply';
    applyCaptionBtn.title = 'Write the current caption to disk. Shift+click to apply it and go to the next captionless item.';
    return;
  }
  var isSaving = confirmation.state === 'saving';
  var isAutoSaved = confirmation.state === 'autosaved';
  applyCaptionBtn.classList.toggle('is-caption-apply-saving', isSaving);
  applyCaptionBtn.classList.toggle('is-caption-apply-saved', !isSaving && !isAutoSaved);
  applyCaptionBtn.classList.toggle('is-caption-apply-autosaved', isAutoSaved);
  applyCaptionBtn.disabled = isSaving;
  applyCaptionBtn.textContent = isSaving ? 'Saving…' : (confirmation.state === 'unchanged' ? 'Already saved' : (isAutoSaved ? 'Apply' : 'Saved ✓'));
  applyCaptionBtn.title = isSaving
    ? 'Saving current caption.'
    : (confirmation.state === 'unchanged'
      ? 'This caption is already saved.'
      : (isAutoSaved ? 'Caption saved automatically. Type to make further changes.' : 'Caption saved. Type to make further changes.'));
}

function setCaptionApplyConfirmation(mediaKey, text, confirmationState) {
  captionApplyConfirmation = {
    mediaKey: String(mediaKey || ''),
    text: String(text || ''),
    state: confirmationState || 'saved'
  };
  syncCaptionApplyConfirmationUi();
}

function clearCaptionApplyConfirmation() {
  if (!captionApplyConfirmation) return;
  captionApplyConfirmation = null;
  syncCaptionApplyConfirmationUi();
}

function markCaptionAssistGroupNotApplicable(mediaKey, requirementLabel) {
  var key = String(mediaKey || '').trim();
  var label = String(requirementLabel || '').trim();
  if (!key || !label) return false;
  setChecklistRequirementCheckedForMediaKey(key, label, true);
  if (captionAssistCandidate && captionAssistCandidate.mediaKey === key) {
    captionAssistCandidate.missingGroups = getCaptionAssistMissingGroups(key);
  }
  syncCaptionAssistCandidateUi();
  setStatus('Marked ' + label + ' N/A.');
  return true;
}

function renderCaptionAssistMissingGroups(container, mediaKey, missingGroups) {
  var groups = Array.isArray(missingGroups) ? missingGroups : [];
  container.innerHTML = '';
  container.classList.toggle('hidden', !groups.length);
  if (!groups.length) return;

  var label = document.createElement('span');
  label.className = 'caption-assist-missing-label';
  label.textContent = 'Still unreviewed:';
  container.appendChild(label);

  var list = document.createElement('span');
  list.className = 'caption-assist-missing-groups';
  groups.forEach(function (group) {
    var item = document.createElement('span');
    item.className = 'caption-assist-missing-group';

    var name = document.createElement('span');
    name.className = 'caption-assist-missing-group-name';
    name.textContent = group;
    item.appendChild(name);

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn caption-assist-na-btn';
    button.textContent = 'N/A';
    button.title = 'Mark ' + group + ' reviewed with no applicable tag';
    button.setAttribute('aria-label', 'Mark ' + group + ' not applicable');
    button.addEventListener('click', function () {
      markCaptionAssistGroupNotApplicable(mediaKey, group);
    });
    item.appendChild(button);
    list.appendChild(item);
  });
  container.appendChild(list);
}

function getFocusedCaptionCandidateSelectionOffsets(textEl) {
  var text = String(textEl && textEl.textContent || '');
  var selection = window.getSelection();
  if (!textEl || !selection || !selection.rangeCount) return { start: text.length, end: text.length };
  var range = selection.getRangeAt(0);
  if (!textEl.contains(range.startContainer) || !textEl.contains(range.endContainer)) {
    return { start: text.length, end: text.length };
  }
  var before = document.createRange();
  before.selectNodeContents(textEl);
  before.setEnd(range.startContainer, range.startOffset);
  var through = document.createRange();
  through.selectNodeContents(textEl);
  through.setEnd(range.endContainer, range.endOffset);
  return { start: before.toString().length, end: through.toString().length };
}

function setFocusedCaptionCandidateCaretOffset(textEl, offset) {
  var target = Math.max(0, Number(offset) || 0);
  var walker = document.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
  var node;
  while ((node = walker.nextNode())) {
    var length = node.nodeValue.length;
    if (target <= length) {
      var range = document.createRange();
      range.setStart(node, target);
      range.collapse(true);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    target -= length;
  }
  textEl.focus();
}

function insertFocusedCaptionVisionPhrase(phrase) {
  if (!captionAssistCandidate || !state.currentItem) return false;
  if (captionAssistCandidate.mediaKey !== state.currentItem.key) return false;
  var textEl = document.getElementById('editor-caption-candidate-text');
  var value = String(phrase || '').trim();
  if (!textEl || !value) return false;

  var current = String(textEl.textContent || captionAssistCandidate.text || '');
  var offsets = getFocusedCaptionCandidateSelectionOffsets(textEl);
  var start = Math.max(0, Math.min(current.length, offsets.start));
  var end = Math.max(start, Math.min(current.length, offsets.end));
  var left = current.slice(0, start);
  var right = current.slice(end);
  var prefix = left && !/[\s([{"'/-]$/.test(left) ? ' ' : '';
  var suffix = right && !/^[\s.,;:!?)}\]"'/-]/.test(right) ? ' ' : '';
  var inserted = prefix + value + suffix;
  var next = left + inserted + right;

  captionAssistCandidate.text = next;
  resetFocusedCaptionUseArm();

  var liveRequest = buildCaptionAssistRequest(state.currentItem);
  captionAssistCandidate.omittedAssignments = getCaptionAssistOmittedAssignments(
    captionAssistCandidate.mediaKey,
    captionAssistCandidate.text,
    liveRequest.assignments,
    liveRequest.tags
  );
  captionAssistCandidate.omittedCorrections = getCaptionAssistOmittedCorrections(
    captionAssistCandidate.mediaKey,
    captionAssistCandidate.text,
    liveRequest.assignments,
    liveRequest.tags
  );
  cancelCurrentCaptionVision();
  clearCaptionVisionResult();

  focusedCaptionVisionPhrases.phrases = focusedCaptionVisionPhrases.phrases.filter(function (extra) {
    return String(extra || '').trim().toLowerCase() !== value.toLowerCase();
  });

  textEl.textContent = next;
  textEl.focus();
  setFocusedCaptionCandidateCaretOffset(textEl, left.length + inserted.length);
  syncCaptionAssistCandidateUi();
  setStatus('Inserted Vision extra.');
  return true;
}


function getCaptionAssistTagSuggestions(mediaItem) {
  var mediaKey = mediaItem.key;
  var metadata = mediaItem.metadata || {};
  var open = metadata.vision_sight || {};
  var suggestions = [];
  var seen = {};
  var assigned = {};
  getTagsForMediaKey(mediaKey).forEach(function (tag) {
    assigned[normalizeChecklistTerm(tag).toLowerCase()] = true;
  });
  getChecklistAssignmentEntriesForMediaKey(mediaKey).forEach(function (entry) {
    assigned[normalizeChecklistTerm(entry.term).toLowerCase()] = true;
  });
  function existingGroup(rawGroup) {
    var name = String(rawGroup || '').trim().toLowerCase();
    return (checklistItems || []).find(function (group) {
      return String(group || '').toLowerCase() === name;
    }) || '';
  }
  function offer(rawGroup, rawTerm, rank, explicitGroup) {
    var group = existingGroup(rawGroup);
    if (explicitGroup && !group) return;
    var term = normalizeChecklistTerm(rawTerm);
    if (!term) return;
    var lower = term.toLowerCase();
    if (assigned[lower] || seen[lower]) return;
    var known = !!group && getChecklistKeywordTermsForRequirement(group).some(function (value) {
      return normalizeChecklistTerm(value).toLowerCase() === lower;
    });
    seen[lower] = true;
    suggestions.push({ group: group, term: term, isNew: !!group && !known, rank: rank + (known ? 0 : 1) });
  }
  // Group-aware candidates are grounded in the same cached Sight. Keep existing
  // unscoped detail suggestions below for backward-compatible coverage.
  (Array.isArray(checklistItems) ? checklistItems : []).forEach(function (group) {
    getSightGroupSuggestionRows(mediaItem, group).forEach(function (row) {
      var term = normalizeChecklistTerm(row.term);
      var lower = term.toLowerCase();
      if (!term || assigned[lower] || seen[lower]) return;
      seen[lower] = true;
      suggestions.push({
        group: group, term: term, kind: row.kind,
        isNew: row.kind === 'phrase', source: row.source,
        rank: row.kind === 'tag' ? 2 : 5
      });
    });
  });
  var inventory = open.inventory || {};
  var extras = (Array.isArray(inventory.details) ? inventory.details : []).slice();
  (Array.isArray(inventory.things) ? inventory.things : []).forEach(function (thing) {
    if (!thing || !thing.name) return;
    extras.push(thing.name);
    (Array.isArray(thing.qualities) ? thing.qualities : []).forEach(function (quality) {
      extras.push(String(quality || '') + ' ' + thing.name);
    });
  });
  extras.forEach(function (raw) {
    var term = normalizeChecklistTerm(raw);
    if (!term || assigned[term.toLowerCase()] || seen[term.toLowerCase()]) return;
    var groups = getChecklistRequirementsForTag(term);
    // Open Sight does not identify a group: never guess across several groups.
    if (groups.length === 1) offer(groups[0], term, 4, false);
    else if (!groups.length) offer('', term, 6, false);
  });
  return suggestions.sort(function (a, b) { return a.rank - b.rank; });
}

// Tag changes from the sidebar and Group controls reuse the current draft.
// Reconcile and QA tag actions are derived UI, never a reason to rerun a model.
function syncCaptionAssistTagsForMediaKey(mediaKey) {
  var item = state && state.currentItem;
  if (!captionAssistCandidate || !item || item.key !== mediaKey ||
      captionAssistCandidate.mediaKey !== mediaKey) return;
  var request = buildCaptionAssistRequest(item);
  captionAssistCandidate.omittedAssignments = getCaptionAssistOmittedAssignments(
    mediaKey, captionAssistCandidate.text, request.assignments, request.tags
  );
  captionAssistCandidate.omittedCorrections = getCaptionAssistOmittedCorrections(
    mediaKey, captionAssistCandidate.text, request.assignments, request.tags
  );
  syncCaptionAssistCandidateUi();
}

function refreshCaptionAssistAfterTagMutation(mediaKey, message) {
  var item = state && state.currentItem;
  if (!captionAssistCandidate || !item || item.key !== mediaKey ||
      captionAssistCandidate.mediaKey !== mediaKey) return;
  var request = buildCaptionAssistRequest(item);
  captionAssistCandidate.omittedAssignments = getCaptionAssistOmittedAssignments(
    mediaKey, captionAssistCandidate.text, request.assignments, request.tags
  );
  captionAssistCandidate.omittedCorrections = getCaptionAssistOmittedCorrections(
    mediaKey, captionAssistCandidate.text, request.assignments, request.tags
  );
  resetFocusedCaptionUseArm();
  cancelCurrentCaptionVision();
  clearCaptionVisionResult();
  syncCaptionAssistCandidateUi();
  setStatus(message);
}

function acceptCaptionAssistTagSuggestion(mediaKey, suggestion) {
  if (!captionAssistCandidate || !state.currentItem || state.currentItem.key !== mediaKey ||
      captionAssistCandidate.mediaKey !== mediaKey) return false;
  var group = String(suggestion.group || '');
  var term = normalizeChecklistTerm(suggestion.term);
  if (group) {
    // Vocabulary + item assignment share the normal annotation save path.
    var added = mergeChecklistKeywordTermsForRequirement(group, [term], { skipRefresh: true });
    if (!assignChecklistTagToMediaKey(mediaKey, group, term)) {
      throw new Error('Caption Assist could not assign ' + term + ' to ' + group);
    }
    if (added.length) {
      // The assignment writer saves only per-item annotations. Persist the
      // newly added group vocabulary in folder state as a separate queued write.
      saveChecklistToFolderState();
      refreshCurrentPrimerDerivedUi();
    }
  } else if (!addTagToMediaKey(mediaKey, term)) {
    throw new Error('Caption Assist could not add unscoped tag: ' + term);
  }
  refreshCaptionAssistAfterTagMutation(mediaKey, 'Tag added: ' + (group ? group + ' / ' : '') + term);
  return true;
}

function removeCaptionAssistAssignedTag(mediaKey, group, term) {
  if (!captionAssistCandidate || !state.currentItem || state.currentItem.key !== mediaKey ||
      captionAssistCandidate.mediaKey !== mediaKey) return false;
  var removed = group
    ? unassignChecklistTagFromMediaKey(mediaKey, group, term)
    : removeTagFromMediaKey(mediaKey, term);
  if (!removed) throw new Error('Caption Assist could not remove tag: ' + term);
  refreshCaptionAssistAfterTagMutation(mediaKey, 'Tag removed: ' + (group ? group + ' / ' : '') + term);
  return true;
}

function syncFocusedCaptionVisionPhrasesUi() {
  var row = document.getElementById('editor-caption-vision-phrases');
  var trigger = document.getElementById('editor-caption-vision-phrases-btn');
  if (!row || !trigger) throw new Error('Caption Assist Sight tag controls are missing.');
  var previousScrollTop = row.scrollTop;
  var previousSightSuggestions = row.querySelector('details[data-sight-suggestions]');
  var sightSuggestionsOpen = !!(previousSightSuggestions && previousSightSuggestions.open);
  row.innerHTML = '';
  trigger.classList.add('hidden');
  trigger.disabled = true;
  if (!captionAssistCandidate || !state.currentItem ||
      captionAssistCandidate.mediaKey !== state.currentItem.key) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  var item = state.currentItem;
  var mediaKey = item.key;
  var qaActions = isFocusedQaReviewMode() ? qaFocusReviewTagActions(mediaKey, captionAssistCandidate.text) : [];
  // Saved Sight is optional and initially collapsed. Do not search every
  // Group vocabulary and build hundreds of buttons just to open Caption Assist.
  var sightMetadata = (item.metadata && item.metadata.vision_sight) ||
    (getMetadataForMedia(item.fileName) || {}).vision_sight;
  var hasSight = !!(sightMetadata && sightMetadata.inventory);
  var suggestions = sightSuggestionsOpen ? getCaptionAssistTagSuggestions(item) : [];
  var seen = Object.create(null);
  var combined = [];
  function addSuggestion(suggestion, action) {
    var term = String(suggestion.term || '');
    var group = String(suggestion.group || '');
    var kind = action || 'add';
    var id = [kind.toLowerCase(), group.toLowerCase(), term.toLowerCase()].join('\\u0000');
    if (!term || seen[id]) return;
    seen[id] = true;
    combined.push({ suggestion: suggestion, action: kind });
  }
  qaActions.forEach(function (action) {
    addSuggestion({ term: action.term, group: action.group }, action.action);
  });
  var qaCount = combined.length;
  suggestions.forEach(function (suggestion) { addSuggestion(suggestion, 'add'); });
  function makeSuggestion(entry) {
    var suggestion = entry.suggestion;
    var removing = entry.action === 'remove';
    var pair = document.createElement('span');
    pair.className = 'caption-assist-suggestion-chip';
    var tagButton = document.createElement('button');
    tagButton.type = 'button';
    tagButton.className = 'caption-assist-suggestion-tag';
    var phraseOnly = !removing && suggestion.kind === 'phrase';
    tagButton.textContent = phraseOnly ? suggestion.term :
      (removing ? '− ' : '+ ') + suggestion.term;
    tagButton.title = phraseOnly
      ? 'Insert saved Sight phrase into the draft; saved only with Apply'
      : (removing ? 'Remove' : 'Add') + ' tag · ' + (suggestion.group || 'Other') +
        (suggestion.isNew ? ' · new vocabulary' : '') + ' · saves immediately';
    tagButton.setAttribute('aria-label', tagButton.title);
    tagButton.addEventListener('pointerdown', function (event) {
      if (phraseOnly) event.preventDefault();
    });
    tagButton.addEventListener('click', function () {
      if (removing) removeCaptionAssistAssignedTag(mediaKey, suggestion.group, suggestion.term);
      else if (phraseOnly) insertFocusedCaptionVisionPhrase(suggestion.term);
      else acceptCaptionAssistTagSuggestion(mediaKey, suggestion);
    });
    pair.appendChild(tagButton);
    if (!removing) {
      var insertButton = document.createElement('button');
      insertButton.type = 'button';
      insertButton.className = 'caption-assist-suggestion-insert';
      insertButton.textContent = phraseOnly ? '+ Tag' : 'Insert';
      insertButton.title = phraseOnly
        ? 'Explicitly add this phrase to Group vocabulary and assign it'
        : 'Insert into the draft; saved with Apply, does not assign a tag';
      insertButton.addEventListener('pointerdown', function (event) { event.preventDefault(); });
      insertButton.addEventListener('click', function () {
        if (phraseOnly) acceptCaptionAssistTagSuggestion(mediaKey, suggestion);
        else insertFocusedCaptionVisionPhrase(suggestion.term);
      });
      pair.appendChild(insertButton);
    }
    return pair;
  }
  if (qaCount) {
    var qaHeading = document.createElement('div');
    qaHeading.className = 'caption-vision-sight-label';
    qaHeading.textContent = 'QA tag actions (' + qaCount + ')';
    row.appendChild(qaHeading);
    var qaChoices = document.createElement('div');
    qaChoices.className = 'caption-assist-suggestion-grid caption-assist-qa-suggestions';
    combined.slice(0, qaCount).forEach(function (entry) { qaChoices.appendChild(makeSuggestion(entry)); });
    row.appendChild(qaChoices);
  }
  if (hasSight || combined.length > qaCount) {
    var sightDetails = document.createElement('details');
    sightDetails.className = 'caption-assist-sight-suggestions';
    sightDetails.setAttribute('data-sight-suggestions', 'true');
    sightDetails.open = sightSuggestionsOpen;
    var sightSummary = document.createElement('summary');
    sightSummary.textContent = 'Saved Sight suggestions' +
      (sightSuggestionsOpen ? ' (' + (combined.length - qaCount) + ')' : '');
    sightSummary.title = 'Optional observations from saved Open Sight; verify before adding';
    sightDetails.appendChild(sightSummary);
    var sightChoices = document.createElement('div');
    sightChoices.className = 'caption-assist-suggestion-grid';
    function populateSightSuggestions() {
      if (!sightDetails.open || sightChoices.dataset.populated) return;
      if (!state.currentItem || state.currentItem.key !== mediaKey ||
          !captionAssistCandidate || captionAssistCandidate.mediaKey !== mediaKey) return;
      getCaptionAssistTagSuggestions(state.currentItem).forEach(function (suggestion) {
        addSuggestion(suggestion, 'add');
      });
      var entries = combined.slice(qaCount);
      entries.forEach(function (entry) { sightChoices.appendChild(makeSuggestion(entry)); });
      if (!entries.length) {
        var emptySight = document.createElement('div');
        emptySight.className = 'small';
        emptySight.textContent = 'No saved Sight suggestions for this item.';
        sightChoices.appendChild(emptySight);
      }
      sightSummary.textContent = 'Saved Sight suggestions (' + entries.length + ')';
      sightChoices.dataset.populated = 'true';
    }
    if (sightSuggestionsOpen) {
      combined.slice(qaCount).forEach(function (entry) { sightChoices.appendChild(makeSuggestion(entry)); });
      sightChoices.dataset.populated = 'true';
    } else {
      sightDetails.addEventListener('toggle', populateSightSuggestions);
    }
    sightDetails.appendChild(sightChoices);
    row.appendChild(sightDetails);
  }
  if (!combined.length && !hasSight) {
    var empty = document.createElement('div');
    empty.className = 'small';
    empty.textContent = 'No tag suggestions.';
    row.appendChild(empty);
  }

  row.scrollTop = previousScrollTop;
}
function applyQaCaptionPatch(patch) {
  restoreCaptionVisionCandidatePreview();
  if (!captionAssistCandidate || !state.currentItem ||
      captionAssistCandidate.mediaKey !== state.currentItem.key) return false;
  var current = String(captionAssistCandidate.text || '');
  var source = String(patch.sourceText || '');
  var replacement = String(patch.replacementText || '');
  var action = String(patch.action || '');
  var next = current;
  if (action === 'add') {
    var anchor = String(patch.anchorText || '');
    if (!replacement.trim()) return false;
    if (!anchor) return insertFocusedCaptionVisionPhrase(replacement);
    var first = current.indexOf(anchor);
    if (first < 0 || current.indexOf(anchor, first + anchor.length) >= 0) {
      setStatus('Cannot place suggested edit uniquely. Edit the caption manually.');
      return false;
    }
    var position = first + anchor.length;
    next = current.slice(0, position) + ' ' + replacement + current.slice(position);
  } else if (action === 'replace' || action === 'remove') {
    var index = source ? current.indexOf(source) : -1;
    if (index < 0 || current.indexOf(source, index + source.length) >= 0) {
      setStatus('Suggested text no longer matches uniquely. Edit the caption manually.');
      return false;
    }
    next = current.slice(0, index) + (action === 'replace' ? replacement : '') +
      current.slice(index + source.length);
  } else {
    throw new Error('Unknown QA caption patch action: ' + action);
  }
  captionAssistCandidate.text = next;
  resetFocusedCaptionUseArm();
  var request = buildCaptionAssistRequest(state.currentItem);
  captionAssistCandidate.omittedAssignments = getCaptionAssistOmittedAssignments(
    captionAssistCandidate.mediaKey, next, request.assignments, request.tags
  );
  captionAssistCandidate.omittedCorrections = getCaptionAssistOmittedCorrections(
    captionAssistCandidate.mediaKey, next, request.assignments, request.tags
  );
  var editor = document.getElementById('editor-caption-candidate-text');
  if (editor) editor.textContent = next;
  syncCaptionAssistCandidateUi();
  setStatus('Suggested change inserted for review. Save when ready.');
  return true;
}

// Read-only word comparison; never touches the contenteditable candidate.
function captionAssistCompareWords(original, proposed) {
  var oldWords = String(original || '').match(/\S+/g) || [];
  var newWords = String(proposed || '').match(/\S+/g) || [];
  // Match words irrespective of movement. This is an inclusion comparison, not
  // an edit script: reordered phrases must not look deleted and re-added.
  // Count occurrences to keep genuine added/removed duplicates visible.
  function key(word) {
    return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  }
  var oldMatch = new Array(oldWords.length).fill(false);
  var newMatch = new Array(newWords.length).fill(false);
  var oldBuckets = Object.create(null);
  oldWords.forEach(function (word, index) {
    var k = key(word);
    if (!oldBuckets[k]) oldBuckets[k] = [];
    oldBuckets[k].push(index);
  });
  newWords.forEach(function (word, index) {
    var matches = oldBuckets[key(word)];
    if (matches && matches.length) {
      oldMatch[matches.shift()] = true;
      newMatch[index] = true;
    }
  });
  return { oldWords: oldWords, newWords: newWords, oldMatch: oldMatch, newMatch: newMatch };
}

function renderCaptionAssistComparison(container, item, candidate) {
  if (!container.__captionAssistDiffBound) {
    container.__captionAssistDiffBound = true;
    container.addEventListener('toggle', function () {
      // Defer costly word-by-word DOM until someone opens the comparison.
      if (container.open) renderCaptionAssistComparison(container, state.currentItem, captionAssistCandidate);
    });
  }
  var original = String(item && item.caption || '');
  var revised = String(candidate && candidate.text || '');
  var visible = !!(item && candidate && candidate.mediaKey === item.key);
  var changed = visible && original !== revised;
  var sameItem = container.dataset.mediaKey === (item && item.key);
  var expanded = changed && sameItem && container.open;
  container.classList.toggle('hidden', !changed);
  if (!changed) {
    container.replaceChildren();
    container.dataset.mediaKey = visible ? item.key : '';
    container.dataset.hasChanges = 'false';
    container.open = false;
    return;
  }
  var diff = expanded ? captionAssistCompareWords(original, revised) : null;
  container.replaceChildren();
  var summary = document.createElement('summary');
  summary.textContent = 'Changes vs saved caption';
  container.appendChild(summary);
  function addRow(title, words, matched, kind) {
    var row = document.createElement('div');
    row.className = 'caption-assist-comparison-row';
    var label = document.createElement('strong');
    label.textContent = title;
    row.appendChild(label);
    var content = document.createElement('div');
    content.className = 'caption-assist-comparison-text';
    if (!words.length) content.textContent = '(empty)';
    words.forEach(function (word, index) {
      if (index) content.appendChild(document.createTextNode(' '));
      var span = document.createElement('span');
      span.textContent = word;
      if (!matched[index]) span.className = 'caption-assist-comparison-' + kind;
      content.appendChild(span);
    });
    row.appendChild(content);
    container.appendChild(row);
  }
  if (expanded) {
    addRow('Saved', diff.oldWords, diff.oldMatch, 'removed');
    addRow('Proposed', diff.newWords, diff.newMatch, 'added');
  }
  container.dataset.mediaKey = item.key;
  container.dataset.hasChanges = 'true';
  container.open = expanded;
}

function syncCaptionAssistCandidateUi(options) {
  // Ordinary draft edits do not change cached Sight, assigned tags or dock
  // position. Avoid the most expensive DOM/subtree work on every keystroke.
  var draftEdit = !!(options && options.draftEdit) && !isFocusedQaReviewMode();
  var panel = document.getElementById('editor-caption-candidate');
  var titleEl = document.getElementById('editor-caption-candidate-title');
  var guidanceStatusEl = document.getElementById('editor-caption-guidance-status');
  var progressEl = document.getElementById('editor-caption-focus-progress');
  var loadingEl = document.getElementById('editor-caption-focus-loading');
  var loadingTextEl = document.getElementById('editor-caption-focus-loading-text');
  var qaReasonsEl = document.getElementById('editor-caption-qa-reasons');
  var qaRecheckEl = document.getElementById('editor-caption-qa-recheck');
  var qaRecheckBtn = document.getElementById('editor-caption-qa-recheck-btn');
  var omissionsEl = document.getElementById('editor-caption-candidate-omissions');
  var comparisonEl = document.getElementById('editor-caption-comparison');
  var missingEl = document.getElementById('editor-caption-candidate-missing');
  var phrasesEl = document.getElementById('editor-caption-vision-phrases');
  var phrasesBtn = document.getElementById('editor-caption-vision-phrases-btn');
  var textEl = document.getElementById('editor-caption-candidate-text');
  var prevBtn = document.getElementById('editor-caption-focus-prev');
  var nextBtn = document.getElementById('editor-caption-focus-next');
  var qaDismissBtn = document.getElementById('editor-caption-qa-dismiss');
  var cancelBtn = document.getElementById('editor-caption-focus-cancel');
  var useBtn = document.getElementById('editor-caption-candidate-use');
  var regenerateBtn = document.getElementById('editor-caption-candidate-regenerate');
  var dismissBtn = document.getElementById('editor-caption-candidate-dismiss');
  if (!panel || !titleEl || !guidanceStatusEl || !progressEl || !loadingEl || !loadingTextEl || !qaReasonsEl || !qaRecheckEl || !qaRecheckBtn || !omissionsEl || !comparisonEl || !missingEl || !phrasesEl || !phrasesBtn || !textEl || !prevBtn || !nextBtn || !qaDismissBtn || !cancelBtn || !useBtn || !regenerateBtn || !dismissBtn) {
    throw new Error('Caption Assist candidate markup is incomplete.');
  }

  var mediaKey = state && state.currentItem && state.currentItem.key;
  var candidate = captionAssistCandidate;
  if (candidate && mediaKey && candidate.mediaKey === mediaKey && !isCaptionAssistRunning()) {
    persistCaptionAssistCandidate(candidate, true);
  }
  var focusOpen = isFocusedCaptionOpen();
  var reviewMode = focusOpen && isFocusedCaptionReviewMode();
  var visible = !!(candidate && mediaKey && candidate.mediaKey === mediaKey && (reviewMode || candidate.text));
  var focusVisible = !!(focusOpen && mediaKey);
  var assistVisible = !!(!focusOpen && mediaKey && isCaptionAssistPresentationOpenFor(mediaKey));
  var panelVisible = focusVisible || assistVisible;
  // Standard Focus Caption and one-item Assist share the editor dock.
  // QA Focus Review retains its workbench overlay.
  var focusOverlay = !!(focusVisible && isFocusedQaReviewMode());
  var editorDocked = !!(panelVisible && !focusOverlay);
  var pending = panelVisible && isCaptionAssistRunning();
  var omittedAssignments = visible && Array.isArray(candidate.omittedAssignments) ? candidate.omittedAssignments : [];
  var missingGroups = visible && !isFocusedQaReviewMode() ? getCaptionAssistMissingGroups(mediaKey) : [];

  panel.classList.toggle('hidden', !panelVisible);
  panel.classList.toggle('is-focus-caption', focusOverlay);
  panel.classList.toggle('is-editor-docked', editorDocked);
  panel.querySelector('.editor-caption-candidate-dialog').setAttribute('aria-modal', editorDocked ? 'false' : 'true');
  if (editorDocked && !draftEdit) {
    var editorRect = ui.editorEl.getBoundingClientRect();
    panel.style.setProperty('--caption-editor-left', Math.max(8, editorRect.left) + 'px');
    panel.style.setProperty('--caption-editor-right', Math.max(8, window.innerWidth - editorRect.right) + 'px');
    panel.style.setProperty('--caption-editor-bottom', Math.max(8, window.innerHeight - editorRect.top + 5) + 'px');
  }
  var candidateTitle = isFocusedQaReviewMode() ? 'QA Focus Review' : (reviewMode ? 'Focus Review' : (focusOpen ? 'Focus Caption' : 'Caption Assist'));
  titleEl.textContent = candidateTitle + (visible && candidate.restoredFromSaved ? ' · Saved draft' : (visible && candidate.prefetched ? ' · Preloaded' : ''));
  var captionModel = visible ? String(candidate.model || '') : '';
  titleEl.title = captionModel ? 'Suggested caption generated by: ' + captionModel : '';
  textEl.title = captionModel ? 'Generated by: ' + captionModel : '';

  progressEl.classList.toggle('hidden', !focusOpen);
  progressEl.textContent = focusOpen ? getFocusedCaptionProgressText() : '';
  if (isFocusedQaReviewMode() && visible) {
    progressEl.textContent += String(candidate.text || '') === String((state.currentItem && state.currentItem.caption) || '')
      ? ' · Caption unchanged' : ' · Caption change proposed';
  }

  var loadingVisible = !visible && (focusOpen || pending);
  loadingEl.classList.toggle('hidden', !loadingVisible);
  if (loadingVisible) {
    loadingTextEl.textContent = pending
      ? 'Generating caption…'
      : (reviewMode ? 'Preparing review…' : 'Preparing caption…');
  }

  var qaReasons = isFocusedQaReviewMode() && visible ? qaFocusReviewReasons(mediaKey, candidate.text) : [];
  // Tag-only findings are already actionable in the single suggestions row.
  var qaCaptionReasons = qaReasons.filter(function (reason) {
    return !/^(Add tag: |Remove tag: )/.test(reason);
  });
  var qaQuality = isFocusedQaReviewMode() ? qaFocusReviewQuality(mediaKey) : null;
  qaReasonsEl.classList.toggle('hidden', !qaCaptionReasons.length && !qaQuality);
  var canRecheck = isFocusedQaReviewMode() && visible &&
    qaFocusReviewActionableFindings(mediaKey, candidate.text).length > 0;
  qaRecheckEl.classList.toggle('hidden', !canRecheck);
  qaRecheckBtn.disabled = !!(canRecheck && qaFocusReviewRecheckBusy());
  qaRecheckBtn.textContent = qaRecheckBtn.disabled ? 'Rechecking concern…' : 'Recheck selected concern with Vision';
  var concernOptions = canRecheck ? qaReviewConcernOptions(mediaKey, candidate.text) : [];
  var qaConcernSelect = document.getElementById('editor-caption-qa-concern');
  if (!qaConcernSelect) throw new Error('QA concern selector is missing.');
  var selectedConcern = qaConcernSelect.value;
  qaConcernSelect.replaceChildren();
  concernOptions.forEach(function (option) {
    var node = document.createElement('option');
    node.value = option.id;
    node.textContent = option.title;
    qaConcernSelect.appendChild(node);
  });
  if (concernOptions.some(function (option) { return option.id === selectedConcern; })) {
    qaConcernSelect.value = selectedConcern;
  }
  qaConcernSelect.classList.toggle('hidden', !canRecheck || concernOptions.length < 2);
  if (!qaRecheckBtn.__qaRecheckBound) {
    qaRecheckBtn.__qaRecheckBound = true;
    qaRecheckBtn.addEventListener('click', function () { qaRecheckCurrentFinding(qaConcernSelect.value); });
  }

  qaReasonsEl.innerHTML = '';
  if (qaQuality) {
    var qualityLabel = document.createElement('strong');
    qualityLabel.textContent = 'Original caption quality: ' + qaQuality.rating.charAt(0).toUpperCase() + qaQuality.rating.slice(1);
    qualityLabel.title = (qaQuality.reason || '') + ' · ' + qaQuality.confidence + ' confidence';
    qaReasonsEl.appendChild(qualityLabel);
  }
  if (qaCaptionReasons.length) {
    var question = document.createElement('strong');
    question.textContent = 'Check: ' + qaCaptionReasons.join(' · ');
    qaReasonsEl.appendChild(question);
    var details = document.createElement('details');
    var summary = document.createElement('summary');
    summary.textContent = 'Why?';
    details.appendChild(summary);
    qaFocusReviewActionableFindings(mediaKey, candidate.text).filter(function (finding) {
      return qaFocusReviewPatchesForFinding(state.currentItem.fileName, candidate.text, finding).length > 0;
    }).forEach(function (finding) {
      var reason = document.createElement('p');
      reason.textContent = String(finding.why || finding.summary || '');
      details.appendChild(reason);
    });
    qaReasonsEl.appendChild(details);
  }
  if (isFocusedQaReviewMode() && visible) {
    qaFocusReviewPatches(mediaKey, candidate.text).forEach(function (patch) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'caption-vision-phrase-insert';
      button.textContent = (patch.action === 'remove' ? 'Remove ' :
        patch.action === 'replace' ? 'Replace with ' : 'Add ') +
        (patch.action === 'remove' ? patch.sourceText : patch.replacementText);
      button.title = 'Preview on hover or focus; click to apply to the draft (not saved until Apply)';
      button.addEventListener('pointerdown', function (event) { event.preventDefault(); });
      function previewQaPatch() {
        var currentPatch = captionVisionValidatePatch(captionAssistCandidate.text, patch);
        if (!currentPatch) return;
        captionVisionPreviewCaretIndex = getCaptionVisionCaretIndex();
        setCaptionVisionCandidatePreview(
          captionVisionApplyPatchToText(captionAssistCandidate.text, currentPatch, captionVisionPreviewCaretIndex), true
        );
      }
      button.addEventListener('mouseenter', previewQaPatch);
      button.addEventListener('focus', previewQaPatch);
      button.addEventListener('mouseleave', restoreCaptionVisionCandidatePreview);
      button.addEventListener('blur', restoreCaptionVisionCandidatePreview);
      button.addEventListener('click', function () {
        restoreCaptionVisionCandidatePreview();
        applyQaCaptionPatch(patch);
      });
      qaReasonsEl.appendChild(button);
    });
  }
  omissionsEl.classList.toggle('hidden', !omittedAssignments.length);
  omissionsEl.replaceChildren();
  if (omittedAssignments.length) {
    var omissionLabel = document.createElement('strong');
    omissionLabel.className = 'caption-assist-reconcile-label';
    omissionLabel.textContent = 'Reconcile (' + omittedAssignments.length + ')';
    omissionLabel.title = 'Selected annotations missing from this caption';
    omissionsEl.appendChild(omissionLabel);
    var omissionList = document.createElement('div');
    omissionList.className = 'caption-assist-reconcile-list';
    (candidate.omittedCorrections || []).forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'caption-assist-reconcile-row';
      var insert = document.createElement('button');
      insert.type = 'button';
      insert.className = 'caption-assist-reconcile-insert';
      insert.textContent = entry.term;
      insert.title = (entry.group ? entry.group + ' · ' : '') +
        'Click to insert into the draft; saved only with Apply';
      insert.setAttribute('aria-label', 'Insert ' + entry.term + ' into caption' +
        (entry.group ? ' (' + entry.group + ')' : ''));
      insert.addEventListener('pointerdown', function (event) { event.preventDefault(); });
      insert.addEventListener('click', function () {
        var phrase = entry.group
          ? renderChecklistGroupTermWithAffixes(entry.group, entry.term, mediaKey)
          : renderChecklistTermWithAffixes(entry.term, mediaKey);
        insertFocusedCaptionVisionPhrase(phrase || entry.term);
      });
      row.appendChild(insert);
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'caption-assist-reconcile-remove';
      remove.textContent = '×';
      remove.title = 'Remove tag from this item immediately';
      remove.setAttribute('aria-label', 'Remove tag ' + entry.term +
        (entry.group ? ' (' + entry.group + ')' : ''));
      remove.addEventListener('click', function () {
        removeCaptionAssistAssignedTag(mediaKey, entry.group, entry.term);
      });
      row.appendChild(remove);
      omissionList.appendChild(row);
    });
    omissionsEl.appendChild(omissionList);

  }

  renderCaptionAssistMissingGroups(missingEl, mediaKey, missingGroups);
  renderCaptionAssistComparison(comparisonEl, state.currentItem, visible ? candidate : null);
  var enrichmentPreview = !!(visible && captionAssistEnrichmentReviewActive(candidate));
  textEl.parentElement.classList.toggle('is-enrichment-review', enrichmentPreview);
  textEl.classList.toggle('hidden', !visible || enrichmentPreview);
  textEl.setAttribute('contenteditable', visible && !enrichmentPreview ? 'true' : 'false');
  textEl.setAttribute('role', visible ? 'textbox' : 'document');
  textEl.setAttribute('aria-multiline', visible ? 'true' : 'false');
  var candidateText = visible ? String(candidate.text || '') : '';
  if (!visible) restoreCaptionVisionCandidatePreview();
  if (document.activeElement !== textEl || String(textEl.textContent || '') !== candidateText) {
    textEl.textContent = candidateText;
  }
  if (!draftEdit) syncFocusedCaptionVisionPhrasesUi();
  if (!draftEdit) syncCaptionAssistEnrichmentUi(visible ? candidate : null);

  prevBtn.classList.toggle('hidden', !focusOpen);
  nextBtn.classList.toggle('hidden', !focusOpen);
  prevBtn.disabled = focusOpen && !canNavigateFocusedCaption(-1);
  nextBtn.disabled = focusOpen && !canNavigateFocusedCaption(1);
  nextBtn.textContent = isFocusedQaReviewMode() ? 'Skip →' : 'Next →';
  nextBtn.setAttribute('aria-label', isFocusedQaReviewMode() ? 'Skip to next QA item without saving' : 'Next item without applying; draft remains available');
  nextBtn.title = nextBtn.getAttribute('aria-label');
  prevBtn.textContent = isFocusedQaReviewMode() ? '←' : '← Previous';
  prevBtn.setAttribute('aria-label', 'Previous item');
  qaDismissBtn.classList.toggle('hidden', !isFocusedQaReviewMode());
  cancelBtn.classList.toggle('hidden', !pending);
  cancelBtn.textContent = 'Stop generation';

  useBtn.classList.toggle('hidden', !visible);
  regenerateBtn.classList.toggle('hidden', !visible);
  useBtn.disabled = !!pending || captionAssistApplyPending;
  regenerateBtn.disabled = !!pending || captionAssistApplyPending;
  var useArmed = focusOpen && !reviewMode && visible && isFocusedCaptionUseArmedForCandidate(candidate);
  useBtn.classList.toggle('is-armed', !!useArmed);
  var reviewChanged = reviewMode && visible && String(candidate.text || '') !== String((state.currentItem && state.currentItem.caption) || '');
  var focusHasCaptionChange = visible && String(candidate.text || '') !== String((state.currentItem && state.currentItem.caption) || '');
  useBtn.textContent = isFocusedQaReviewMode()
    ? 'Apply'
    : (reviewMode ? (reviewChanged ? 'Save & Next' : 'Keep & Next')
      : (useArmed ? 'Press Enter again' : (focusOpen ? (focusHasCaptionChange ? 'Save & Next' : 'Accept & Next') : 'Apply')));
  useBtn.title = pending ? 'Stop generation or wait before applying'
    : (captionAssistApplyPending ? 'Saving caption…'
      : (isFocusedQaReviewMode() ? 'Apply caption and continue QA review'
        : (focusOpen ? 'Save or accept the caption and advance to the next item'
          : 'Save this caption')));

  var currentRequest = visible ? buildCaptionAssistRequest(state.currentItem) : null;
  var tagsChanged = !!(visible && candidate.annotationsAtGeneration &&
    candidate.annotationsAtGeneration !== JSON.stringify([currentRequest.assignments, currentRequest.tags]));
  regenerateBtn.textContent = '↻';
  var restoredInputsChanged = !!(visible && candidate.sourceCaption !== undefined &&
    candidate.sourceCaption !== String(state.currentItem.caption || ''));
  var restoredModelChanged = !!(visible && candidate.model && currentRequest.model &&
    candidate.model !== currentRequest.model);
  var guidanceChanged = !!(visible && (candidate.guidanceAtGeneration || '') !== captionAssistGuidanceSignature(currentRequest));
  var guidanceStatus = captionAssistGuidanceStatus(state.setCaptionGuidance, guidanceChanged, reviewMode, pending);
  guidanceStatusEl.classList.toggle('hidden', !panelVisible || !guidanceStatus);
  guidanceStatusEl.classList.toggle('is-stale', guidanceChanged && !reviewMode);
  if (guidanceStatusEl.textContent !== guidanceStatus) guidanceStatusEl.textContent = guidanceStatus;
  guidanceStatusEl.title = guidanceStatus ? String(state.setCaptionGuidance || '') : '';
  regenerateBtn.classList.toggle('is-primary', guidanceChanged || tagsChanged || restoredInputsChanged || restoredModelChanged || !!omittedAssignments.length);
  regenerateBtn.title = pending
    ? 'Refreshing caption…'
    : (guidanceChanged ? 'Captioning guidance changed. Refresh Caption to use it. ' : '') + 'Refresh Caption · Director (LLM) rewrite using the edited caption, current tags, and cached Sight; no Vision scan.';
  regenerateBtn.setAttribute('aria-label', pending ? 'Refreshing caption' : 'Refresh Caption');
  regenerateBtn.setAttribute('aria-busy', pending ? 'true' : 'false');

  dismissBtn.textContent = '\u00d7';
  dismissBtn.title = focusOpen
    ? ('Exit ' + (isFocusedQaReviewMode() ? 'QA Focus Review' : (reviewMode ? 'Focus Review' : 'Focus Caption')))
    : (pending ? 'Cancel generation and close Caption Assist' : 'Dismiss candidate and stay on this item');
  dismissBtn.setAttribute('aria-label', dismissBtn.title);

  syncCaptionVisionUi();
  if (focusOpen) syncFocusedCaptionPanelGeometry();
}
function updatePrimerCaptionResetUi() {
  var resetBtn = document.getElementById('primer-reset-caption-btn');
  var undoBtn = document.getElementById('primer-undo-reset-caption-btn');
  var applyCaptionBtn = ui && ui.editorApplyPrimerBtn ? ui.editorApplyPrimerBtn : null;
  var captionWandBtn = document.getElementById('editor-caption-wand-btn');
  if (!resetBtn || !undoBtn || !captionWandBtn) {
    throw new Error('Caption reset controls are missing.');
  }

  var mediaItem = getPrimerResetCurrentMediaItem();
  var hasSelectedMedia = !!(mediaItem && ui && ui.editorEl && !ui.editorEl.readOnly);
  if (!hasSelectedMedia) {
    resetBtn.classList.add('hidden');
    undoBtn.classList.add('hidden');
    captionWandBtn.classList.add('hidden');
    syncCaptionAssistCandidateUi();
    if (applyCaptionBtn) {
      syncCaptionApplyConfirmationUi();
      applyCaptionBtn.classList.add('hidden');
    }
    syncFocusedCaptionControls();
    return;
  }

  var primerText = String(buildAutoPrimer(mediaItem.fileName, mediaItem.key) || '');
  var editorText = String(ui.editorEl.value || '');
  var canReset = !!mediaItem.hasCaption && editorText.trim() !== primerText.trim();
  resetBtn.classList.toggle('hidden', !canReset);

  var canUndo = !!(primerResetUndoState && primerResetUndoState.mediaKey === mediaItem.key);
  undoBtn.classList.toggle('hidden', !canUndo);
  captionWandBtn.classList.remove('hidden');
  captionWandBtn.disabled = !!captionAssistPendingJobId;
  captionWandBtn.classList.toggle('is-pending', !!captionAssistPendingJobId);
  captionWandBtn.title = captionAssistPendingJobId
    ? 'AI caption candidate is being generated'
    : 'Generate a candidate caption from the selected annotations using the current Director model';
  syncCaptionAssistCandidateUi();
  if (applyCaptionBtn) {
    applyCaptionBtn.classList.remove('hidden');
    applyCaptionBtn.classList.toggle('is-captionless-apply', !mediaItem.hasCaption);
    syncCaptionApplyConfirmationUi();
  }
  syncFocusedCaptionControls();
}

function applyEditorTextAndTriggerInput(nextText) {
  if (!ui || !ui.editorEl) return;
  ui.editorEl.value = String(nextText || '');
  ui.editorEl.dispatchEvent(new Event('input', { bubbles: true }));
}

function syncCurrentFolderPrimerTemplateFromAppDefault() {
  var templateEl = document.getElementById('primer-template');
  if (!templateEl || (state && state.folderHasSavedPrimerTemplate)) {
    refreshCurrentPrimerDerivedUi();
    return false;
  }
  var nextTemplate = getDefaultPrimerTemplate();
  if (String(templateEl.value || '') !== String(nextTemplate || '')) {
    templateEl.value = nextTemplate;
  }
  refreshCurrentPrimerDerivedUi();
  return true;
}

function buildPrimerTemplateAssistRequest() {
  var templateEl = document.getElementById('primer-template');
  var groups = [];
  var items = Array.isArray(checklistItems) ? checklistItems.slice() : [];
  items.forEach(function (label) {
    var key = normalizeRequirementPrimerKey(label);
    if (!key) return;
    var terms = getChecklistKeywordTermsForRequirement(label).map(function (term) {
      var affixes = getChecklistGroupTermAffixes(label, term, '');
      return {
        value: term,
        descriptorPrefix: affixes.descriptorPrefix || '',
        descriptorSuffix: affixes.descriptorSuffix || '',
        wrapperPrefix: affixes.wrapperPrefix || '',
        wrapperSuffix: affixes.wrapperSuffix || '',
        renderedDefault: renderChecklistGroupTermWithAffixes(label, term, '') || term
      };
    });
    groups.push({
      label: label,
      alias: getRequirementGroupAlias(label),
      key: key,
      separator: getChecklistPrimerSeparatorForRequirement(label),
      precedence: JSON.parse(JSON.stringify(checklistPrimerPrecedenceByGroup[label] || {})),
      terms: terms
    });
  });
  return {
    model: getDirectorModelPreference('webcap.director.model'),
    groups: groups,
    mappings: typeof getPrimerMappingsRows === 'function' ? getPrimerMappingsRows() : [],
    defaultCaptionTemplate: getConfiguredPrimerTemplate(),
    currentTemplate: templateEl ? String(templateEl.value || '') : ''
  };
}

function getPrimerTemplatePlaceholderKey(rawInner) {
  var inner = String(rawInner || '');
  var parts = inner.split('|');
  var key = '';
  if (parts.length === 2) key = String(parts[0] || '').trim().toLowerCase();
  else if (parts.length === 3) key = String(parts[1] || '').trim().toLowerCase();
  else {
    var punctuated = inner.match(/^([^A-Za-z0-9_]*)([A-Za-z0-9_]+)([^A-Za-z0-9_]*)$/);
    key = punctuated ? String(punctuated[2] || '').toLowerCase() : String(inner || '').trim().toLowerCase();
  }
  return key;
}

function validatePrimerTemplateCandidate(template, request) {
  var text = String(template || '').trim();
  if (!text) throw new Error('Template Assist returned an empty template.');
  var available = {};
  (request.groups || []).forEach(function (group) { if (group && group.key) available[String(group.key).toLowerCase()] = true; });
  (request.mappings || []).forEach(function (mapping) { if (mapping && mapping.key) available[String(mapping.key).toLowerCase()] = true; });

  if (/^```/.test(text) || /```$/.test(text)) throw new Error('Template Assist returned markdown instead of template text.');
  var placeholderCount = 0;
  var stripped = text.replace(/\{([^{}]+)\}/g, function (_, rawInner) {
    placeholderCount += 1;
    var inner = String(rawInner || '');
    var key = getPrimerTemplatePlaceholderKey(inner);
    if (!key || !available[key]) throw new Error('Template Assist invented an unavailable placeholder: {' + inner + '}');
    return '';
  });
  if (/[{}]/.test(stripped)) throw new Error('Template Assist returned malformed placeholder braces.');
  if (!placeholderCount) throw new Error('Template Assist returned no usable placeholders.');
  return text;
}

function primerTemplateTaskEl(id) {
  return document.getElementById('primer-task-' + id);
}

function renderPrimerTemplateTaskExamples() {
  var task = primerTemplateTask;
  var host = primerTemplateTaskEl('examples');
  var draft = String(primerTemplateTaskEl('draft').value || '');
  host.replaceChildren();
  task.previewItems.forEach(function (item) {
    var row = document.createElement('div');
    var title = document.createElement('strong');
    var example = document.createElement('p');
    title.textContent = item.fileName;
    example.textContent = buildPrimerFromConfig(item.fileName, item.key, {template:draft}) || '(No populated template values)';
    row.append(title,example);
    host.appendChild(row);
  });
  if (!task.previewItems.length) host.textContent = 'No Set media available to preview.';
}

function renderPrimerTemplateTaskReferences() {
  var task = primerTemplateTask;
  var host = primerTemplateTaskEl('references');
  host.replaceChildren();
  task.references.forEach(function (reference, index) {
    var row = document.createElement('div');
    var label = document.createElement('strong');
    var text = document.createElement('p');
    var remove = document.createElement('button');
    label.textContent = reference.fileName || 'Approved example';
    text.textContent = reference.caption;
    remove.type = 'button';
    remove.className = 'review-captions-btn';
    remove.textContent = 'Remove';
    remove.disabled = task.busy;
    remove.onclick = function () {
      task.references.splice(index,1);
      renderPrimerTemplateTaskReferences();
      window.refreshAssistantModes();
    };
    row.append(label,text,remove);
    host.appendChild(row);
  });
  if (!task.references.length) host.textContent = 'No approved examples selected.';
}

function setPrimerTemplateTaskBusy(busy, ready) {
  if (!primerTemplateTask) return;
  primerTemplateTask.modelReady = ready;
  busy = !!(busy || primerTemplateTask.saving);
  primerTemplateTask.busy = busy;
  primerTemplateTaskEl('draft').disabled = busy;
  primerTemplateTaskEl('reference-select').disabled = busy;
  primerTemplateTaskEl('reference-add').disabled = busy || !primerTemplateTaskEl('reference-select').value;
  primerTemplateTaskEl('generate').disabled = busy || !ready;
  primerTemplateTaskEl('write').disabled = busy;
  primerTemplateTaskEl('references').querySelectorAll('button').forEach(function (button) { button.disabled = busy; });
}

function executePrimerTemplateTask(request, author) {
  var task = primerTemplateTask;
  if (task.saving) throw new Error('Wait for the current template write to finish.');
  task.stopRequested = false;
  var draft = String(primerTemplateTaskEl('draft').value || '');
  var payload = Object.assign({},task.request,{
    model:request.modelId, action:author ? 'author' : 'discuss',
    currentTemplate:draft, referenceCaptions:task.references.slice(),
    conversation:request.messages
  });
  return captionAssistRequestJson('/caption/template-assist',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)
  }).then(function (response) {
    if (!response.job || !response.job.jobId) throw new Error('Caption Template did not return a queued job.');
    task.jobId = String(response.job.jobId);
    if (request.onJob) request.onJob(response.job);
    if (task.stopRequested) return cancelCaptionAssistJob(task.jobId).then(function () {
      return waitForCaptionAssistJob(response.job);
    });
    return waitForCaptionAssistJob(response.job);
  }).then(function (job) {
    if (primerTemplateTask !== task || String(state.folder || '') !== task.folder)
      throw new Error('Caption Template belongs to a different Set.');
    var text = String(job.result && job.result.text || '').trim();
    if (!text) throw new Error('Caption Template returned an empty response.');
    if (!author) return {text:text};
    // Keep useful material even if the model missed a grammar convention.
    // Show the editable draft and a warning rather than discarding it.
    var warning = '';
    try { text = validatePrimerTemplateCandidate(text,task.request); }
    catch (error) { warning = String(error.message || error); }
    primerTemplateTaskEl('draft').value = text;
    primerTemplateTaskEl('status').textContent = warning || 'Draft ready.';
    primerTemplateTaskEl('generate').textContent = 'Revise Draft';
    renderPrimerTemplateTaskExamples();
    return {text:'I updated the working template. Review the rendered examples or refine it further.'};
  }).finally(function () {
    task.jobId = '';
  });
}

function registerPrimerTemplateMode() {
  if (primerTemplateModeRegistered) return;
  window.registerAssistantMode({
    id:'caption-template',label:'Caption Template',taskModal:true,
    description:'Design the Set captioning standard.',
    emptyTitle:'Design your caption template',
    emptyDescription:'Discuss the desired structure, or generate a draft from the Set Definition.',
    placeholder:'How should your captions be ordered and expressed?',
    writeInstruction:'Author or refine the working template using the Set Definition, approved style examples and our discussion.',
    available:function () { return !!primerTemplateTask; },
    resultPanel:function () { return primerTemplateTaskEl('result'); },
    contextSnapshot:function () {
      var task = primerTemplateTask;
      return {title:'Set Definition and approved examples',
        summary:task.request.groups.length+' groups · '+task.references.length+' approved examples',
        prompt:JSON.stringify(Object.assign({},task.request,{referenceCaptions:task.references}),null,2),
        status:'Set schema captured at opening. Reference changes here are explicit.'};
    },
    execute:function (request) { return executePrimerTemplateTask(request,false); },
    write:function (request) { return executePrimerTemplateTask(request,true); },
    cancel:function () {
      primerTemplateTask.stopRequested = true;
      return primerTemplateTask.jobId ? cancelCaptionAssistJob(primerTemplateTask.jobId) : Promise.resolve();
    },
    setBusy:setPrimerTemplateTaskBusy
  });
  primerTemplateModeRegistered = true;
}

function openPrimerTemplateDesigner(options) {
  if (primerTemplateTask && primerTemplateTask.busy) throw new Error('Finish the current Caption Template operation first.');
  options = options || {};
  var folder = String(state.folder || '');
  var request = buildPrimerTemplateAssistRequest();
  var startingDraft = options.draft == null ? request.currentTemplate : String(options.draft);
  var saved = statsGetPrimerOptionsFromDom();
  var schema = Object.assign({},request,{
    trainingFocus:String(state.setTrainingFocus || ''),
    setVariables:JSON.parse(JSON.stringify(state.setVariables || [])),
    requiredPhrase:String(document.getElementById('stats-required-phrase').value || '')
  });
  var signature = JSON.stringify([folder,startingDraft,schema.groups,schema.mappings,schema.trainingFocus,schema.setVariables,schema.requiredPhrase,saved.referenceCaptions]);
  registerPrimerTemplateMode();
  if (!primerTemplateTask || primerTemplateTask.signature !== signature || primerTemplateTask.applied) {
    var items = (state.items || []).filter(function (item) { return item && item.key && item.fileName; });
    var referenceOptions = items.filter(function (item) { return String(item.caption || '').trim(); }).map(function (item) {
      return {key:item.key,fileName:item.fileName,caption:String(item.caption).trim()};
    });
    var sample = [];
    [state.currentItem,items[0],items[Math.floor(items.length/2)],items[items.length-1]].forEach(function (item) {
      if (item && item.key && item.fileName && sample.length < 3 && !sample.some(function (row) { return row.key === item.key; }))
        sample.push({key:item.key,fileName:item.fileName});
    });
    primerTemplateTask = {
      folder:folder,signature:signature,key:'caption-template:'+ (++primerTemplateTaskSequence),
      request:schema,references:normalizePrimerReferenceCaptions(saved.referenceCaptions),
      referenceOptions:referenceOptions,previewItems:sample,busy:false,jobId:'',stopRequested:false,applied:false
    };
    primerTemplateTaskEl('draft').value = startingDraft;
    primerTemplateTaskEl('generate').textContent = startingDraft.trim() ? 'Revise Draft' : 'Generate Draft';
    primerTemplateTaskEl('status').textContent = '';
    var selector = primerTemplateTaskEl('reference-select');
    selector.replaceChildren(new Option('Select a saved caption',''));
    referenceOptions.forEach(function (reference) {
      selector.appendChild(new Option(reference.fileName+' · '+reference.caption.slice(0,100),reference.key));
    });
    renderPrimerTemplateTaskReferences();
    renderPrimerTemplateTaskExamples();
  }
  primerTemplateTask.onWrite = options.onWrite || null;
  window.openAssistant({mode:'caption-template',contextKey:primerTemplateTask.key});
}

function runPrimerTemplateAssist() {
  openPrimerTemplateDesigner();
}

function wirePrimerTemplateAssistUi() {
  var wand = document.getElementById('primer-template-wand-btn');
  if (wand.__primerTemplateAssistBound) return;
  wand.__primerTemplateAssistBound = true;
  function report(error) {
    reportConsoleError('Caption Template',error);
    setStatus(String(error.message || error));
  }
  wand.addEventListener('click',function () {
    try { runPrimerTemplateAssist(); } catch(error) { report(error); }
  });
  primerTemplateTaskEl('draft').addEventListener('input',function () {
    primerTemplateTaskEl('status').textContent = '';
    renderPrimerTemplateTaskExamples();
  });
  primerTemplateTaskEl('reference-select').addEventListener('change',function () {
    primerTemplateTaskEl('reference-add').disabled = !this.value || primerTemplateTask.busy;
  });
  primerTemplateTaskEl('reference-add').onclick = function () {
    var task = primerTemplateTask;
    var reference = task.referenceOptions.find(function (row) { return row.key === primerTemplateTaskEl('reference-select').value; });
    if (!reference) return;
    task.references = normalizePrimerReferenceCaptions(task.references.concat([reference]));
    renderPrimerTemplateTaskReferences();
    window.refreshAssistantModes();
  };
  primerTemplateTaskEl('generate').onclick = function () {
    try { window.runTaskConversationWrite('caption-template'); } catch(error) { report(error); }
  };
  primerTemplateTaskEl('write').onclick = async function () {
    var task = primerTemplateTask;
    if (!task || task.busy) return;
    try {
      if (task.folder !== String(state.folder || '')) throw new Error('The template belongs to a different Set.');
      var draft = primerTemplateTaskEl('draft').value;
      var references = normalizePrimerReferenceCaptions(task.references);
      var captured = captureCurrentFolderStateSave();
      if (!captured) throw new Error('The Set is not available for saving.');
      // Persist the explicit draft with the existing Set snapshot writer.
      // Until its receipt succeeds, the saved template and references remain unchanged.
      captured.snapshot.primer.template = draft;
      captured.snapshot.primer.referenceCaptions = references;
      task.saving = true;
      setPrimerTemplateTaskBusy(false,task.modelReady);
      primerTemplateTaskEl('status').textContent = 'Writing template…';
      cancelPendingFolderStateSave(captured.folderPath);
      if (!await writeCapturedFolderState(captured)) throw new Error('Caption Template could not be saved. Your draft is retained.');
      task.applied = true;
      if (task.folder === String(state.folder || '') && primerTemplateTask === task) {
        setPrimerTemplateFromDashboard(draft,references,true);
        if (task.onWrite) task.onWrite();
        if (document.getElementById('task-conversation-modal').contains(primerTemplateTaskEl('result'))) window.setDirectorChatOpen(false);
      }
      setStatus('Caption Template saved.');
    } catch(error) {
      primerTemplateTaskEl('status').textContent = String(error.message || error);
      report(error);
    } finally {
      task.saving = false;
      if (primerTemplateTask === task) setPrimerTemplateTaskBusy(false,task.modelReady);
    }
  };
}

function getCaptionAssistMissingGroups(mediaKey) {
  var assigned = {};
  getChecklistAssignmentEntriesForMediaKey(mediaKey).forEach(function (entry) {
    var group = String(entry && entry.requirement || '').trim().toLowerCase();
    var term = String(entry && entry.term || '').trim();
    if (group && term) assigned[group] = true;
  });
  return (Array.isArray(checklistItems) ? checklistItems : []).filter(function (label) {
    var key = String(label || '').trim().toLowerCase();
    if (!key || assigned[key]) return false;
    var reviewed = isChecklistRequirementCheckedForMediaKey(mediaKey, label);
    return !reviewed;
  });
}

// The caption can express this position naturally without repeating the tag verbatim.
// Keep this allowance narrow: it must still describe a hand placed on a hip.
function captionAssistAnnotationAppearsInCaption(captionText, term) {
  if (captionContainsTagWithAllowances(captionText, term)) return true;
  var normalized = String(term || '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  // A narrow visual synonym, not a general semantic matcher.
  // Negated descriptions must not silently satisfy a selected annotation.
  if (normalized === 'nail polish on fingers') {
    var nailsCaption = canonicalizeMatchText(captionText);
    var negated = /\b(?:not|never|no) (?:painted|polished) (?:finger ?nails|nails)\b/.test(nailsCaption) ||
      /\b(?:finger ?nails|nails) (?:are|were) not (?:painted|polished)\b/.test(nailsCaption);
    if (!negated && /\b(?:(?:painted|polished) (?:finger ?nails|nails)|(?:finger ?nails|nails) (?:are|were) (?:painted|polished))\b/.test(nailsCaption)) {
      return true;
    }
  }
  if (normalized !== 'hand on hip' && normalized !== 'hand on hips' &&
      normalized !== 'hands on hips') return false;
  return /\b(?:one |a |her |his |their |left |right )?hands?\s+(?:is |are )?(?:on|resting on)\s+(?:(?:her|his|their|the|a)\s+)?hips?\b/i.test(String(captionText || ''));
}

function getCaptionAssistOmittedCorrections(mediaKey, captionText, assignments, tags) {
  var seen = {};
  var omitted = [];
  (Array.isArray(assignments) ? assignments : []).forEach(function (entry) {
    var group = String(entry && entry.group || '').trim();
    var term = String(entry && entry.term || '').trim();
    if (!term) return;
    if (checklistGroupTermAppearsInCaptionText(group, term, mediaKey, captionText) ||
        captionAssistAnnotationAppearsInCaption(captionText, term)) return;
    var key = (group + '\n' + term).toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    omitted.push({
      group: group,
      term: term,
      note: 'Selected annotation is missing from the current caption.'
    });
  });
  (Array.isArray(tags) ? tags : []).forEach(function (value) {
    var term = String(value || '').trim();
    if (!term || captionAssistAnnotationAppearsInCaption(captionText, term)) return;
    var key = ('\n' + term).toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    omitted.push({
      group: '',
      term: term,
      note: 'Selected tag is missing from the current caption.'
    });
  });
  return omitted;
}

function getCaptionAssistOmittedAssignments(mediaKey, captionText, assignments, tags) {
  return getCaptionAssistOmittedCorrections(mediaKey, captionText, assignments, tags).map(function (entry) {
    return entry.group ? (entry.group + ' — ' + entry.term) : entry.term;
  });
}

function getCaptionAssistDraftForMediaItem(mediaItem) {
  var mediaKey = mediaItem && mediaItem.key;
  if (!mediaKey) throw new Error('Caption Assist requires a selected media item.');
  if (state && state.currentItem && state.currentItem.key === mediaKey && ui && ui.editorEl) {
    return String(ui.editorEl.value || '').trim();
  }
  var savedCaption = String(mediaItem.caption || '');
  if (savedCaption.trim()) return savedCaption.trim();
  return String(buildAutoPrimer(mediaItem.fileName, mediaKey) || '').trim();
}

function captionAssistSightFingerprint(sight) {
  if (!sight || !sight.description) return '';
  var source = JSON.stringify([sight.model || '', sight.description, sight.inventory || {}]);
  var hash = 2166136261;
  for (var i = 0; i < source.length; i += 1)
    hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}

function captionAssistGuidanceStatus(guidance, changed, reviewMode, pending) {
  if (reviewMode) return '';
  if (changed) return pending ? 'Guidance changed · review when this request finishes.' :
    'Guidance changed · Refresh Caption to use current instructions.';
  return String(guidance || '').trim() ? 'Caption Assist guidance active' : '';
}

function captionAssistGuidanceSignature(request) {
  return request && request.captionGuidance
    ? JSON.stringify([request.captionGuidance, request.trainingFocus || '']) : '';
}

function captionAssistRequestFingerprint(mediaItem, request) {
  return JSON.stringify({
    mediaKey: String(mediaItem && mediaItem.key || ''),
    request: request || {}
  });
}

function buildCaptionAssistRequest(mediaItem, preparation) {
  var mediaKey = mediaItem && mediaItem.key;
  if (!mediaKey) throw new Error('Caption Assist requires a selected media item.');

  var assignments = getChecklistAssignmentEntriesForMediaKey(mediaKey).map(function (entry) {
    return {
      group: String(entry.requirement || '').trim(),
      alias: getRequirementGroupAlias(entry.requirement),
      key: normalizeRequirementPrimerKey(entry.requirement),
      term: String(entry.term || '').trim()
    };
  }).filter(function (entry) {
    return !!entry.term;
  });

  var requiredPhraseEl = document.getElementById('stats-required-phrase');
  var primer = statsGetPrimerOptionsFromDom();
  var request = {
    model: getDirectorModelPreference('webcap.director.model'),
    assignments: assignments,
    tags: getUnscopedTagsForMediaKey(mediaKey),
    requiredPhrase: requiredPhraseEl ? String(requiredPhraseEl.value || '').trim() : '',
    template: primer.template,
    referenceCaptions: primer.referenceCaptions,
    renderedPrimer: buildPrimerFromConfig(mediaItem.fileName, mediaKey, primer),
    draft: preparation ? preparation.draft : getCaptionAssistDraftForMediaItem(mediaItem),
    openSight: mediaItem.metadata && mediaItem.metadata.vision_sight || null
  };
  var guidance = String(state.setCaptionGuidance || '').trim();
  if (guidance) {
    request.captionGuidance = guidance;
    request.trainingFocus = String(state.setTrainingFocus || '').trim();
  }
  // Only first-time, untagged items with Sight: an unedited auto-Primer is
  // structure guidance, NOT an authored draft to preserve. Mature paths stay unchanged.
  var autoPrimer = String(buildAutoPrimer(mediaItem.fileName, mediaKey) || '').trim();
  if (!preparation && !assignments.length && !request.tags.length && !String(mediaItem.caption || '').trim() &&
      request.openSight && String(request.openSight.description || '').trim() &&
      (!request.draft.trim() || request.draft.trim() === autoPrimer)) {
    request.draft = '';
    request.sightLed = true;
  }
  return request;
}

// Capture all Set-dependent inputs while the Set is open. The server owns
// admitted work; no later navigation or DOM state participates in preparation.
function captureCaptionPreparationInput(item, savedOnly) {
  var autoPrimer = String(buildAutoPrimer(item.fileName, item.key) || '').trim();
  var sourceCaption = String(item.caption || '');
  var draft = savedOnly ? (sourceCaption.trim() || autoPrimer) : getCaptionAssistDraftForMediaItem(item);
  // An untouched blank editor and its automatic primer represent the same baseline.
  if (!sourceCaption.trim() && !draft.trim()) draft = autoPrimer;
  var request = captionAssistRequestWithMismatchHints(item, buildCaptionAssistRequest(item, {draft:draft}));
  delete request.openSight;
  var saved = captionAssistSavedCandidatesByMedia[item.key];
  // An existing draft belongs to the author. Prepare its enrichment only
  // when its evidence still matches; never regenerate or replace it.
  if (saved && (saved.sourceCaption !== sourceCaption ||
      saved.annotationsAtGeneration !== JSON.stringify([request.assignments, request.tags]) ||
      (saved.guidanceAtGeneration || '') !== captionAssistGuidanceSignature(request) ||
      (saved.model && saved.model !== request.model) ||
      (saved.sightFingerprint && saved.sightFingerprint !== captionAssistSightFingerprint(item.metadata && item.metadata.vision_sight)))) return null;
  return {media:item.fileName, sourceCaption:sourceCaption, autoPrimer:autoPrimer,
    savedText:saved ? saved.text : '', visionModel:String(getCaptionVisionModelId() || ''),
    request:request};
}

function forgetPreparedCaption(folder, file) {
  return captionAssistRequestJson('/caption/prepare',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({operation:'forget',folder:folder,media:file})
  }).catch(function(err){reportConsoleError('Prepared caption cleanup',err);});
}

function newCaptionPreparationOwner() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function releaseCaptionPreparation(owner) {
  if (!owner) return Promise.resolve(false);
  return captionAssistRequestJson('/caption/prepare', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({operation:'release',owner:owner})
  }).catch(function (err) { reportConsoleError('Caption preparation cancellation',err); });
}

function lookupCaptionPreparation(folder, input) {
  if (!input) return Promise.resolve({});
  return captionAssistRequestJson('/caption/prepare', {
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({operation:'lookup',folder:folder,item:input})
  });
}

function captionPreparationCandidate(item, prepared, request, prefetched) {
  return {
    mediaKey:item.key, text:prepared.text, prefetched:prefetched, model:request.model,
    sourceCaption:String(item.caption || ''),
    sightFingerprint:captionAssistSightFingerprint(prepared.sight),
    annotationsAtGeneration:JSON.stringify([request.assignments,request.tags]),
    guidanceAtGeneration:captionAssistGuidanceSignature(request),
    missingGroups:getCaptionAssistMissingGroups(item.key),
    omittedAssignments:getCaptionAssistOmittedAssignments(item.key,prepared.text,request.assignments,request.tags),
    omittedCorrections:getCaptionAssistOmittedCorrections(item.key,prepared.text,request.assignments,request.tags)
  };
}

// A single queue admission/join path serves normal Assist and saved-draft enrichment.
async function resolveCaptionPreparation(item, options) {
  var opts = options || {};
  var cancelled = opts.isCancelled || function () { return false; };
  try {
    var payload = await queueCaptionPreparation([item], opts);
    if (cancelled() || !payload.inputs.length) return null;
    var input = payload.inputs[0], job = payload.jobs[0], failure = null;
    if (job) {
      try {
        await waitForCaptionAssistJob(job, {consume:false, isCancelled:cancelled});
      } catch (err) {
        failure = err;
      }
    }
    if (cancelled()) return null;
    var found = await lookupCaptionPreparation(payload.folder,input);
    if (cancelled()) return null;
    if (!found.prepared) {
      throw failure || new Error('Caption preparation ended without a current draft.');
    }
    if (failure) reportConsoleError('Prepare Captions', failure);
    return {input:input, folder:payload.folder, prepared:found.prepared,
      prefetched:!job || !!job.joined};
  } finally {
    // Also releases a late admission when the view closed while submitting.
    await releaseCaptionPreparation(opts.owner);
  }
}

async function tryPreparedCaption(item, active, owner) {
  var resolved = await resolveCaptionPreparation(item,{
    owner:owner, savedOnly:false, isCancelled:function () { return !active(); }
  });
  if (!active()) return false;
  if (!resolved) throw new Error('No current caption preparation input is available.');
  var input = resolved.input, prepared = resolved.prepared;
  function current() {
    return active() && String(state.folder || '') === resolved.folder && state.currentItem &&
      state.currentItem.key === item.key &&
      JSON.stringify(captureCaptionPreparationInput(state.currentItem,false)) === JSON.stringify(input);
  }
  if (!current() || input.savedText) {
    if (active()) throw new Error('Caption inputs changed during preparation; use Caption Assist to retry.');
    return false;
  }
  // Reuse the normal Sight publication path if Activity hasn't refreshed it yet.
  var existingSight = state.currentItem.metadata && state.currentItem.metadata.vision_sight;
  if (captionAssistSightFingerprint(existingSight) !== captionAssistSightFingerprint(prepared.sight))
    await refreshPreparedCaptionSight(resolved.folder,item.fileName);
  if (!current()) {
    if (active()) throw new Error('Caption inputs changed during preparation; use Caption Assist to retry.');
    return false;
  }
  var latest = buildCaptionAssistRequest(state.currentItem);
  if (captionAssistSightFingerprint(latest.openSight) !== captionAssistSightFingerprint(prepared.sight))
    throw new Error('Sight changed during preparation; use Caption Assist to retry.');
  var candidate = captionPreparationCandidate(state.currentItem,prepared,latest,resolved.prefetched);
  captionAssistCandidate = candidate;
  rememberPreparedCaptionEnrichment(state.currentItem,candidate,prepared);
  persistCaptionAssistCandidate(candidate, false);
  setStatus(resolved.prefetched ? 'Prepared caption ready to review.' : 'AI caption candidate ready.');
  return true;
}

function captionAssistRequestJson(url, options) {
  return fetch(url, options || {}).then(function (response) {
    return response.json().then(function (payload) {
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(payload && payload.error ? payload.error : (response.statusText || 'Caption Assist request failed.'));
      }
      return payload;
    });
  });
}

function waitForCaptionAssistJob(job, options) {
  if (!job || !job.jobId) throw new Error('Caption Assist did not return a queued job.');
  var opts = options || {};
  trackTransientLlmJob(job);
  function poll(current) {
    if (opts.isCancelled && opts.isCancelled()) return Promise.resolve(null);
    var status = String(current.status || '');
    if (status === 'completed') return Promise.resolve(current);
    if (['failed', 'cancelled', 'stopped', 'interrupted'].indexOf(status) !== -1) {
      var error = new Error(current.error || ('Caption Assist job ' + status + '.'));
      error.jobStatus = status;
      throw error;
    }
    return new Promise(function (resolve) { setTimeout(resolve, status === 'queued' ? 2000 : 1200); })
      .then(function () {
        if (opts.isCancelled && opts.isCancelled()) return null;
        return captionAssistRequestJson('/fs/director/job?job=' + encodeURIComponent(current.jobId) + '&consume=' + (opts.consume === false ? '0' : '1'));
      })
      .then(function (payload) {
        if (opts.isCancelled && opts.isCancelled()) return null;
        if (!payload.job) throw new Error('Caption Assist job response is missing its job.');
        trackTransientLlmJob(payload.job);
        return poll(payload.job);
      });
  }
  return poll(job);
}

function cancelCaptionAssistJob(jobId) {
  var id = String(jobId || '').trim();
  if (!id) return Promise.resolve(false);
  return captionAssistRequestJson('/fs/director/job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'cancel_job', jobId: id })
  }).then(function () {
    return true;
  });
}

// A text match is a useful review hint, not proof that a natural-language
// caption lacks the selected fact. Leave new auto-Primer drafts alone.
function getCaptionAssistTagMismatchHints(mediaItem, request) {
  var draft = String(request.draft || '').trim();
  if (!draft || request.sightLed) return [];
  var savedCaption = String(mediaItem.caption || '').trim();
  if (!savedCaption && draft === String(buildAutoPrimer(mediaItem.fileName, mediaItem.key) || '').trim()) {
    return [];
  }
  return getCaptionAssistOmittedCorrections(
    mediaItem.key, draft, request.assignments, request.tags
  ).map(function (entry) {
    return { group: entry.group, term: entry.term };
  });
}

function captionAssistRequestWithMismatchHints(mediaItem, request) {
  if (Object.prototype.hasOwnProperty.call(request, 'corrections')) return request;
  var hints = getCaptionAssistTagMismatchHints(mediaItem,request);
  return hints.length ? Object.assign({},request,{tagMismatches:hints}) : request;
}

function requestCaptionAssistCandidate(mediaItem, request, options) {
  var opts = options || {};
  var sourceMediaKey = String(mediaItem && mediaItem.key || '').trim();
  if (!sourceMediaKey) return Promise.reject(new Error('Caption Assist requires a selected media item.'));
  if (!request || !request.model) return Promise.reject(new Error('Select a Director model before using Caption Assist.'));
  var missingGroups = getCaptionAssistMissingGroups(sourceMediaKey);
  // Explicit candidate repair owns its requested corrections. Otherwise give
  // the Director the text-match gaps in the submitted draft as review hints.
  // Keep the original request unchanged for lookahead fingerprint matching.
  var submittedRequest = captionAssistRequestWithMismatchHints(mediaItem,request);

  return captionAssistRequestJson('/caption/assist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(submittedRequest)
  }).then(function (payload) {
    if (!payload.job || !payload.job.jobId) throw new Error('Caption Assist did not return a queued job.');
    trackTransientLlmJob(payload.job);
    var hookResult = opts.onJob ? opts.onJob(payload.job) : null;
    return Promise.resolve(hookResult).then(function () {
      return waitForCaptionAssistJob(payload.job);
    });
  }).then(function (job) {
    var result = job.result && typeof job.result === 'object' ? job.result : {};
    var nextCaption = String(result.text || '').trim();
    if (!nextCaption) throw new Error('Caption Assist returned an empty caption.');
    return {
      mediaKey: sourceMediaKey,
      text: nextCaption,
      missingGroups: missingGroups,
      omittedAssignments: getCaptionAssistOmittedAssignments(
        sourceMediaKey,
        nextCaption,
        request.assignments,
        request.tags
      ),
      omittedCorrections: getCaptionAssistOmittedCorrections(
        sourceMediaKey,
        nextCaption,
        request.assignments,
        request.tags
      ),
      requestFingerprint: captionAssistRequestFingerprint(mediaItem, request),
      sightFingerprint: captionAssistSightFingerprint(request.openSight),
      annotationsAtGeneration: JSON.stringify([request.assignments, request.tags]),
      guidanceAtGeneration: captionAssistGuidanceSignature(request)
    };
  });
}

function repairCaptionAssistCandidate(corrections) {
  var mediaItem = getPrimerResetCurrentMediaItem();
  var candidate = captionAssistCandidate;
  var cleanCorrections = (Array.isArray(corrections) ? corrections : []).map(function (entry) {
    return {
      group: String(entry && entry.group || '').trim(),
      term: String(entry && entry.term || '').trim(),
      note: String(entry && entry.note || entry && entry.description || '').trim()
    };
  }).filter(function (entry) { return !!entry.term; });

  if (!mediaItem || !candidate || candidate.mediaKey !== mediaItem.key || !cleanCorrections.length) {
    setStatus('No caption correction is available.');
    return Promise.resolve(false);
  }
  if (captionAssistPendingJobId) {
    setStatus('Caption Assist is already running.');
    return Promise.resolve(false);
  }

  var request = buildCaptionAssistRequest(mediaItem);
  request.draft = String(candidate.text || '').trim();
  request.corrections = cleanCorrections;
  if (!request.model) {
    setStatus('Select a Director model before revising the caption.');
    return Promise.resolve(false);
  }

  var sourceMediaKey = mediaItem.key;
  var focusRequest = isFocusedCaptionOpen() ? beginFocusedCaptionRequest(sourceMediaKey) : null;
  if (!focusRequest) captionAssistPresentationMediaKey = sourceMediaKey;
  captionAssistPendingJobId = 'submitting';
  updatePrimerCaptionResetUi();
  setStatus('Caption Assist revising candidate...');
  return cancelCurrentCaptionVision().then(function () {
    return cancelFocusedCaptionPrefetch();
  }).then(function () {
    return requestCaptionAssistCandidate(mediaItem, request, {
      onJob: function (job) {
        if (
          (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) ||
          (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey))
        ) {
          return cancelCaptionAssistJob(String(job.jobId || ''));
        }
        captionAssistPendingJobId = String(job.jobId || '');
        updatePrimerCaptionResetUi();
        setStatus(job.status === 'queued' ? 'Caption repair waiting in the LLM queue...' : 'Caption Assist revising...');
        return null;
      }
    });
  }).then(function (nextCandidate) {
    if (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) return false;
    if (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey)) return false;
    if (!state.currentItem || state.currentItem.key !== sourceMediaKey) {
      setStatus('Caption repair finished, but the selected media item changed; result was not applied.');
      return false;
    }
    nextCandidate.sourceCaption = String(state.currentItem.caption || '');
    nextCandidate.model = request.model;
    captionAssistCandidate = nextCandidate;
    persistCaptionAssistCandidate(nextCandidate, false);
    syncCaptionAssistCandidateUi();
    setStatus(
      nextCandidate.omittedAssignments.length
        ? 'Caption repair still omits selected annotations.'
        : 'Caption repaired.'
    );
    if (isFocusedCaptionOpen()) {
      if (captionVisionEnabled) {
        return maybeRunCaptionVisionForCandidate(nextCandidate).then(function () {
          if (isFocusedCaptionOpen() && state.currentItem && state.currentItem.key === sourceMediaKey) {
            return startFocusedCaptionPrefetch(sourceMediaKey);
          }
          return true;
        });
      }
      return startFocusedCaptionPrefetch(sourceMediaKey);
    }
    return true;
  }).catch(function (err) {
    if (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) return false;
    if (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey)) return false;
    setStatus('Caption repair failed: ' + String(err && err.message ? err.message : err));
    reportConsoleError('Caption Assist', err);
    return false;
  }).then(function (result) {
    if (!focusRequest || isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
      syncFocusedCaptionAfterAssist(sourceMediaKey);
      if (result === true && typeof draftOverride !== 'string' && isFocusedCaptionOpen() &&
          state.currentItem && state.currentItem.key === sourceMediaKey) {
        startFocusedCaptionPrefetch(sourceMediaKey);
      }
    }
    return result;
  }, function (err) {
    if (!focusRequest || isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
      syncFocusedCaptionAfterAssist(sourceMediaKey);
    }
    throw err;
  });
}

function blendFocusedCaptionVisionPhrase(phrase) {
  var mediaItem = getPrimerResetCurrentMediaItem();
  var candidate = captionAssistCandidate;
  var detail = String(phrase || '').trim();
  if (
    !isFocusedCaptionOpen() ||
    !mediaItem ||
    !candidate ||
    candidate.mediaKey !== mediaItem.key ||
    !detail
  ) {
    setStatus('No Vision extra is available to blend.');
    return Promise.resolve(false);
  }
  if (captionAssistPendingJobId) {
    setStatus('Caption Assist is already running.');
    return Promise.resolve(false);
  }

  var request = buildCaptionAssistRequest(mediaItem);
  var currentDraft = String(candidate.text || '').trim();
  request.draft = currentDraft
    ? (currentDraft + (/[.!?]$/.test(currentDraft) ? ' ' : ', ') + detail)
    : detail;
  if (!request.model) {
    setStatus('Select a Director model before blending the Vision extra.');
    return Promise.resolve(false);
  }

  var sourceMediaKey = mediaItem.key;
  var focusRequest = beginFocusedCaptionRequest(sourceMediaKey);
  captionAssistPendingJobId = 'submitting';
  updatePrimerCaptionResetUi();
  setStatus('Blending Vision extra into caption...');

  return cancelCurrentCaptionVision().then(function () {
    return cancelFocusedCaptionPrefetch();
  }).then(function () {
    return requestCaptionAssistCandidate(mediaItem, request, {
      onJob: function (job) {
        if (!isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
          return cancelCaptionAssistJob(String(job.jobId || ''));
        }
        captionAssistPendingJobId = String(job.jobId || '');
        updatePrimerCaptionResetUi();
        setStatus(job.status === 'queued' ? 'Vision extra blend waiting in the LLM queue...' : 'Blending Vision extra...');
        return null;
      }
    });
  }).then(function (nextCandidate) {
    if (!isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) return false;
    if (!state.currentItem || state.currentItem.key !== sourceMediaKey) return false;
    nextCandidate.sourceCaption = String(state.currentItem.caption || '');
    nextCandidate.model = request.model;
    captionAssistCandidate = nextCandidate;
    persistCaptionAssistCandidate(nextCandidate, false);
    syncCaptionAssistCandidateUi();
    setStatus('Vision extra blended.');
    if (captionVisionEnabled) {
      return maybeRunCaptionVisionForCandidate(nextCandidate).then(function () {
        if (isFocusedCaptionOpen() && state.currentItem && state.currentItem.key === sourceMediaKey) {
          return startFocusedCaptionPrefetch(sourceMediaKey);
        }
        return true;
      });
    }
    return startFocusedCaptionPrefetch(sourceMediaKey);
  }).catch(function (err) {
    if (isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      setStatus('Vision extra blend failed: ' + String(err && err.message ? err.message : err));
      reportConsoleError('Caption Assist', err);
    }
    return false;
  }).then(function (result) {
    if (isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
    }
    return result;
  }, function (err) {
    if (isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
    }
    throw err;
  });
}

var captionAssistPreparedLookup = null;
window.addEventListener('webcap:llm-queue-reset', function () {
  cancelFocusedCaptionPrefetch();
  cancelCaptionPreparationLookup();
  if (captionAssistEnrichment && captionAssistEnrichment.owner)
    cancelCaptionAssistEnrichment();
});

function cancelCaptionPreparationLookup() {
  var lookup = captionAssistPreparedLookup;
  captionAssistPreparedLookup = null;
  if (captionAssistPendingJobId === 'prefetch') {
    captionAssistPendingJobId = '';
    updatePrimerCaptionResetUi();
  }
  return lookup ? releaseCaptionPreparation(lookup.owner) : Promise.resolve(false);
}

function runCaptionAssist() {
  var item = getPrimerResetCurrentMediaItem();
  if (!item) return Promise.resolve(false);
  var sourceKey = item.key;
  var startedFocused = isFocusedCaptionOpen();
  if (captionAssistSavedCandidatesByMedia[sourceKey]) {
    if (!startedFocused) captionAssistPresentationMediaKey = sourceKey;
    return Promise.resolve(restoreCaptionAssistCandidate(item));
  }
  if (isCaptionAssistRunning()) {
    setStatus('Caption Assist is already running.');
    return Promise.resolve(false);
  }
  if (!getDirectorModelPreference('webcap.director.model')) {
    setStatus('Select a Director model before using Caption Assist.');
    return Promise.resolve(false);
  }
  var folder = String(state.folder || '');
  var lookupToken = startedFocused ? beginFocusedCaptionRequest(sourceKey).token : null;
  if (!startedFocused) captionAssistPresentationMediaKey = sourceKey;
  var lookup = {owner:newCaptionPreparationOwner()};
  captionAssistPreparedLookup = lookup;
  captionAssistPendingJobId = 'prefetch';
  updatePrimerCaptionResetUi();
  setStatus('Preparing caption and Sight enrichment…');
  function active() {
    return captionAssistPreparedLookup === lookup && captionAssistPendingJobId === 'prefetch' &&
      String(state.folder || '') === folder && state.currentItem &&
      state.currentItem.key === sourceKey && startedFocused === isFocusedCaptionOpen() &&
      (startedFocused ? isFocusedCaptionRequestCurrent(sourceKey, lookupToken) :
        isCaptionAssistPresentationOpenFor(sourceKey));
  }
  return tryPreparedCaption(item,active,lookup.owner).catch(function (err) {
    if (active()) {
      reportConsoleError('Caption Assist preparation',err);
      setStatus('Caption Assist failed: ' + String(err.message || err));
    }
    return false;
  }).then(function (prepared) {
    var stillActive = active();
    if (captionAssistPreparedLookup === lookup) {
      captionAssistPreparedLookup = null;
      if (captionAssistPendingJobId === 'prefetch') captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
    }
    if (!stillActive) return false;
    syncCaptionAssistCandidateUi();
    if (prepared) {
      maybeRunCaptionAssistEnrichment();
      if (startedFocused) startFocusedCaptionPrefetch(sourceKey);
    }
    return prepared;
  });
}

function runCaptionAssistAfterSight(draftOverride) {
  var mediaItem = getPrimerResetCurrentMediaItem();
  if (!mediaItem) {
    setStatus('Select a media item first.');
    return Promise.resolve(false);
  }
  if (captionAssistPendingJobId) {
    setStatus('Caption Assist is already running.');
    return Promise.resolve(false);
  }

  var request = buildCaptionAssistRequest(mediaItem);
  if (typeof draftOverride === 'string') request.draft = draftOverride;
  if (!request.model) {
    setStatus('Select a Director model before using Caption Assist.');
    return Promise.resolve(false);
  }

  var sourceMediaKey = mediaItem.key;
  var focusRequest = isFocusedCaptionOpen() ? beginFocusedCaptionRequest(sourceMediaKey) : null;
  if (!focusRequest) captionAssistPresentationMediaKey = sourceMediaKey;
  captionAssistPendingJobId = 'submitting';
  updatePrimerCaptionResetUi();
  setStatus('Caption Assist queued...');
  return requestCaptionAssistCandidate(mediaItem, request, {
    onJob: function (job) {
      if (
        (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) ||
        (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey))
      ) {
        return cancelCaptionAssistJob(String(job.jobId || ''));
      }
      captionAssistPendingJobId = String(job.jobId || '');
      updatePrimerCaptionResetUi();
      setStatus(job.status === 'queued' ? 'Caption Assist waiting in the LLM queue...' : 'Caption Assist writing...');
      return null;
    }
  }).then(function (candidate) {
    if (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) return false;
    if (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey)) return false;
    if (!state.currentItem || state.currentItem.key !== sourceMediaKey) {
      if (!focusRequest) closeCaptionAssistPresentation();
      setStatus('Caption Assist finished, but the selected media item changed; result was not applied.');
      return false;
    }
    candidate.sourceCaption = String(state.currentItem.caption || '');
    candidate.model = request.model;
    captionAssistCandidate = candidate;
    persistCaptionAssistCandidate(candidate, false);
    syncCaptionAssistCandidateUi();
    setStatus(
      candidate.omittedAssignments.length
        ? 'Caption draft has selected annotations to reconcile.'
        : 'AI caption candidate ready.'
    );
    // Recheck Vision stays explicit; normal caption preparation uses shared lookahead.

    return true;
  }).catch(function (err) {
    if (focusRequest && !isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) return false;
    if (!focusRequest && !isCaptionAssistPresentationOpenFor(sourceMediaKey)) return false;
    if (!focusRequest && typeof draftOverride !== 'string') closeCaptionAssistPresentation();
    reportConsoleError('Caption Assist', err);
    setStatus('Caption Assist failed: ' + String(err && err.message ? err.message : err));
    return false;
  }).then(function (result) {
    if (!focusRequest || isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
      syncFocusedCaptionAfterAssist(sourceMediaKey);
      if (result === true) maybeRunCaptionAssistEnrichment();
      if (result === true && isFocusedCaptionOpen() &&
          state.currentItem && state.currentItem.key === sourceMediaKey) {
        startFocusedCaptionPrefetch(sourceMediaKey);
      }
    }
    return result;
  }, function (err) {
    if (!focusRequest || isFocusedCaptionRequestCurrent(sourceMediaKey, focusRequest.token)) {
      captionAssistPendingJobId = '';
      updatePrimerCaptionResetUi();
      syncFocusedCaptionAfterAssist(sourceMediaKey);
    }
    throw err;
  });
}

window.repairCaptionAssistCandidate = repairCaptionAssistCandidate;
window.blendFocusedCaptionVisionPhrase = blendFocusedCaptionVisionPhrase;

function runCaptionAssistFromUi() {
  return runCaptionAssist();
}

function refreshCaptionAssistFromUi() {
  // Manual Director refresh outranks the next unsubmitted background QA item.
  if (isFocusedQaReviewMode()) {
    return qaFocusReviewInteractiveRefresh(refreshCaptionAssistCurrentCandidate);
  }
  return refreshCaptionAssistCurrentCandidate();
}

function refreshCaptionAssistCurrentCandidate() {
  cancelCaptionAssistEnrichment();
  var item = getPrimerResetCurrentMediaItem();
  var candidate = captionAssistCandidate;
  if (!item || !candidate || candidate.mediaKey !== item.key) {
    throw new Error('Refresh Caption requires a current editable candidate.');
  }
  if (isCaptionAssistRunning()) return Promise.resolve(false);
  // Refresh is user-initiated: reveal the existing job Activity immediately.
  window.openOperationsDrawer('activity');
  var draft = String(candidate.text || '');
  return cancelFocusedCaptionPrefetch().then(function () {
    return cancelCurrentCaptionVision();
  }).then(function () {
    return runCaptionAssistAfterSight(draft);
  });
}

// The editor and docked candidate use one geometry source, without a second editor.
function syncCaptionAssistEditorDock() {
  if (isFocusedCaptionOpen()
    ? !isFocusedQaReviewMode()
    : isCaptionAssistPresentationOpenFor(state.currentItem && state.currentItem.key)) {
    syncCaptionAssistCandidateUi();
  }
}

function wirePrimerCaptionResetUi() {
  var resetBtn = document.getElementById('primer-reset-caption-btn');
  var undoBtn = document.getElementById('primer-undo-reset-caption-btn');
  var applyCaptionBtn = ui && ui.editorApplyPrimerBtn ? ui.editorApplyPrimerBtn : null;
  var captionWandBtn = document.getElementById('editor-caption-wand-btn');
  var candidatePanel = document.getElementById('editor-caption-candidate');
  var candidateUseBtn = document.getElementById('editor-caption-candidate-use');
  var candidateTextEl = document.getElementById('editor-caption-candidate-text');
  var visionPhrasesBtn = document.getElementById('editor-caption-vision-phrases-btn');
  var candidateRegenerateBtn = document.getElementById('editor-caption-candidate-regenerate');
  var candidateDismissBtn = document.getElementById('editor-caption-candidate-dismiss');
  var focusPrevBtn = document.getElementById('editor-caption-focus-prev');
  var focusNextBtn = document.getElementById('editor-caption-focus-next');
  var qaDismissBtn = document.getElementById('editor-caption-qa-dismiss');
  var focusCancelBtn = document.getElementById('editor-caption-focus-cancel');
  if (!resetBtn || !undoBtn || !captionWandBtn || !candidatePanel || !candidateUseBtn || !candidateTextEl || !visionPhrasesBtn || !candidateRegenerateBtn || !candidateDismissBtn || !focusPrevBtn || !focusNextBtn || !qaDismissBtn || !focusCancelBtn) {
    throw new Error('Caption Assist controls are missing.');
  }

  wireCaptionAssistEnrichment();

  if (!window.__captionAssistDockResizeBound) {
    window.__captionAssistDockResizeBound = true;
    window.addEventListener('resize', syncCaptionAssistEditorDock);
  }
  if (!candidateTextEl.__captionAssistEditBound) {
    candidateTextEl.__captionAssistEditBound = true;
    candidateTextEl.addEventListener('input', function () {
      if (!captionAssistCandidate || !state.currentItem) return;
      if (captionAssistCandidate.mediaKey !== state.currentItem.key) return;
      captionAssistCandidate.text = String(candidateTextEl.textContent || '');
      cancelCaptionAssistEnrichment();
      var liveRequest = buildCaptionAssistRequest(state.currentItem);
      captionAssistCandidate.omittedAssignments = getCaptionAssistOmittedAssignments(
        captionAssistCandidate.mediaKey,
        captionAssistCandidate.text,
        liveRequest.assignments,
        liveRequest.tags
      );
      captionAssistCandidate.omittedCorrections = getCaptionAssistOmittedCorrections(
        captionAssistCandidate.mediaKey,
        captionAssistCandidate.text,
        liveRequest.assignments,
        liveRequest.tags
      );
      cancelCurrentCaptionVision();
      clearCaptionVisionResult();
      if (isFocusedCaptionOpen()) {
        resetFocusedCaptionUseArm();
      }
      syncCaptionAssistCandidateUi({draftEdit: true});
    });
  }

  if (!visionPhrasesBtn.__focusedCaptionPhrasesBound) {
    visionPhrasesBtn.__focusedCaptionPhrasesBound = true;
    visionPhrasesBtn.addEventListener('click', function () {
      loadFocusedCaptionVisionPhrases();
    });
  }

  if (!candidateUseBtn.__captionAssistBound) {
    candidateUseBtn.__captionAssistBound = true;
    candidateUseBtn.addEventListener('click', function () {
      if (isFocusedCaptionOpen()) resetFocusedCaptionUseArm();
      useCaptionAssistCandidate();
    });
  }

  if (!candidateRegenerateBtn.__captionAssistBound) {
    candidateRegenerateBtn.__captionAssistBound = true;
    candidateRegenerateBtn.addEventListener('click', function () {
      refreshCaptionAssistFromUi().catch(function (err) {
        reportConsoleError('Refresh Caption', err);
        setStatus('Refresh Caption failed: ' + String(err && err.message || err));
      });
    });
  }

  if (!focusPrevBtn.__captionAssistBound) {
    focusPrevBtn.__captionAssistBound = true;
    focusPrevBtn.addEventListener('click', function () {
      if (isFocusedCaptionOpen()) moveFocusedCaption(-1);
    });
  }
  if (!focusNextBtn.__captionAssistBound) {
    focusNextBtn.__captionAssistBound = true;
    focusNextBtn.addEventListener('click', function () {
      if (isFocusedCaptionOpen()) moveFocusedCaption(1);
    });
  }
  if (!qaDismissBtn.__captionAssistBound) {
    qaDismissBtn.__captionAssistBound = true;
    qaDismissBtn.addEventListener('click', function () {
      if (isFocusedQaReviewMode()) resolveFocusedQaReviewItem('dismissed');
    });
  }
  if (!focusCancelBtn.__captionAssistBound) {
    focusCancelBtn.__captionAssistBound = true;
    focusCancelBtn.addEventListener('click', function () {
      if (!isFocusedCaptionOpen()) {
        cancelCaptionAssistGeneration();
        return;
      }
      cancelFocusedCaptionCurrentRequest().then(function () {
        if (isFocusedCaptionOpen()) {
          syncCaptionAssistCandidateUi();
          setStatus('Focus Caption generation cancelled.');
        }
      });
    });
  }

  if (!candidateDismissBtn.__captionAssistBound) {
    candidateDismissBtn.__captionAssistBound = true;
    candidateDismissBtn.addEventListener('click', function () {
      dismissCaptionAssistCandidate();
    });
  }

  if (!document.__captionAssistEscapeBound) {
    document.__captionAssistEscapeBound = true;
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (isFocusedCaptionOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!stopFocusedCaption('Focus Caption ended.')) return;
        renderFileList();
        return;
      }
      var mediaKey = state && state.currentItem && state.currentItem.key;
      if (!captionAssistCandidate && !isCaptionAssistPresentationOpenFor(mediaKey)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismissCaptionAssistCandidate();
    }, true);
  }

  if (!captionWandBtn.__captionAssistBound) {
    captionWandBtn.__captionAssistBound = true;
    captionWandBtn.addEventListener('click', function () {
      runCaptionAssistFromUi();
    });
  }

  if (!resetBtn.__primerResetBound) {
    resetBtn.__primerResetBound = true;
    resetBtn.addEventListener('click', function () {
      var mediaItem = getPrimerResetCurrentMediaItem();
      if (!mediaItem) {
        setStatus('Select a media item first.');
        return;
      }
      var nextPrimer = buildAutoPrimer(mediaItem.fileName, mediaItem.key) || '';
      var previousText = String((ui && ui.editorEl && ui.editorEl.value) || '');
      if (previousText === nextPrimer) {
        setStatus('Caption already matches primer output (nothing to reset).');
        return;
      }
      primerResetUndoState = {
        mediaKey: mediaItem.key,
        text: previousText
      };
      saveCaptionDirect(state.folder, mediaItem.fileName, '', mediaItem.key)
        .then(function () {
          if (state.currentItem && state.currentItem.key === mediaItem.key) {
            state.currentItem.primerPreviewText = String(nextPrimer || '');
          }
          applyEditorTextAndTriggerInput(nextPrimer);
          refreshCurrentPrimerDerivedUi();
        })
        .catch(function (err) {
          primerResetUndoState = null;
          setStatus(String(err && err.message ? err.message : err));
        });
    });
  }

  if (!undoBtn.__primerResetBound) {
    undoBtn.__primerResetBound = true;
    undoBtn.addEventListener('click', function () {
      var mediaItem = getPrimerResetCurrentMediaItem();
      if (!mediaItem || !primerResetUndoState || primerResetUndoState.mediaKey !== mediaItem.key) {
        setStatus('No reset to undo for this item.');
        updatePrimerCaptionResetUi();
        return;
      }
      var restoreText = String(primerResetUndoState.text || '');
      saveCaptionDirect(state.folder, mediaItem.fileName, restoreText, mediaItem.key)
        .then(function () {
          primerResetUndoState = null;
          applyEditorTextAndTriggerInput(restoreText);
          updatePrimerCaptionResetUi();
        })
        .catch(function (err) {
          setStatus(String(err && err.message ? err.message : err));
        });
    });
  }

  if (applyCaptionBtn && !applyCaptionBtn.__captionApplyBound) {
    applyCaptionBtn.__captionApplyBound = true;
    applyCaptionBtn.addEventListener('click', function (event) {
      var mediaItem = getPrimerResetCurrentMediaItem();
      if (!mediaItem) {
        setStatus('Select a media item first.');
        updatePrimerCaptionResetUi();
        return;
      }
      var textToSave = String((ui && ui.editorEl && ui.editorEl.value) || '');
      var mediaKey = mediaItem.key;
      cancelEditorAutosaveForCaption(state.folder, mediaItem.fileName);
      if (textToSave === String(mediaItem.caption || '')) {
        setCaptionApplyConfirmation(mediaKey, textToSave, 'unchanged');
        setStatus('Caption already saved.');
        if (!event.shiftKey) return;
        return selectNextCaptionlessMediaItem(mediaKey).catch(function (err) {
          setStatus(String(err && err.message ? err.message : err));
        });
      }
      setCaptionApplyConfirmation(mediaKey, textToSave, 'saving');
      saveCaptionDirect(state.folder, mediaItem.fileName, textToSave, mediaItem.key, {
        skipRenderFileList: !!event.shiftKey
      })
        .then(function () {
          primerResetUndoState = null;
          if (state.currentItem && state.currentItem.key === mediaKey && String(ui.editorEl.value || '') === textToSave) {
            setCaptionApplyConfirmation(mediaKey, textToSave, 'saved');
          }
          updatePrimerCaptionResetUi();
          if (!event.shiftKey) return;
          return selectNextCaptionlessMediaItem(mediaKey)
            .then(function (moved) {
              if (!moved) renderFileList();
              return moved;
            })
            .catch(function (err) {
              setStatus(String(err && err.message ? err.message : err));
            });
        })
        .catch(function (err) {
          clearCaptionApplyConfirmation();
          setStatus(String(err && err.message ? err.message : err));
        });
    });
  }

  updatePrimerCaptionResetUi();
}
