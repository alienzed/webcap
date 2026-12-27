/**
 * Sanitize the folder state data by ensuring all fields have valid types and default values.
 * 
 * @param {*} data - The raw folder state data to sanitize
 * 
 * @returns {object} - The sanitized folder state object
 */
// Local overrides of existing primer.keyAliases defaults. These are semantic
// group names; annotation identity and template placeholders use the label.
var requirementGroupAliasOverrides = {};

function getRequirementGroupAlias(label) {
  var key = String(label || '').trim().toLowerCase();
  if (!key) return '';
  if (Object.prototype.hasOwnProperty.call(requirementGroupAliasOverrides, key)) {
    return requirementGroupAliasOverrides[key];
  }
  return String(DEFAULT_REQUIREMENT_PRIMER_KEY_ALIASES[key] || '');
}

function setRequirementGroupAlias(label, alias) {
  var key = String(label || '').trim().toLowerCase();
  if (!key) throw new Error('Group alias requires a group label.');
  var value = String(alias || '').trim().replace(/\s+/g, ' ');
  if (getRequirementGroupAlias(label) === value) return false;
  if (value === String(DEFAULT_REQUIREMENT_PRIMER_KEY_ALIASES[key] || '')) {
    delete requirementGroupAliasOverrides[key];
  } else {
    // Explicit empty values permit clearing shipped defaults.
    requirementGroupAliasOverrides[key] = value;
  }
  saveChecklistToFolderState();
  return true;
}

// Set Variables are selected terms of a named vocabulary group.
function setVariableKey(variable) {
  return variable.group;
}
// Style references are deliberate caption snapshots, not pointers to mutable
// media text. Editing a source caption never silently changes this standard.
function normalizePrimerReferenceCaptions(rows) {
  var seen = new Set();
  return (Array.isArray(rows) ? rows : []).reduce(function (out, row) {
    if (!row || typeof row !== 'object') return out;
    var caption = String(row.caption || '').trim();
    if (!caption || seen.has(caption)) return out;
    seen.add(caption);
    out.push({fileName:String(row.fileName || '').trim(),caption:caption});
    return out;
  }, []);
}

function normalizeSetVariables(rows) {
  var seen = new Set();
  return (Array.isArray(rows) ? rows : []).reduce(function (out, row) {
    var group = String(row && row.group || '').trim();
    if (!group || seen.has(group.toLowerCase())) return out;
    var terms = [], termKeys = new Set();
    (Array.isArray(row.terms) ? row.terms : []).forEach(function (raw) {
      var term = String(raw || '').trim(), key = term.toLowerCase();
      if (term && !termKeys.has(key)) { termKeys.add(key); terms.push(term); }
    });
    if (terms.length) {
      seen.add(group.toLowerCase());
      out.push({group:group, terms:terms, exclusive:!!row.exclusive});
    }
    return out;
  }, []);
}

// Replace just one group's intent; an empty selection removes that variable.
function replaceSetGroupVariable(rows, group, selection) {
  var existing = normalizeSetVariables(rows);
  var replacement = normalizeSetVariables([Object.assign({}, selection, {group:group})])[0];
  var index = existing.findIndex(function (row) { return row.group.toLowerCase() === group.toLowerCase(); });
  if (index >= 0) {
    if (replacement) existing.splice(index, 1, replacement);
    else existing.splice(index, 1);
  } else if (replacement) existing.push(replacement);
  return existing;
}

function setVariableAssignedTerms(item, group) {
  return new Set(getChecklistAssignedTagsForMediaKey(item.key, group).map(function (term) {
    return normalizeChecklistTerm(term).toLowerCase();
  }));
}

function setVariableCoverage(variable, items) {
  var terms = variable.terms.map(function (term, index) {
    return { key: 'term:' + index, label: term, files: [], only: [], color: index };
  });
  var neither = [], multiple = [];
  items.forEach(function (item) {
    var assigned = setVariableAssignedTerms(item, variable.group);
    var matches = terms.filter(function (row) {
      return assigned.has(normalizeChecklistTerm(row.label).toLowerCase());
    });
    matches.forEach(function (row) { row.files.push(item.fileName); });
    if (!matches.length) neither.push(item.fileName);
    else if (matches.length === 1) matches[0].only.push(item.fileName);
    else multiple.push(item.fileName);
  });
  // Exclusive bars partition the population exactly once. Multi-label bars
  // retain independent membership counts; their sum can exceed the scope.
  var rows = terms.map(function (row) {
    return { key: row.key, label: row.label + (variable.exclusive && multiple.length ? ' only' : ''),
      files: variable.exclusive ? row.only : row.files, color: row.color };
  });
  if (variable.exclusive) rows.push({ key: 'multiple', label: 'Multiple', files: multiple, color: 'warning' });
  rows.push({ key: 'neither', label: 'Neither', files: neither,
    color: 'neutral' });
  return { rows: rows, terms: terms, multiple: multiple.length, multipleFiles: multiple };
}

function scheduleSetDefinitionSave() {
  // Explicit Set definition changes should not share the debounce slot with
  // a different folder's subsequent edit.
  return saveFolderStateForCurrentRoot();
}

