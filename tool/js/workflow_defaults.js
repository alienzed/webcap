var workflowDefaultsEditor = null;

// All three generation surfaces consume the same catalogue. Settings reloads
// just their mode controls after a successful mutation, never their drafts.
function workflowModeLabel(modes, id) {
  var item = (modes || []).find(function (mode) { return mode.id === id; });
  return item ? item.label : ({
    classic: 'Classic', pika: 'Pika HD', pika_flex: 'Pika Flex', quality: 'Quality',
    no_turbo: 'Quality', lightx2v: 'LightX2V', turbo: 'PDMD (retired)', krea2: 'Krea2'
  }[id] || id);
}
function workflowModeOptions(modes, selected, escapeHtml) {
  modes = modes || [];
  var result = modes.map(function (mode) {
    return '<option value="' + escapeHtml(mode.id) + '"' + (mode.id === selected ? ' selected' : '') +
      '>' + (mode.custom ? '✎ ' : '') + escapeHtml(mode.label) + '</option>';
  });
  if (selected && !modes.some(function (mode) { return mode.id === selected; })) {
    result.push('<option value="' + escapeHtml(selected) + '" selected disabled>' +
      escapeHtml(selected === 'turbo' ? 'PDMD (retired)' : 'Unavailable · ' + selected) + '</option>');
  }
  return result.join('');
}
function workflowModeRefresh(catalogue) {
  var available = catalogue.filter(function (mode) { return !mode.error; });
  window.updateGenerateWorkflowModes(available);
  window.updateTestWorkflowModes(available);
  window.updateStoryboardWorkflowModes(available);
}

