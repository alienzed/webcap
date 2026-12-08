/* Standalone Vocal Blocks library. No Director integration. */
(function () {
  'use strict';
  var blocks = [], selectedId = null;
  function el(id) { return document.getElementById(id); }
  function report(error) {
    el('vocal-blocks-status').textContent = String(error.message || error);
    if (window.reportConsoleError) window.reportConsoleError('Vocal Blocks', error);
    else console.error('[Vocal Blocks]', error);
  }
  async function api(path, options) {
    var response = await fetch('/fs/vocal-blocks' + (path || ''), options);
    var data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Vocal Blocks request failed.');
    return data;
  }
  function current() { return blocks.find(function (b) { return b.id === selectedId; }); }
  function edit(block) {
    selectedId = block ? block.id : null;
    el('vocal-blocks-transcript').value = block ? block.transcript : '';
    el('vocal-blocks-title').value = block ? block.title : '';
    el('vocal-blocks-content').value = block ? block.description : '';
    el('vocal-blocks-delete').disabled = !block;
    el('vocal-blocks-status').textContent = '';
    el('vocal-blocks-performance').value = '';
    renderCandidates(block);
    render();
  }
  function renderCandidates(block) {
    var host = el('vocal-blocks-candidates');
    host.replaceChildren();
    el('vocal-blocks-design').disabled = !block;
    el('vocal-blocks-perform').disabled = !block || !block.selectedReferenceId;
    if (!block || !(block.candidates || []).length) {
      host.textContent = block ? 'No voice candidates yet.' : 'Save a voice first.';
      return;
    }
    block.candidates.forEach(function (candidate) {
      var row = document.createElement('div');
      var transcript = document.createElement('p');
      transcript.textContent = candidate.transcript;
      var audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      var path = '/' + encodeURIComponent(block.id) + '/reference/' + encodeURIComponent(candidate.id);
      audio.src = '/fs/vocal-blocks' + path;
      var select = document.createElement('button');
      select.type = 'button';
      select.className = 'review-captions-btn';
      select.disabled = block.selectedReferenceId === candidate.id;
      select.textContent = select.disabled ? 'Selected voice' : 'Select voice';
      select.onclick = async function () {
        try {
          var result = await api(path, {method:'PUT'});
          await reload();
          if (selectedId === block.id) renderCandidates(result.block);
        } catch (error) { report(error); }
      };
      row.append(transcript, audio, select);
      host.append(row);
    });
  }
  async function generate(mode) {
    var block = current();
    if (!block) return;
    var button = el(mode === 'design' ? 'vocal-blocks-design' : 'vocal-blocks-perform');
    button.disabled = true;
    try {
      await api('/' + encodeURIComponent(block.id) + '/generate', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({mode:mode, text:el('vocal-blocks-performance').value})
      });
      await reload();
      if (selectedId === block.id) renderCandidates(current());
    } catch (error) { report(error); }
    finally {
      var active = current();
      button.disabled = !active || (mode === 'performance' && !active.selectedReferenceId);
    }
  }
  function render() {
    var needle = el('vocal-blocks-search').value.toLocaleLowerCase();
    var list = el('vocal-blocks-list');
    list.replaceChildren();
    blocks.filter(function (b) { return (b.title + ' ' + b.description + ' ' + b.transcript).toLocaleLowerCase().includes(needle); })
      .sort(function (a, b) { return a.title.localeCompare(b.title); })
      .forEach(function (b) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'studio-blocks-list-item' + (selectedId === b.id ? ' selected' : '');
        var name = document.createElement('strong'), kind = document.createElement('small');
        name.textContent = b.title;
        kind.textContent = b.selectedReferenceId ? 'Cast voice' : 'Voice draft';
        button.append(name, kind);
        button.onclick = function () { edit(b); };
        list.append(button);
      });
    if (!list.childElementCount) list.textContent = needle ? 'No matching Blocks.' : 'No Blocks yet. Create your first one.';
  }
  async function reload() {
    blocks = (await api()).blocks;
    render();
  }
  async function open() {
    el('vocal-blocks-dialog').showModal();
    try {
      await reload();
      edit(current() || null);
    } catch (error) { report(error); }
  }
  async function save() {
    var block = current();
    var payload = { transcript: el('vocal-blocks-transcript').value, title: el('vocal-blocks-title').value,
      description: el('vocal-blocks-content').value };
    try {
      var result = await api(block ? '/' + encodeURIComponent(block.id) : '', {
        method: block ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      await reload();
      edit(result.block);
      el('vocal-blocks-status').textContent = 'Saved.';
    } catch (error) { report(error); }
  }
  async function remove() {
    var block = current();
    if (!block || !confirm('Delete Block "' + block.title + '"?')) return;
    try {
      await api('/' + encodeURIComponent(block.id), { method: 'DELETE' });
      await reload();
      edit(null);
    } catch (error) { report(error); }
  }
  function bind() {
    el('vocal-blocks-open').onclick = open;
    el('vocal-blocks-close').onclick = function () { el('vocal-blocks-dialog').close(); };
    el('vocal-blocks-new').onclick = function () { edit(null); el('vocal-blocks-title').focus(); };
    el('vocal-blocks-save').onclick = save;
    el('vocal-blocks-delete').onclick = remove;
    el('vocal-blocks-search').oninput = render;
    el('vocal-blocks-design').onclick = function () { generate('design'); };
    el('vocal-blocks-perform').onclick = function () { generate('performance'); };
    edit(null);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
