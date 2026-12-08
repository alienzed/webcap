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
    render();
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
        kind.textContent = 'Voice draft';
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
    edit(null);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