function sanitizeFolderState(data) {
  var src = data || {};
  var stats = src.stats || {};
  var primer = src.primer || {};
  var mediaFilters = (src.media_filters && typeof src.media_filters === 'object') ? src.media_filters : {};
  var testGenerationSettings = (src.test_generation_settings && typeof src.test_generation_settings === 'object')
    ? src.test_generation_settings
    : {};
  var testGenerationByModel = {};
  if (src.test_generation_by_model && typeof src.test_generation_by_model === 'object' && !Array.isArray(src.test_generation_by_model)) {
    Object.keys(src.test_generation_by_model).forEach(function (modelId) {
      var entry = src.test_generation_by_model[modelId];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
      testGenerationByModel[String(modelId)] = {
        settings: (entry.settings && typeof entry.settings === 'object' && !Array.isArray(entry.settings))
          ? JSON.parse(JSON.stringify(entry.settings))
          : {},
        wildcardIntent: (entry.wildcardIntent && typeof entry.wildcardIntent === 'object' && !Array.isArray(entry.wildcardIntent))
          ? JSON.parse(JSON.stringify(entry.wildcardIntent))
          : null
      };
    });
  }
  var testGenerationMegapixels = Number(testGenerationSettings.megapixels);
  var testGenerationDuration = Number(testGenerationSettings.duration);
  var testGenerationSelectedFiles = Array.isArray(testGenerationSettings.selectedFiles)
    ? Array.from(new Set(testGenerationSettings.selectedFiles
        .map(function (fileName) { return String(fileName || '').trim(); })
        .filter(Boolean)))
    : null;
  var reviewRulesValue = Array.isArray(stats.reviewRules)
    ? JSON.parse(JSON.stringify(stats.reviewRules))
    : (typeof stats.reviewRules === 'string' ? String(stats.reviewRules) : []);
  var primerMappingsValue = Array.isArray(primer.mappings)
    ? JSON.parse(JSON.stringify(primer.mappings))
    : (typeof primer.mappings === 'string' ? String(primer.mappings) : []);
  var keyAliases = {};
  if (primer.keyAliases && typeof primer.keyAliases === 'object' && !Array.isArray(primer.keyAliases)) {
    Object.keys(primer.keyAliases).forEach(function (label) {
      var key = String(label || '').trim().toLowerCase();
      if (!key || typeof primer.keyAliases[label] !== 'string') return;
      keyAliases[key] = primer.keyAliases[label].trim().replace(/\s+/g, ' ').slice(0, 120);
    });
  }
  var candidates = {};
  if (src.caption_assist_candidates && typeof src.caption_assist_candidates === 'object' && !Array.isArray(src.caption_assist_candidates)) {
    Object.keys(src.caption_assist_candidates).forEach(function (mediaKey) {
      var value = src.caption_assist_candidates[mediaKey];
      if (!mediaKey || !value || typeof value !== 'object' || typeof value.text !== 'string') return;
      candidates[mediaKey] = {
        text: value.text,
        annotationsAtGeneration: String(value.annotationsAtGeneration || ''),
        sourceCaption: String(value.sourceCaption || ''),
        model: String(value.model || ''),
        sightFingerprint: String(value.sightFingerprint || ''),
        guidanceAtGeneration: String(value.guidanceAtGeneration || '')
      };
    });
  }
  var reviewedKeys = Array.isArray(src.reviewedKeys) ? src.reviewedKeys : [];
  reviewedKeys = reviewedKeys.map(function (key) { return String(key || ''); }).filter(Boolean);
  var captionHiddenRequirements = Array.isArray(src.caption_hidden_requirements)
    ? Array.from(new Set(src.caption_hidden_requirements
        .map(function (label) { return String(label || '').trim(); })
        .filter(Boolean)))
    : [];
  function sanitizeStringListMap(rawMap) {
    var cleanMap = {};
    if (!rawMap || typeof rawMap !== 'object') return cleanMap;
    Object.keys(rawMap).forEach(function (rawKey) {
      var key = String(rawKey || '').trim();
      if (!key) return;
      var seen = {};
      var values = (Array.isArray(rawMap[rawKey]) ? rawMap[rawKey] : [])
        .map(function (value) { return String(value || '').trim().replace(/\s+/g, ' '); })
        .filter(function (value) {
          var low = value.toLowerCase();
          if (!value || seen[low]) return false;
          seen[low] = true;
          return true;
        });
      if (values.length) cleanMap[key] = values;
    });
    return cleanMap;
  }
  var tagMap = sanitizeStringListMap(src.caption_tags_by_media);
  var groupTagsByMedia = {};
  if (src.caption_group_tags_by_media && typeof src.caption_group_tags_by_media === 'object') {
    Object.keys(src.caption_group_tags_by_media).forEach(function (rawMediaKey) {
      var mediaKey = String(rawMediaKey || '').trim();
      var rawGroups = src.caption_group_tags_by_media[rawMediaKey];
      if (!mediaKey || !rawGroups || typeof rawGroups !== 'object' || Array.isArray(rawGroups)) return;
      var cleanGroups = sanitizeStringListMap(rawGroups);
      if (Object.keys(cleanGroups).length) groupTagsByMedia[mediaKey] = cleanGroups;
    });
  }
  var ratingsByMedia = {};
  if (typeof src.ratings_by_media === 'object' && src.ratings_by_media) {
    Object.keys(src.ratings_by_media).forEach(function (mediaKey) {
      var n = Number(src.ratings_by_media[mediaKey]);
      if (!isFinite(n)) return;
      var rating = Math.max(1, Math.min(5, Math.round(n)));
      ratingsByMedia[String(mediaKey || '')] = rating;
    });
  }
  var mutatedMediaKeys = Array.isArray(src.mutated_media_keys) ? src.mutated_media_keys : [];
  mutatedMediaKeys = Array.from(new Set(mutatedMediaKeys
    .map(function (key) { return String(key || '').trim(); })
    .filter(Boolean)));
  function sanitizeAffixEntry(entry, allowEmpty) {
    if (!entry || typeof entry !== 'object') return null;
    var prefix = String(entry.prefix || '').trim();
    var suffix = String(entry.suffix || '').trim();
    if (!allowEmpty && !prefix && !suffix) return null;
    return { prefix: prefix, suffix: suffix };
  }
  function sanitizeAffixMap(rawMap, allowEmpty) {
    var cleanMap = {};
    if (typeof rawMap !== 'object' || !rawMap) return cleanMap;
    Object.keys(rawMap).forEach(function (termKey) {
      var key = String(termKey || '').trim().toLowerCase();
      var entry = sanitizeAffixEntry(rawMap[termKey], !!allowEmpty);
      if (!key || !entry) return;
      cleanMap[key] = entry;
    });
    return cleanMap;
  }
  function sanitizeGroupAffixMap(rawMap, allowEmpty) {
    var out = {};
    if (!rawMap || typeof rawMap !== 'object') return out;
    Object.keys(rawMap).forEach(function (rawGroup) {
      var group = String(rawGroup || '').trim();
      if (!group) return;
      var byTerm = sanitizeAffixMap(rawMap[rawGroup], !!allowEmpty);
      if (Object.keys(byTerm).length) out[group] = byTerm;
    });
    return out;
  }
  var captionTermWrappers = sanitizeAffixMap(src.caption_term_wrappers || src.caption_term_affixes, false);
  var captionTermDescriptorDefaults = sanitizeAffixMap(src.caption_term_descriptor_defaults, false);
  var captionGroupTermWrappers = sanitizeGroupAffixMap(src.caption_group_term_wrappers, false);
  var captionGroupTermDescriptorDefaults = sanitizeGroupAffixMap(src.caption_group_term_descriptor_defaults, false);
  var captionGroupPrimerSeparators = {};
  if (src.caption_group_primer_separators && typeof src.caption_group_primer_separators === 'object' && !Array.isArray(src.caption_group_primer_separators)) {
    Object.keys(src.caption_group_primer_separators).forEach(function (rawGroup) {
      var group = String(rawGroup || '').trim();
      if (!group) return;
      captionGroupPrimerSeparators[group] = String(src.caption_group_primer_separators[rawGroup] === undefined || src.caption_group_primer_separators[rawGroup] === null
        ? ''
        : src.caption_group_primer_separators[rawGroup]).replace(/\r?\n/g, ' ').slice(0, 40);
    });
  }
  var captionGroupPrimerPrecedence = {};
  if (src.caption_group_primer_precedence && typeof src.caption_group_primer_precedence === 'object' && !Array.isArray(src.caption_group_primer_precedence)) {
    Object.keys(src.caption_group_primer_precedence).forEach(function (rawGroup) {
      var group = String(rawGroup || '').trim();
      var rawBeforeMap = src.caption_group_primer_precedence[rawGroup];
      if (!group || !rawBeforeMap || typeof rawBeforeMap !== 'object' || Array.isArray(rawBeforeMap)) return;
      var cleanBeforeMap = {};
      Object.keys(rawBeforeMap).forEach(function (rawBefore) {
        var before = String(rawBefore || '').trim().toLowerCase();
        var rawAfterMap = rawBeforeMap[rawBefore];
        if (!before || !rawAfterMap || typeof rawAfterMap !== 'object' || Array.isArray(rawAfterMap)) return;
        var cleanAfterMap = {};
        Object.keys(rawAfterMap).forEach(function (rawAfter) {
          var after = String(rawAfter || '').trim().toLowerCase();
          if (!after || after === before || rawAfterMap[rawAfter] !== true) return;
          cleanAfterMap[after] = true;
        });
        if (Object.keys(cleanAfterMap).length) cleanBeforeMap[before] = cleanAfterMap;
      });
      if (Object.keys(cleanBeforeMap).length) captionGroupPrimerPrecedence[group] = cleanBeforeMap;
    });
  }
  var descriptorSnapshotMediaKeys = new Set(
    Array.isArray(src.caption_group_term_descriptor_snapshot_media_keys)
      ? src.caption_group_term_descriptor_snapshot_media_keys
          .map(function (mediaKey) { return String(mediaKey || '').trim(); })
          .filter(Boolean)
      : []
  );
  var captionGroupTermDescriptorsByMedia = {};
  if (src.caption_group_term_descriptors_by_media && typeof src.caption_group_term_descriptors_by_media === 'object') {
    Object.keys(src.caption_group_term_descriptors_by_media).forEach(function (mediaKey) {
      var key = String(mediaKey || '').trim();
      if (!key) return;
      // Any legacy per-media descriptor map means this caption had an explicit
      // descriptor snapshot, including maps whose entries were all empty.
      descriptorSnapshotMediaKeys.add(key);
      var cleanMap = sanitizeGroupAffixMap(src.caption_group_term_descriptors_by_media[mediaKey], false);
      if (Object.keys(cleanMap).length) captionGroupTermDescriptorsByMedia[key] = cleanMap;
    });
  }
  var mediaFilterStars = Array.isArray(mediaFilters.stars) ? mediaFilters.stars : [];
  mediaFilterStars = mediaFilterStars
    .map(function (value) { return String(value || '').trim().toLowerCase(); })
    .filter(function (value) {
      return value === 'no_star' || /^[1-5]$/.test(value);
    });
  mediaFilterStars = Array.from(new Set(mediaFilterStars));
  var mediaFilterFlags = Array.isArray(mediaFilters.flags) ? mediaFilters.flags : [];
  mediaFilterFlags = mediaFilterFlags
    .map(function (value) { return String(value || '').trim().toLowerCase(); })
    .filter(function (value) {
      return value === 'no_flag' || value === 'red' || value === 'yellow' || value === 'orange' || value === 'green' || value === 'blue';
    });
  mediaFilterFlags = Array.from(new Set(mediaFilterFlags));
  return {
    version: FOLDER_STATE_VERSION,
    set_training_focus: typeof src.set_training_focus === 'string' ? src.set_training_focus.trim().slice(0, 240) : null,
    set_variables: normalizeSetVariables(src.set_variables),
    set_caption_guidance: typeof src.set_caption_guidance === 'string' ? src.set_caption_guidance.trim() : '',
    stats: {
      requiredPhrase: String(stats.requiredPhrase || ''),
      reviewRules: reviewRulesValue
    },
    primer: {
      template: String(primer.template || ''),
      referenceCaptions: normalizePrimerReferenceCaptions(primer.referenceCaptions),
      mappings: primerMappingsValue,
      keyAliases: keyAliases
    },
    reviewedKeys: reviewedKeys,
    caption_assist_candidates: candidates,
    flags: (typeof src.flags === 'object' && src.flags) ? src.flags : {},
    caption_requirements: Array.isArray(src.caption_requirements) ? src.caption_requirements.slice() : getDefaultRequirementItems().slice(),
    caption_hidden_requirements: captionHiddenRequirements,
    caption_requirements_checked: (typeof src.caption_requirements_checked === 'object' && src.caption_requirements_checked) ? JSON.parse(JSON.stringify(src.caption_requirements_checked)) : {},
    caption_requirement_keywords: (typeof src.caption_requirement_keywords === 'object' && src.caption_requirement_keywords) ? JSON.parse(JSON.stringify(src.caption_requirement_keywords)) : {},
    caption_term_wrappers: captionTermWrappers,
    caption_term_descriptor_defaults: captionTermDescriptorDefaults,
    caption_group_tags_by_media: groupTagsByMedia,
    caption_group_term_wrappers: captionGroupTermWrappers,
    caption_group_term_descriptor_defaults: captionGroupTermDescriptorDefaults,
    caption_group_term_descriptors_by_media: captionGroupTermDescriptorsByMedia,
    caption_group_term_descriptor_snapshot_media_keys: Array.from(descriptorSnapshotMediaKeys),
    caption_group_primer_separators: captionGroupPrimerSeparators,
    caption_group_primer_precedence: captionGroupPrimerPrecedence,
    caption_set_notes: String(src.caption_set_notes || ''),
    test_generation_settings: {
      aspectRatio: String(testGenerationSettings.aspectRatio || ''),
      megapixels: isFinite(testGenerationMegapixels) && testGenerationMegapixels > 0 ? testGenerationMegapixels : null,
      duration: isFinite(testGenerationDuration) && testGenerationDuration > 0 ? testGenerationDuration : null,
      selectedFiles: testGenerationSelectedFiles
    },
    test_generation_by_model: testGenerationByModel,
    annotate_strip_visible: !!src.annotate_strip_visible,
    caption_helper_panel_collapsed: !!src.caption_helper_panel_collapsed,
    media_filters: {
      text: String(mediaFilters.text || ''),
      missing_captions_only: !!mediaFilters.missing_captions_only,
      captioned_only: !!mediaFilters.captioned_only,
      reviewed_only: !!mediaFilters.reviewed_only,
      unreviewed_only: !!mediaFilters.unreviewed_only,
      tag_mismatch_only: !!mediaFilters.tag_mismatch_only,
      invalid_ar_only: !!mediaFilters.invalid_ar_only,
      stars: mediaFilterStars,
      flags: mediaFilterFlags
    },
    caption_tags_by_media: tagMap,
    ratings_by_media: ratingsByMedia,
    mutated_media_keys: mutatedMediaKeys
  };
}