function workflowDefaultsOpen() {
  if (workflowDefaultsEditor) return;
  var picker = document.getElementById('workflow-defaults-select');
  var fields = document.getElementById('workflow-defaults-fields');
  var formTab = document.getElementById('workflow-defaults-form-tab');
  var jsonTab = document.getElementById('workflow-defaults-json-tab');
  var bindingsTab = document.getElementById('workflow-defaults-bindings-tab');
  var duplicate = document.getElementById('workflow-defaults-duplicate');
  var editor = document.getElementById('workflow-defaults-json');
  var source = document.getElementById('workflow-defaults-source');
  var status = document.getElementById('workflow-defaults-status');
  var save = document.getElementById('workflow-defaults-save');
  var reset = document.getElementById('workflow-defaults-reset');
  var reload = document.getElementById('workflow-defaults-reload');
  var state = { details: null, draft: null, changes: {}, view: 'form', busy: false, mutating: false };
  workflowDefaultsEditor = state;
  var alive = function () { return workflowDefaultsEditor === state; };
  var endpoint = function () { return '/app/workflows/' + encodeURIComponent(picker.value); };
  var dirty = function () {
    return !!state.draft && (Object.keys(state.changes).length > 0 ||
      (state.view === 'json' ? editor.value : state.draft.json) !== state.details.json ||
      (state.view === 'bindings' ? editor.value : state.draft.bindings) !== state.details.bindings);
  };
  function draftPayload(action) {
    return { action: action, revision: state.details.revision,
      json: state.view === 'json' ? editor.value : state.draft.json,
      bindings: state.view === 'bindings' ? editor.value : state.draft.bindings, changes: state.changes };
  }
  state.canDiscard = function () {
    return !state.mutating && (!dirty() || window.confirm('Discard unsaved workflow changes?'));
  };

  function message(text, error, report = true) {
    status.textContent = text || '';
    status.style.color = error ? '#b91c1c' : '';
    if (error && report) {
      window.reportConsoleError('Workflow defaults', new Error(text));
    }
  }

  function controls() {
    picker.disabled = state.busy || !picker.options.length;
    reload.disabled = state.busy || !picker.value;
    save.disabled = state.busy || !state.details || !dirty();
    reset.disabled = state.busy || !state.details || state.details.kind === 'factory';
    duplicate.disabled = state.busy || !state.draft;
    save.textContent = state.details && state.details.kind === 'custom' ? 'Save mode' : 'Save as new mode';
    formTab.disabled = jsonTab.disabled = bindingsTab.disabled = state.busy || !state.draft;
    formTab.setAttribute('aria-pressed', String(state.view === 'form'));
    jsonTab.setAttribute('aria-pressed', String(state.view === 'json'));
    bindingsTab.setAttribute('aria-pressed', String(state.view === 'bindings'));
    fields.hidden = state.view !== 'form';
    editor.hidden = state.view === 'form';
    editor.disabled = state.busy || !state.draft;
    fields.querySelectorAll('input, button, select').forEach(function (input) { input.disabled = state.busy; });
  }

  function render(details) {
    state.details = details;
    state.changes = {};
    state.draft = details;
    editor.value = details.json || '';
    fields.replaceChildren();
    source.textContent = (details.kind === 'factory' ? 'Factory · Save as a new mode to customize. ' :
      details.kind === 'legacy' ? 'Local legacy graph · Save as a new mode to customize. ' : 'Custom mode · ') + details.path;
    if (details.error) {
      if (state.view === 'form' && !details.fields.length) state.view = 'json';
      message(details.error, true, false);
    }
    renderView();
  }

  function renderView() {
    fields.replaceChildren();
    if (state.view !== 'form') {
      editor.value = state.view === 'bindings' ? state.draft.bindings : state.draft.json;
      editor.setAttribute('aria-label', state.view === 'bindings' ? 'WebCap bindings JSON' : 'ComfyUI API workflow JSON');
      controls();
      return;
    }
    var draft = state.draft;
    var groups = new Map();
    draft.fields.forEach(function (field, index) {
      if (!groups.has(field.group)) {
        var section = document.createElement('section');
        section.className = 'app-settings-section';
        var title = document.createElement('div');
        title.className = 'app-settings-section-title';
        title.textContent = field.group;
        var grid = document.createElement('div');
        grid.className = 'app-settings-form-grid';
        section.append(title, grid);
        fields.append(section);
        groups.set(field.group, grid);
      }
      var label = document.createElement('div');
      label.className = 'app-settings-field' + (field.kind === 'text' || field.kind === 'sigmas' ? ' app-settings-field-wide' : '');
      var caption = document.createElement('label');
      caption.className = 'app-settings-field-label';
      caption.textContent = field.label;
      var input = document.createElement(field.kind === 'enum' ? 'select' : 'input');
      input.id = 'workflow-defaults-value-' + index;
      caption.htmlFor = input.id;
      if (field.kind !== 'enum') input.type = field.kind === 'boolean' ? 'checkbox' :
        (field.kind === 'integer' || field.kind === 'number' ? 'number' : 'text');
      if (input.type === 'number') input.step = field.kind === 'integer' ? '1' : 'any';
      if (input.type === 'checkbox') input.checked = field.value === true;
      else if (field.kind === 'enum') {
        field.enumOptions.forEach(function (choice, i) {
          var option = document.createElement('option');
          option.value = String(i);
          option.textContent = choice.label;
          option.selected = choice.value === field.value;
          input.append(option);
        });
      } else input.value = field.value;
      function changed() {
        var value = field.kind === 'enum' ? field.enumOptions[Number(input.value)].value : input.type === 'checkbox' ? input.checked :
          (input.type === 'number' ? (input.value === '' ? null : Number(input.value)) : input.value);
        if (value === field.value) delete state.changes[field.id];
        else state.changes[field.id] = value;
        controls();
      }
      input.addEventListener('input', changed);
      label.append(caption);
      if (field.choices) addPicker(label, input, field, changed);
      else label.append(input);
      groups.get(field.group).append(label);
    });
    controls();
  }

  // Native list and a visible browse action; the editable current value stays
  // available even if ComfyUI is offline or does not know a custom asset yet.
  function addPicker(label, input, field, changed) {
    var row = document.createElement('div');
    row.className = 'workflow-defaults-picker-row';
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Browse…';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', 'Browse ' + field.label);
    row.append(input, button);
    var panel = document.createElement('div');
    panel.className = 'workflow-defaults-picker-panel';
    panel.hidden = true;
    var search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Filter available choices…';
    search.setAttribute('aria-label', 'Filter ' + field.label);
    var list = document.createElement('select');
    list.size = 6;
    list.setAttribute('aria-label', 'Available ' + field.label);
    var info = document.createElement('div');
    info.className = 'app-settings-help';
    panel.append(search, list, info);
    label.append(row, panel);
    var names = null;
    var loading = false;

    function populate() {
      list.replaceChildren();
      var query = search.value.toLowerCase();
      var matching = names.filter(function (name) { return name.toLowerCase().includes(query); });
      matching.forEach(function (name) {
        var option = document.createElement('option');
        option.value = option.textContent = name;
        list.append(option);
      });
      list.value = input.value;
      info.textContent = matching.length ? '' : 'No matching choices.';
    }

    function toggle(open) {
      panel.hidden = !open;
      button.textContent = open ? 'Close list' : 'Browse…';
      button.setAttribute('aria-expanded', String(open));
    }
    button.onclick = function () {
      toggle(panel.hidden);
      if (panel.hidden) return;
      search.focus();
      if (names || loading) return;
      loading = true;
      info.textContent = 'Loading ComfyUI choices…';
      HttpModule.get(endpoint() + '?node=' + encodeURIComponent(field.choices[0]) +
        '&input=' + encodeURIComponent(field.choices[1]), function (code, body) {
        if (!alive() || !fields.contains(panel)) return;
        loading = false;
        if (code !== 200) {
          info.textContent = 'Choices unavailable. Enter a value manually or reopen to retry.';
          message(getErrorMessage(body, 'ComfyUI choices unavailable.'), true);
          return;
        }
        names = JSON.parse(body).choices;
        populate();
      });
    };
    search.oninput = function () { if (names) populate(); };
    list.onchange = function () {
      if (list.value) { input.value = list.value; changed(); }
    };
    list.ondblclick = function () { if (list.value) { toggle(false); button.focus(); } };
    list.onkeydown = function (event) {
      if (event.key === 'Enter' && list.value) {
        event.preventDefault();
        toggle(false);
        button.focus();
      }
    };
  }

  function changeView(view) {
    if (state.busy || !state.draft || view === state.view) return;
    // Apply draft edits via the same server parser/field extraction as Save,
    // without touching disk or involving ComfyUI.
    if (!Object.keys(state.changes).length &&
        (state.view === 'form' || editor.value === (state.view === 'json' ? state.draft.json : state.draft.bindings))) {
      state.view = view;
      renderView();
      return;
    }
    state.busy = true;
    controls();
    HttpModule.postJson(endpoint(), draftPayload('preview'), function (code, body) {
      if (!alive()) return;
      state.busy = false;
      if (code !== 200) {
        message(getErrorMessage(body, 'Could not read workflow draft.'), true, code !== 400);
        controls();
        return;
      }
      state.draft = JSON.parse(body);
      state.changes = {};
      state.view = view;
      message(state.draft.error || '', !!state.draft.error, false);
      renderView();
    });
  }
  formTab.onclick = function () { changeView('form'); };
  jsonTab.onclick = function () { changeView('json'); };
  bindingsTab.onclick = function () { changeView('bindings'); };
  editor.oninput = controls;

  function requestDetails(payload) {
    state.busy = true;
    state.mutating = !!payload;
    controls();
    message(payload ? 'Updating workflow...' : 'Loading workflow...');
    var callback = function (code, body) {
      if (!alive()) return;
      state.busy = false;
      state.mutating = false;
      if (code !== 200) {
        message(getErrorMessage(body, 'Could not load or update workflow.'), true, code !== 400);
        controls();
        return;
      }
      var response = JSON.parse(body);
      if (payload) {
        loadCatalogue(response.id || '', true, payload.action === 'delete' ? 'Custom mode deleted.' : 'Mode saved.');
      } else {
        message('');
        render(response);
      }
    };
    if (payload) HttpModule.postJson(endpoint(), payload, callback);
    else {
      state.details = null;
      state.draft = null;
      editor.value = '';
      state.changes = {};
      fields.replaceChildren();
      source.textContent = '';
      controls();
      HttpModule.get(endpoint(), callback);
    }
  }

  picker.onchange = function () {
    if (!state.canDiscard()) {
      if (state.details) picker.value = state.details.id;
      return;
    }
    requestDetails();
  };
  reload.onclick = function () { if (state.canDiscard()) requestDetails(); };
  function saveMode(copy) {
    if (state.busy || !state.draft) return;
    var payload = draftPayload('save');
    if (copy || state.details.kind !== 'custom') {
      var name = window.prompt('Name for the new mode', state.details.label + ' (custom)');
      if (name === null || !name.trim()) return;
      payload.name = name.trim();
      payload.duplicate = copy;
    }
    requestDetails(payload);
  }
  save.onclick = function () { if (dirty()) saveMode(false); };
  duplicate.onclick = function () { saveMode(true); };
  reset.onclick = function () {
    if (!state.busy && state.details && state.details.kind !== 'factory' &&
        window.confirm('Delete this local mode? Existing frozen jobs and Takes are retained.')) {
      requestDetails({ action: 'delete' });
    }
  };

  function loadCatalogue(selected, changed, successMessage) {
    state.busy = true;
    controls();
    HttpModule.get('/app/workflows', function (code, body) {
      if (!alive()) return;
      state.busy = false;
      if (code !== 200) {
        message(getErrorMessage(body, 'Could not load workflows. Close and reopen to retry.'), true);
        controls();
        return;
      }
      var catalogue = JSON.parse(body).workflows;
      picker.replaceChildren();
      catalogue.forEach(function (workflow) {
        var option = document.createElement('option');
        option.value = workflow.id;
        option.textContent = (workflow.custom ? '✎ ' : '') +
          (workflow.modelId === 'minimax_h3' ? 'H3 · ' : workflow.modelId === 'krea2_raw' ? 'Krea2 · ' : '') +
          workflow.label + (workflow.error ? ' (invalid)' : '');
        picker.append(option);
      });
      if (changed) workflowModeRefresh(catalogue);
      if (selected) picker.value = selected;
      if (!picker.value && picker.options.length) picker.selectedIndex = 0;
      if (picker.value) requestDetails();
      else { message(successMessage || 'No registered inference workflows.'); controls(); }
    });
  }

  picker.replaceChildren();
  fields.replaceChildren();
  source.textContent = '';
  editor.value = '';
  message('Loading workflows...');
  loadCatalogue('', false);

}

function workflowDefaultsClose() {
  if (workflowDefaultsEditor && !workflowDefaultsEditor.canDiscard()) return false;
  workflowDefaultsEditor = null;
  return true;
}
