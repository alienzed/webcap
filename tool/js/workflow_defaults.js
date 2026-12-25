var workflowDefaultsEditor = null;

function workflowDefaultsOpen() {
  if (workflowDefaultsEditor) return;
  var picker = document.getElementById('workflow-defaults-select');
  var fields = document.getElementById('workflow-defaults-fields');
  var source = document.getElementById('workflow-defaults-source');
  var status = document.getElementById('workflow-defaults-status');
  var save = document.getElementById('workflow-defaults-save');
  var reset = document.getElementById('workflow-defaults-reset');
  var reload = document.getElementById('workflow-defaults-reload');
  var state = { details: null, changes: {}, busy: false, mutating: false };
  workflowDefaultsEditor = state;
  var alive = function () { return workflowDefaultsEditor === state; };
  var endpoint = function () { return '/app/workflows/' + encodeURIComponent(picker.value); };
  var dirty = function () { return Object.keys(state.changes).length > 0; };
  state.canDiscard = function () {
    return !state.mutating && (!dirty() || window.confirm('Discard unsaved workflow changes?'));
  };

  function message(text, error) {
    status.textContent = text || '';
    status.style.color = error ? '#b91c1c' : '';
    if (error) {
      window.reportConsoleError('Workflow defaults', new Error(text));
    }
  }

  function controls() {
    picker.disabled = state.busy || !picker.options.length;
    reload.disabled = state.busy || !picker.value;
    save.disabled = state.busy || !state.details || !!state.details.error || !dirty();
    reset.disabled = state.busy || !state.details || !state.details.override;
    fields.querySelectorAll('input').forEach(function (input) { input.disabled = state.busy; });
  }

  function render(details) {
    state.details = details;
    state.changes = {};
    fields.replaceChildren();
    source.textContent = (details.override ? 'Local override: ' : 'Factory defaults. Override path: ') + details.path;
    if (details.error) {
      message(details.error, true);
      controls();
      return;
    }
    var groups = new Map();
    details.fields.forEach(function (field, index) {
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
      var label = document.createElement('label');
      label.className = 'app-settings-field' + (field.kind === 'text' || field.kind === 'sigmas' ? ' app-settings-field-wide' : '');
      var caption = document.createElement('span');
      caption.className = 'app-settings-field-label';
      caption.textContent = field.label;
      var input = document.createElement('input');
      input.type = field.kind === 'boolean' ? 'checkbox' :
        (field.kind === 'integer' || field.kind === 'number' ? 'number' : 'text');
      if (input.type === 'number') input.step = field.kind === 'integer' ? '1' : 'any';
      if (input.type === 'checkbox') input.checked = field.value === true;
      else input.value = field.value;
      input.addEventListener('input', function () {
        var value = input.type === 'checkbox' ? input.checked :
          (input.type === 'number' ? (input.value === '' ? null : Number(input.value)) : input.value);
        if (value === field.value) delete state.changes[field.id];
        else state.changes[field.id] = value;
        controls();
      });
      label.append(caption, input);
      if (field.choices) {
        var list = document.createElement('datalist');
        list.id = 'workflow-defaults-choices-' + index;
        input.setAttribute('list', list.id);
        label.append(list);
        var requested = false;
        input.addEventListener('focus', function () {
          if (requested) return;
          requested = true;
          HttpModule.get(endpoint() + '?field=' + encodeURIComponent(field.id), function (code, body) {
            if (!alive() || state.details !== details) return;
            if (code !== 200) {
              requested = false;
              message(getErrorMessage(body, 'ComfyUI suggestions unavailable. You can enter the name manually.'), true);
              return;
            }
            JSON.parse(body).choices.forEach(function (name) {
              var option = document.createElement('option');
              option.value = name;
              list.append(option);
            });
          });
        });
      }
      groups.get(field.group).append(label);
    });
    controls();
  }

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
        message(getErrorMessage(body, 'Could not load or update workflow.'), true);
        controls();
        return;
      }
      message(payload ? (payload.action === 'reset' ? 'Factory defaults restored.' : 'Workflow saved.') : '');
      render(JSON.parse(body));
    };
    if (payload) HttpModule.postJson(endpoint(), payload, callback);
    else {
      state.details = null;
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
  save.onclick = function () {
    if (!state.busy && state.details && dirty()) {
      requestDetails({ action: 'save', revision: state.details.revision, changes: state.changes });
    }
  };
  reset.onclick = function () {
    if (!state.busy && state.details && state.details.override &&
        window.confirm('Delete this workflow’s entire local override and restore the shipped JSON?')) {
      requestDetails({ action: 'reset' });
    }
  };

  picker.replaceChildren();
  fields.replaceChildren();
  source.textContent = '';
  state.busy = true;
  controls();
  message('Loading workflows...');
  HttpModule.get('/app/workflows', function (code, body) {
    if (!alive()) return;
    state.busy = false;
    if (code !== 200) {
      message(getErrorMessage(body, 'Could not load workflows. Close and reopen to retry.'), true);
      controls();
      return;
    }
    JSON.parse(body).workflows.forEach(function (workflow) {
      var option = document.createElement('option');
      option.value = workflow.id;
      option.textContent = workflow.label;
      picker.append(option);
    });
    if (picker.value) requestDetails();
    else { message('No registered inference workflows.'); controls(); }
  });
}

function workflowDefaultsClose() {
  if (workflowDefaultsEditor && !workflowDefaultsEditor.canDiscard()) return false;
  workflowDefaultsEditor = null;
  return true;
}