/**
 * Save the folder state to the server.
 * 
 * @param {string} folderPath - The relative path from the FS root ('' for root)
 * @param {*} folderState - The folder state to save
 * 
 * @returns {Promise<boolean>} - Resolves to true if successful, false otherwise
 */
var folderStateWriteChains = {};
// Stats, templates and Set definition share one folder snapshot. A pending
// older snapshot must not replace a newer explicit edit, or another Set's save.
var folderStatePendingSaves = new Map();

function cancelPendingFolderStateSave(folderPath) {
  var timer = folderStatePendingSaves.get(folderPath);
  if (timer === undefined) return;
  clearTimeout(timer);
  folderStatePendingSaves.delete(folderPath);
}

function scheduleFolderStateSnapshotSave() {
  var capturedSave = captureCurrentFolderStateSave();
  if (!capturedSave) return;
  var folderPath = capturedSave.folderPath;
  cancelPendingFolderStateSave(folderPath);
  var timer = setTimeout(function () {
    folderStatePendingSaves.delete(folderPath);
    writeCapturedFolderState(capturedSave);
  }, 600);
  folderStatePendingSaves.set(folderPath, timer);
}

function captureCurrentFolderStateSave() {
  var folderPath = String((state && state.folder) || '');
  if (!state || !state.folderStateWritable) {
    var blockedError = new Error('Folder state save blocked because the current folder state was not loaded successfully.');
    console.error(blockedError);
    setStatus('FOLDER STATE SAVE BLOCKED: reload the folder after fixing its state-file error.');
    return null;
  }
  return {
    folderPath: folderPath,
    snapshot: snapshotFolderStateFromDom()
  };
}

function writeCapturedFolderState(capturedSave) {
  if (!capturedSave) return Promise.resolve(false);
  return writeFolderStateFile(capturedSave.folderPath, capturedSave.snapshot, {
    allowOffCurrentFolder: true
  });
}

function saveMediaAnnotationState(mediaKey) {
  var targetFolder = String((state && state.folder) || '');
  var key = String(mediaKey || '').trim();
  if (!key) return Promise.reject(new Error('Media annotation save requires a media key.'));

  var payload = {
    folder: targetFolder,
    mediaKey: key,
    groupTags: (checklistAssignmentsByMedia[key] && typeof checklistAssignmentsByMedia[key] === 'object')
      ? checklistAssignmentsByMedia[key]
      : {},
    unscopedTags: Array.isArray(captionItemTagsByMedia[key]) ? captionItemTagsByMedia[key] : [],
    checkedRequirements: (checklistCheckedByMedia[key] && typeof checklistCheckedByMedia[key] === 'object')
      ? checklistCheckedByMedia[key]
      : {},
    descriptors: (checklistTermDescriptorsByMedia[key] && typeof checklistTermDescriptorsByMedia[key] === 'object')
      ? checklistTermDescriptorsByMedia[key]
      : {},
    descriptorSnapshot: checklistTermDescriptorSnapshotMediaKeys.has(key),
    reviewed: !!(state.reviewedSet && state.reviewedSet.has(key))
  };

  var performWrite = function () {
    return fetch('/fs/folder_state/media_annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (response) {
      return response.json().then(function (result) {
        if (!response.ok || !result || result.ok === false) {
          throw new Error(result && result.error ? result.error : 'Failed to save media annotation state.');
        }
        qaInputsUpdated();
        return true;
      });
    });
  };

  var previousWrite = folderStateWriteChains[targetFolder] || Promise.resolve();
  var queuedWrite = previousWrite.catch(function () {
    return false;
  }).then(performWrite).catch(function (err) {
    console.error('[webcap] MEDIA ANNOTATION STATE SAVE FAILED:', err);
    setStatus('MEDIA ANNOTATION STATE SAVE FAILED: ' + (err && err.message ? err.message : err));
    return false;
  });
  folderStateWriteChains[targetFolder] = queuedWrite;
  queuedWrite.then(function () {
    if (folderStateWriteChains[targetFolder] === queuedWrite) {
      delete folderStateWriteChains[targetFolder];
    }
  }, function () {
    if (folderStateWriteChains[targetFolder] === queuedWrite) {
      delete folderStateWriteChains[targetFolder];
    }
  });
  return queuedWrite;
}


function setMediaRating(folderPath, mediaKey, rating) {
  var targetFolder = String(folderPath || '');
  var key = String(mediaKey || '').trim();
  if (!key) return Promise.reject(new Error('Media rating requires a media key.'));

  var performWrite = function () {
    return fetch('/fs/folder_state/rating', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder: targetFolder,
        mediaKey: key,
        rating: rating
      })
    }).then(function (response) {
      return response.json().then(function (payload) {
        if (!response.ok || !payload || payload.ok === false) {
          throw new Error(payload && payload.error ? payload.error : 'Failed to save media rating.');
        }
        return payload;
      });
    });
  };

  var previousWrite = folderStateWriteChains[targetFolder] || Promise.resolve();
  var queuedWrite = previousWrite.catch(function () {
    return false;
  }).then(performWrite);
  folderStateWriteChains[targetFolder] = queuedWrite;
  queuedWrite.then(function () {
    if (folderStateWriteChains[targetFolder] === queuedWrite) {
      delete folderStateWriteChains[targetFolder];
    }
  }, function () {
    if (folderStateWriteChains[targetFolder] === queuedWrite) {
      delete folderStateWriteChains[targetFolder];
    }
  });
  return queuedWrite;
}

async function writeFolderStateFile(folderPath, folderState, options) {
  // folderPath: relative path from FS root ('' for root)
  var opts = options || {};
  debugLog('[writeFolderStateFile] Saving folder state.');
  if ((!opts.allowOffCurrentFolder && !state.folderStateWritable) ||
      (!opts.allowOffCurrentFolder && String(folderPath || '') !== String(state.folder || ''))) {
    var blockedError = new Error('Folder state save blocked because the current folder state was not loaded successfully.');
    console.error(blockedError);
    setStatus('FOLDER STATE SAVE BLOCKED: reload the folder after fixing its state-file error.');
    return false;
  }
  var performWrite = async function () {
    try {
      const payload = { folder: folderPath, state: folderState };
      debugLog('[writeFolderStateFile] Sending save request.');
      const resp = await fetch('/fs/folder_state/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      debugLog('[writeFolderStateFile] Response status:', resp.status);
      if (!resp.ok) {
        var errorPayload = {};
        try {
          errorPayload = await resp.json();
        } catch (_folderStateErrorParseFailure) {
          // The HTTP status remains useful when the response is not JSON.
        }
        throw new Error((errorPayload && errorPayload.error) || ('Failed to save folder state (' + resp.status + ')'));
      }
      return true;
    } catch (err) {
      console.error('[webcap] FOLDER STATE SAVE BLOCKED:', err);
      setStatus('FOLDER STATE SAVE BLOCKED: ' + (err && err.message ? err.message : err));
      return false;
    }
  };
  var previousWrite = folderStateWriteChains[folderPath] || Promise.resolve();
  var queuedWrite = previousWrite.catch(function () {
    return false;
  }).then(performWrite);
  folderStateWriteChains[folderPath] = queuedWrite;
  queuedWrite.then(function () {
    if (folderStateWriteChains[folderPath] === queuedWrite) {
      delete folderStateWriteChains[folderPath];
    }
  });
  return queuedWrite;
}

/**
 * Snapshot the current folder state from the DOM.
 * 
 * @returns {object} - The sanitized folder state object
 */
function snapshotFolderStateFromDom() {
  // IMPORTANT: If you add new fields to the folder state, you MUST include them here
  // so they are persisted. This function must snapshot ALL fields that should be saved.
  var stats = getOptionsFromDom();
  var primer = statsGetPrimerOptionsFromDom();
  primer.keyAliases = Object.assign({}, requirementGroupAliasOverrides);
  // Folder state is authoritative. The visible list can be filtered, empty, or
  // temporarily replaced by SuperSet results; none of those states authorizes
  // removing unrelated associations from disk.
  var reviewedKeys = Array.from(state.reviewedSet || []).map(function (key) {
    return String(key || '').trim();
  }).filter(Boolean).sort();
  var flags = (typeof state.flags === 'object' && state.flags)
    ? JSON.parse(JSON.stringify(state.flags))
    : {};
  var tagsByMedia = {};
  var srcTagsByMedia = (typeof window.captionItemTagsByMedia === 'object' && window.captionItemTagsByMedia)
    ? window.captionItemTagsByMedia
    : {};
  Object.keys(srcTagsByMedia).forEach(function (k) {
    var list = Array.isArray(srcTagsByMedia[k]) ? srcTagsByMedia[k] : [];
    if (list.length) {
      tagsByMedia[k] = list.slice();
    }
  });
  var ratingsByMedia = {};
  var srcRatingsByMedia = (typeof state.ratings === 'object' && state.ratings) ? state.ratings : {};
  Object.keys(srcRatingsByMedia).forEach(function (k) {
    var n = Number(srcRatingsByMedia[k]);
    if (!isFinite(n)) return;
    var rating = Math.max(1, Math.min(5, Math.round(n)));
    ratingsByMedia[k] = rating;
  });
  var mutatedKeys = Array.from(state.mutatedSet || [])
    .map(function (k) { return String(k || '').trim(); })
    .filter(Boolean)
    .sort();
  var mediaFilters = {
    text: String((ui.filterEl && ui.filterEl.value) || ''),
    missing_captions_only: !!(ui.advancedFilterMissingCaptionsEl && ui.advancedFilterMissingCaptionsEl.checked),
    captioned_only: !!(ui.advancedFilterCaptionedEl && ui.advancedFilterCaptionedEl.checked),
    reviewed_only: !!(ui.advancedFilterReviewedEl && ui.advancedFilterReviewedEl.checked),
    unreviewed_only: !!(ui.advancedFilterUnreviewedEl && ui.advancedFilterUnreviewedEl.checked),
    tag_mismatch_only: !!(ui.advancedFilterUntaggedEl && ui.advancedFilterUntaggedEl.checked),
    invalid_ar_only: !!(ui.advancedFilterInvalidArEl && ui.advancedFilterInvalidArEl.checked),
    stars: (typeof getAdvancedStarFilterValues === 'function') ? getAdvancedStarFilterValues() : [],
    flags: (typeof getAdvancedFlagFilterValues === 'function') ? getAdvancedFlagFilterValues() : []
  };
  // Add new fields here as needed
  return sanitizeFolderState({
    stats: stats,
    set_training_focus: state.setTrainingFocus,
    set_caption_guidance: state.setCaptionGuidance,
    set_variables: state.setVariables,
    primer: primer,
    reviewedKeys: reviewedKeys,
    caption_assist_candidates: captionAssistSavedCandidatesByMedia,
    flags: flags,
    caption_requirements: (typeof window.checklistItems !== 'undefined') ? window.checklistItems.slice() : undefined,
    caption_hidden_requirements: (typeof getChecklistHiddenRequirements === 'function') ? getChecklistHiddenRequirements() : [],
    caption_requirements_checked: (typeof window.checklistCheckedByMedia !== 'undefined') ? window.checklistCheckedByMedia : undefined,
    caption_requirement_keywords: (typeof window.checklistKeywordsByItem !== 'undefined') ? window.checklistKeywordsByItem : undefined,
    caption_term_wrappers: (typeof window.checklistTermWrappersByKey !== 'undefined') ? window.checklistTermWrappersByKey : undefined,
    caption_term_descriptor_defaults: (typeof window.checklistTermDescriptorDefaultsByKey !== 'undefined') ? window.checklistTermDescriptorDefaultsByKey : undefined,
    caption_group_tags_by_media: (typeof window.checklistAssignmentsByMedia !== 'undefined') ? window.checklistAssignmentsByMedia : undefined,
    caption_group_term_wrappers: (typeof window.checklistTermWrappersByGroup !== 'undefined') ? window.checklistTermWrappersByGroup : undefined,
    caption_group_term_descriptor_defaults: (typeof window.checklistTermDescriptorDefaultsByGroup !== 'undefined') ? window.checklistTermDescriptorDefaultsByGroup : undefined,
    caption_group_term_descriptors_by_media: (typeof window.checklistTermDescriptorsByMedia !== 'undefined') ? window.checklistTermDescriptorsByMedia : undefined,
    caption_group_term_descriptor_snapshot_media_keys: (typeof window.checklistTermDescriptorSnapshotMediaKeys !== 'undefined')
      ? Array.from(window.checklistTermDescriptorSnapshotMediaKeys)
      : [],
    caption_group_primer_separators: (typeof window.checklistPrimerSeparatorsByGroup !== 'undefined') ? window.checklistPrimerSeparatorsByGroup : undefined,
    caption_group_primer_precedence: (typeof window.checklistPrimerPrecedenceByGroup !== 'undefined') ? window.checklistPrimerPrecedenceByGroup : undefined,
    caption_set_notes: String(window.captionHelperNotes || ''),
    test_generation_settings: (state.testGenerationSettings && typeof state.testGenerationSettings === 'object')
      ? JSON.parse(JSON.stringify(state.testGenerationSettings))
      : {},
    test_generation_by_model: (state.testGenerationByModel && typeof state.testGenerationByModel === 'object')
      ? JSON.parse(JSON.stringify(state.testGenerationByModel))
      : {},
    annotate_strip_visible: !!window.annotateStripVisible,
    caption_helper_panel_collapsed: !!window.captionHelperPanelCollapsed,
    media_filters: mediaFilters,
    caption_tags_by_media: tagsByMedia,
    ratings_by_media: ratingsByMedia,
    mutated_media_keys: mutatedKeys
  });
}

/**
 * Apply the given folder state to the DOM and global state.
 * 
 * @param {*} folderState 
 * 
 * @return
 */
function applyFolderStateToDom(folderState) {
  // IMPORTANT: If you add new fields to the folder state, you MUST handle them here
  // so they are restored to both the global state and the UI. This function must apply ALL fields.
  var clean = sanitizeFolderState(folderState);
  state.setTrainingFocus = clean.set_training_focus;
  state.setCaptionGuidance = clean.set_caption_guidance;
  state.setVariables = clean.set_variables;
  requirementGroupAliasOverrides = Object.assign({}, clean.primer.keyAliases);
  captionAssistSavedCandidatesByMedia = Object.assign({}, clean.caption_assist_candidates);
  singleItemTagAssistReset();
  var hasSavedPrimerTemplate = !!(
    folderState &&
    folderState.primer &&
    Object.prototype.hasOwnProperty.call(folderState.primer, 'template')
  );
  state.folderHasSavedPrimerTemplate = hasSavedPrimerTemplate;
  state.primerReferenceCaptions = clean.primer.referenceCaptions;
  // Restore reviewedSet from reviewedKeys for persistence
  if (Array.isArray(clean.reviewedKeys)) {
    state.reviewedSet = new Set(clean.reviewedKeys);
  }
  // Restore flags from loaded state
  if (clean.flags) {
    state.flags = clean.flags;
  }
  state.ratings = (clean && clean.ratings_by_media && typeof clean.ratings_by_media === 'object')
    ? clean.ratings_by_media
    : {};
  state.testGenerationSettings = (clean.test_generation_settings && typeof clean.test_generation_settings === 'object')
    ? JSON.parse(JSON.stringify(clean.test_generation_settings))
    : {};
  state.testGenerationByModel = (clean.test_generation_by_model && typeof clean.test_generation_by_model === 'object')
    ? JSON.parse(JSON.stringify(clean.test_generation_by_model))
    : {};
  state.mutatedSet = new Set(Array.isArray(clean.mutated_media_keys) ? clean.mutated_media_keys : []);
  state.mutatedByMediaSource = {};
  state.mutatedSet.forEach(function (key) {
    state.mutatedByMediaSource[key] = 'best_effort';
  });
  // Restore stats and primer fields to DOM
  var requiredPhraseEl = document.getElementById('stats-required-phrase');
  var templateEl = document.getElementById('primer-template');

  if (requiredPhraseEl) {
    requiredPhraseEl.value = clean.stats.requiredPhrase;
  }
  loadReviewRulesRows(clean.stats.reviewRules);
  
  if (templateEl) {
    templateEl.value = hasSavedPrimerTemplate ? clean.primer.template : getDefaultPrimerTemplate(clean.caption_requirements);
  }
  if (typeof resetPrimerTemplateSectionCollapsed === 'function') {
    resetPrimerTemplateSectionCollapsed();
  }
  if (ui.filterEl) {
    ui.filterEl.value = String((clean.media_filters && clean.media_filters.text) || '');
  }
  if (ui.advancedFilterMissingCaptionsEl) {
    ui.advancedFilterMissingCaptionsEl.checked = !!(clean.media_filters && clean.media_filters.missing_captions_only);
  }
  if (ui.advancedFilterCaptionedEl) {
    ui.advancedFilterCaptionedEl.checked = !!(clean.media_filters && clean.media_filters.captioned_only);
  }
  if (ui.advancedFilterReviewedEl) {
    ui.advancedFilterReviewedEl.checked = !!(clean.media_filters && clean.media_filters.reviewed_only);
  }
  if (ui.advancedFilterUnreviewedEl) {
    ui.advancedFilterUnreviewedEl.checked = !!(clean.media_filters && clean.media_filters.unreviewed_only);
  }
  if (ui.advancedFilterUntaggedEl) {
    ui.advancedFilterUntaggedEl.checked = !!(clean.media_filters && clean.media_filters.tag_mismatch_only);
  }
  if (ui.advancedFilterInvalidArEl) {
    ui.advancedFilterInvalidArEl.checked = !!(clean.media_filters && clean.media_filters.invalid_ar_only);
  }
  if (ui.advancedFilterSupersetEl) {
    ui.advancedFilterSupersetEl.checked = false;
  }
  state.supersetArmed = false;
  if (ui.advancedFilterStarsEl) {
    var starSelections = new Set(Array.isArray(clean.media_filters && clean.media_filters.stars) ? clean.media_filters.stars : []);
    Array.prototype.forEach.call(ui.advancedFilterStarsEl.querySelectorAll('input[type="checkbox"]'), function (input) {
      input.checked = starSelections.has(String(input.value || '').trim().toLowerCase());
    });
  }
  if (ui.advancedFilterFlagEl) {
    var flagSelections = new Set(Array.isArray(clean.media_filters && clean.media_filters.flags) ? clean.media_filters.flags : []);
    Array.prototype.forEach.call(ui.advancedFilterFlagEl.querySelectorAll('input[type="checkbox"]'), function (input) {
      input.checked = flagSelections.has(String(input.value || '').trim().toLowerCase());
    });
  }
  updateSuperSetControls();
  // Add new field restoration logic here as needed
  return clean;
}

/**
 * Save the current folder state for the current root folder.
 * 
 * @returns {Promise<void>} - Resolves when the save is complete
 */
async function saveFolderStateForCurrentRoot() {
  var capturedSave = captureCurrentFolderStateSave();
  if (!capturedSave) return false;
  cancelPendingFolderStateSave(capturedSave.folderPath);
  return writeCapturedFolderState(capturedSave);
}


function renderMultilineTemplate(template, values) {
  var rendered = String(template || '').replace(/\{([^{}]+)\}/g, function (_, rawInner) {
    var inner = String(rawInner || '');
    var conditional = inner.split('|');
    if (conditional.length === 2 || conditional.length === 3) {
      var conditionalPrefix = '';
      var conditionalKey = '';
      var conditionalSuffix = '';
      if (conditional.length === 2) {
        conditionalKey = String(conditional[0] || '').trim().toLowerCase();
        conditionalSuffix = String(conditional[1] || '');
      } else {
        conditionalPrefix = String(conditional[0] || '');
        conditionalKey = String(conditional[1] || '').trim().toLowerCase();
        conditionalSuffix = String(conditional[2] || '');
      }
      if (!conditionalKey || !values.hasOwnProperty(conditionalKey)) return '';
      var conditionalValue = String(values[conditionalKey] || '').trim();
      if (!conditionalValue) return '';
      return conditionalPrefix + conditionalValue + conditionalSuffix;
    }

    var key = '';
    var prefix = '';
    var suffix = '';
    // Support conditional punctuation by allowing non-key chars around key:
    // {view,} => "front,"
    // {,view} => ",front"
    // { (view) } => " (front) "
    var punctuated = inner.match(/^([^A-Za-z0-9_]*)([A-Za-z0-9_]+)([^A-Za-z0-9_]*)$/);
    if (punctuated) {
      prefix = punctuated[1] || '';
      key = String(punctuated[2] || '').toLowerCase();
      suffix = punctuated[3] || '';
    } else {
      key = String(inner || '').trim().toLowerCase();
    }
    if (!key || !values.hasOwnProperty(key)) return '';
    var value = String(values[key] || '').trim();
    if (!value) return '';
    return prefix + value + suffix;
  });

  rendered = rendered
    .split(/\r?\n/)
    .map(function (line) { return line.replace(/[ \t]+$/g, ''); })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return rendered;
}

function normalizeRequirementPrimerKey(requirementLabel) {
  return String(requirementLabel || '').trim().toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
}

function parseRequirementKeywordList(raw) {
  return String(raw || '')
    .split(',')
    .map(function (part) { return String(part || '').trim(); })
    .filter(Boolean);
}

function escapeRegex(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textContainsWholeToken(text, token) {
  var hay = String(text || '').toLowerCase();
  var needle = String(token || '').trim().toLowerCase();
  if (!hay || !needle) return false;
  var pattern = new RegExp('(^|[^a-z0-9])' + escapeRegex(needle) + '(?=$|[^a-z0-9])', 'i');
  return pattern.test(hay);
}

function textMatchesNormalizedText(text, token) {
  var hay = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  var needle = String(token || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!hay || !needle) return false;
  return hay === needle;
}

function countTokenWords(text) {
  var words = String(text || '').toLowerCase().match(/[a-z0-9]+/g);
  return words ? words.length : 0;
}

function removeSubsumedPrimerValues(values) {
  if (!Array.isArray(values) || values.length < 2) return Array.isArray(values) ? values.slice() : [];
  var normalized = values.map(function (value) { return String(value || '').trim().toLowerCase(); });
  var keep = values.map(function () { return true; });
  for (var i = 0; i < normalized.length; i++) {
    var current = normalized[i];
    if (!current) {
      keep[i] = false;
      continue;
    }
    var currentWordCount = countTokenWords(current);
    for (var j = 0; j < normalized.length; j++) {
      if (i === j) continue;
      var candidate = normalized[j];
      if (!candidate || candidate === current) continue;
      var candidateWordCount = countTokenWords(candidate);
      if (candidateWordCount <= currentWordCount) continue;
      if (textContainsWholeToken(candidate, current)) {
        keep[i] = false;
        break;
      }
    }
  }
  return values.filter(function (_, idx) { return keep[idx]; });
}

function getRequirementDefaultPrimerMappings() {
  var requirements = (
    typeof checklistItems !== 'undefined' &&
    Array.isArray(checklistItems) &&
    checklistItems.length
  )
    ? checklistItems.slice()
    : getDefaultRequirementItems().slice();
  var keywordsByRequirement = (
    typeof checklistKeywordsByItem === 'object' &&
    checklistKeywordsByItem
  )
    ? checklistKeywordsByItem
    : {};
  var rows = [];
  var seen = {};
  var defaultsByItem = getDefaultRequirementKeywordsByItem();
  var requirementScope = 'tag';
  if (
    typeof MAPPINGS_SYSTEM_DEFAULTS === 'object' &&
    MAPPINGS_SYSTEM_DEFAULTS &&
    MAPPINGS_SYSTEM_DEFAULTS.primer &&
    MAPPINGS_SYSTEM_DEFAULTS.primer.requirementDefaultScope
  ) {
    var configuredScope = String(MAPPINGS_SYSTEM_DEFAULTS.primer.requirementDefaultScope || '').toLowerCase();
    if (configuredScope === 'file' || configuredScope === 'tag') {
      requirementScope = configuredScope;
    }
  }

  requirements.forEach(function (requirement) {
    var key = normalizeRequirementPrimerKey(requirement);
    if (!key) return;
    var keywords = [];
    if (typeof getChecklistKeywordTermsForRequirement === 'function') {
      keywords = getChecklistKeywordTermsForRequirement(requirement);
    } else {
      var rawKeywords = String(keywordsByRequirement[requirement] || '').trim();
      if (!rawKeywords) {
        rawKeywords = String(defaultsByItem[requirement] || '').trim();
      }
      keywords = parseRequirementKeywordList(rawKeywords);
    }
    keywords.forEach(function (keyword) {
      var token = String(keyword || '').trim().toLowerCase();
      if (!token) return;
      var dedupeKey = key + '::' + token;
      if (seen[dedupeKey]) return;
      seen[dedupeKey] = true;
      rows.push({
        scope: requirementScope,
        token: token,
        key: key,
        value: keyword,
        enabled: true
      });
    });
  });

  return rows;
}

function buildPrimerFromConfig(fileName, mediaKey, config) {
  var template = String(config && config.template || '');
  if (!template.trim()) return '';

  var valuesByKey = {};
  var seenValueByKey = {};
  var fileNorm = String(fileName || '').toLowerCase();

  function pushValue(key, value) {
    var normalizedKey = String(key || '').trim().toLowerCase();
    var outputValue = String(value || '').trim();
    if (!normalizedKey || !outputValue) return;
    if (!valuesByKey[normalizedKey]) {
      valuesByKey[normalizedKey] = [];
      seenValueByKey[normalizedKey] = {};
    }
    var dedupeValue = outputValue.toLowerCase();
    if (seenValueByKey[normalizedKey][dedupeValue]) return;
    seenValueByKey[normalizedKey][dedupeValue] = true;
    valuesByKey[normalizedKey].push(outputValue);
  }

  if (mediaKey && typeof getChecklistAssignmentEntriesForMediaKey === 'function') {
    var entriesByRequirement = {};
    getChecklistAssignmentEntriesForMediaKey(mediaKey).forEach(function (entry) {
      var requirement = String(entry.requirement || '').trim();
      if (!requirement) return;
      if (!entriesByRequirement[requirement]) entriesByRequirement[requirement] = [];
      entriesByRequirement[requirement].push(entry);
    });
    Object.keys(entriesByRequirement).forEach(function (requirement) {
      var entries = entriesByRequirement[requirement];
      if (typeof sortChecklistPrimerEntriesForRequirement === 'function') {
        entries = sortChecklistPrimerEntriesForRequirement(requirement, entries);
      }
      entries.forEach(function (entry) {
        var key = normalizeRequirementPrimerKey(entry.requirement);
        var value = renderChecklistGroupTermWithAffixes(entry.requirement, entry.term, mediaKey) || entry.term;
        pushValue(key, value);
      });
    });
  }

  var mediaTags = [];
  if (mediaKey && typeof getUnscopedTagsForMediaKey === 'function') {
    mediaTags = getUnscopedTagsForMediaKey(mediaKey).map(function (tag) {
      return String(tag || '').toLowerCase();
    });
  }

  var customRows = (typeof getPrimerMappingsRows === 'function') ? getPrimerMappingsRows() : [];
  customRows.forEach(function (rawRow) {
    var row = rawRow || {};
    if (row.enabled === false) return;
    var scope = String(row.scope || 'file').toLowerCase();
    var token = String(row.token || '').trim().toLowerCase();
    var key = String(row.key || '').trim().toLowerCase();
    var value = String(row.value || '').trim();
    if (!value) value = token;
    if (!token || !key) return;
    var matched = scope === 'tag'
      ? mediaTags.some(function (tagValue) { return textMatchesNormalizedText(tagValue, token); })
      : textContainsWholeToken(fileNorm, token);
    if (!matched) return;
    pushValue(key, value);
  });

  var values = {};
  Object.keys(valuesByKey).forEach(function (key) {
    var separator = ', ';
    if (typeof checklistItems !== 'undefined' && Array.isArray(checklistItems)) {
      for (var i = 0; i < checklistItems.length; i += 1) {
        if (normalizeRequirementPrimerKey(checklistItems[i]) !== key) continue;
        if (typeof getChecklistPrimerSeparatorForRequirement === 'function') {
          separator = getChecklistPrimerSeparatorForRequirement(checklistItems[i]);
        }
        break;
      }
    }
    values[key] = removeSubsumedPrimerValues(valuesByKey[key]).join(separator);
  });
  return renderMultilineTemplate(template, values);
}
