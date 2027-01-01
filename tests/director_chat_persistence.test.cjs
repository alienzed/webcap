const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'tool', 'js', 'director_chat.js'), 'utf8');
const markup = fs.readFileSync(path.join(__dirname, '..', 'tool', 'tool.html'), 'utf8');

function block(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, 'Missing Assistant source block: ' + start);
  return source.slice(from, to);
}

const workspaceCss = fs.readFileSync(path.join(__dirname, '..', 'tool', 'css', 'workspace_shell.css'), 'utf8');

test('Saved chat history preserves title width and keeps actions compact, including rename mode', () => {
  assert.match(workspaceCss, /\.director-chat-history-item > button:first-child\s*\{[^}]*flex:\s*1 1 0;[^}]*width:\s*auto;/);
  assert.match(workspaceCss, /\.director-chat-history-item > button:not\(:first-child\)\s*\{[^}]*flex:\s*0 0 auto;[^}]*width:\s*auto;/);
  assert.match(workspaceCss, /\.director-chat-history-item input\s*\{[^}]*flex:\s*1 1 0;/);
  assert.match(source, /item\.append\(input, save, cancel\)/);
});

test('Assistant displays history, new chat and save status', () => {
  assert.match(markup, /id="director-chat-history-toggle"/);
  assert.match(markup, /id="director-chat-history-panel"/);
  assert.match(markup, /id="director-chat-save-status"/);
  assert.match(source, /loadSessionHistory\(\);/);
  assert.match(source, /beforeunload/);
});

test('Saving serializes message snapshots and increments revisions before inference', async () => {
  const state = {
    activeMode: 'chat', sessionReady: true,
    sessionByMode: { chat: null, storyboard: null },
    sessionActiveByMode: {}, sessionList: [],
    sessionWrite: Promise.resolve(), sessionDirty: { chat: false, storyboard: false },
    messages: [{ role: 'user', content: 'Please fix Scene 3' }],
    modeMessages: {}, draftByMode: { chat: '', storyboard: '' },
    storyboardAttachments: {}
  };
  const written = [];
  let revision = 0;
  const context = vm.createContext({
    state, Promise, JSON, clipboardVisionDrafts: new Map(),
    persistentMode: mode => mode === 'chat' || mode === 'storyboard',
    showSessionStatus: () => {},
    upsertSessionSummary: () => {},
    showSessionFailure: error => { throw error; },
    requestJson: async (url, options) => {
      if (url === '/fs/director/chats') {
        written.push('create');
        return { chat: { id: 'chat-1', title: 'New chat', revision: 0, mode: 'chat' } };
      }
      const payload = JSON.parse(options.body);
      assert.equal(payload.expectedRevision, revision);
      written.push(JSON.parse(options.body));
      revision++;
      return { chat: {
        id: 'chat-1', revision, mode: 'chat', title: payload.title,
        messages: payload.messages, draft: payload.draft,
        attachments: payload.attachments
      } };
    }
  });
  vm.runInContext(block('  function conversationTitle(messages) {','  function upsertSessionSummary(chat) {') +
    block('  function moveUnsavedClipboardVision(mode, chat) {', '  function renderClipboardVision() {'),context);
  const persist = vm.runInContext('(' + block('  function persistSession(mode) {', '  function scheduleSessionSave() {').trim() + ')', context);
  const first = persist('chat');
  state.messages.push({ role: 'assistant', content: 'Done.' });
  const second = persist('chat');
  await Promise.all([first, second]);
  assert.equal(written[0], 'create');
  assert.equal(written[1].messages.length, 1);
  assert.equal(written[2].messages.length, 2);
  assert.equal(written[2].expectedRevision, 1);
  assert.equal(state.sessionByMode.chat.revision, 2);
  assert.equal(written[1].title, 'Please fix Scene 3');
});

test('Send commits the user message before enqueueing the LLM job', () => {
  const send = block('  function sendMessage() {', '  function syncPinnedUi() {');
  assert.match(send, /messages\.push\(\{ role: 'user', content: content \}\)/);
  assert.match(send, /persistentMode\(activeChatMode\) \? persistSession\(activeChatMode\)/);
  assert.ok(send.indexOf("persistSession(activeChatMode)") < send.indexOf("requestJson('/fs/director/chat'"));
  assert.match(send, /return persistSession\(activeChatMode\)/);
});

test('Studio follows sent and received messages after composer and progress updates', () => {
  const send = block('  function sendMessage() {', '  function syncPinnedUi() {');
  assert.match(send, /renderMessages\(\);\s*syncControls\(\);\s*startProgress\(\);\s*scrollStudioChatToLatest\(\);/);
  assert.match(send, /renderMessages\(\);\s*syncControls\(\);\s*if \(input\) input\.focus\(\);\s*if \(messages\[messages\.length - 1\]\.role === 'assistant'\) scrollStudioChatToLatest\(\);/);
  const restore = block('  function restoreSession(chat) {', '  function loadSessionHistory() {');
  assert.match(restore, /syncModeUi\(\);\s*scrollStudioChatToLatest\(\);/);
  const render = block('  function renderMessages() {', '  function renderStudioOperations() {');
  assert.match(render, /var followLatest = host\.scrollHeight - host\.scrollTop - host\.clientHeight < 80;/);
  assert.match(render, /if \(followLatest\) host\.scrollTop = host\.scrollHeight;/);
  assert.doesNotMatch(render, /scrollStudioChatToLatest\(/, 'ordinary refreshes respect manual scrolling');
});

test('Draft autosave is queued and Storyboard navigation preserves discussion', () => {
  assert.match(source, /state\.draftByMode\[state\.activeMode\] = input\.value/);
  assert.match(source, /scheduleSessionSave\(\)/);
  const sync = block('  window.syncStoryboardAssistantStory = function', '  window.openStoryboardAssistant = async function');
  assert.doesNotMatch(sync, /modeMessages\s*=|modeMessages\.storyboard\s*=|storyboardAttachments\s*=/);
  const workshop = block('  window.openStoryboardSceneWorkshop = function', '  window.registerAssistantMode');
  assert.doesNotMatch(workshop, /modeMessages\.storyboard\s*=\s*\[\]/);
});


test('global Assistant opens Chat, never stale Studio Director outside Studio', async () => {
  const state = {activeMode: 'storyboard', open: false, pending: false, pinned: false};
  const properties = {hidden: true, active: false};
  const messages = {scrollTop: 25, scrollHeight: 1000};
  const drawer = {
    classList: {toggle(name, enabled) { if (name === 'hidden') properties.hidden = enabled; }},
    setAttribute: () => {}
  };
  const toggle = {
    classList: {toggle(name, enabled) { if (name === 'active') properties.active = enabled; }},
    setAttribute: () => {}
  };
  const context = vm.createContext({
    state, Promise,
    studioWorkspaceVisible: () => false,
    setMode: mode => {if (!state.pending) state.activeMode = mode;},
    el: id => ({'director-chat-drawer': drawer, 'director-chat-rail-btn': toggle,
      'app-frame':{classList:{toggle(name,on){if(name==='studio-director-active')properties.studio=on;}}},
      'director-chat-input': {focus() {}}, 'director-chat-messages': messages})[id],
    syncPinnedUi: () => {}, syncModeUi: () => { messages.scrollHeight = 1200; }, syncTaskConversationSurface: () => {},
    setStudioSettingsOpen: () => { properties.settingsDismissed = true; },
    loadModels: async () => {}, maybeOpenNewStudioConversation: () => {
      throw Error('Studio startup must not happen outside Studio.');
    },
    window: {}
  });
  vm.runInContext(block('  function scrollStudioChatToLatest() {', '  function renderMessages() {') +
    block('  function setOpen(open, modeId) {', '  function bind() {'), context);
  const setOpen = vm.runInContext('setOpen', context);
  setOpen(true); // global activity path has no mode argument
  assert.equal(state.activeMode, 'chat');
  assert.equal(state.open, true);
  assert.equal(properties.hidden, false);
  assert.equal(messages.scrollTop, 25, 'General Chat retains its existing behavior');
  setOpen(false);
  assert.equal(properties.settingsDismissed, true, 'Closing Assistant dismisses Director settings');

  // Switching is blocked during LLM requests; do not expose Studio instead.
  state.pending = true;
  state.activeMode = 'storyboard';
  setOpen(true, 'chat');
  assert.equal(state.open, false);
  assert.equal(state.activeMode, 'storyboard');
  assert.equal(properties.hidden, true);
  context.studioWorkspaceVisible=()=>true;
  state.pending=false;
  setOpen(true,'storyboard');
  assert.equal(properties.studio,true);
  assert.equal(messages.scrollTop, 1200, 'opening Studio follows the latest message after layout');
  messages.scrollTop = 100;
  setOpen(false);
  assert.equal(messages.scrollTop, 100, 'closing does not scroll the hidden conversation');
  setOpen(true,'storyboard');
  assert.equal(messages.scrollTop, 1200, 'reopening follows the latest message rather than the old position');
  setOpen(false);
  assert.equal(properties.studio,false,'returning to the editor releases the Director work area');
});

test('Studio mode selection is unavailable outside its workspace', () => {
  const state = {
    activeMode: 'chat', pending: false, sessionReady: true,
    sessionDirty: {chat: false, storyboard: false},
    draftByMode: {chat: 'regular', storyboard: 'story'}
  };
  const input = {value: 'regular', focus: () => {}};
  const context = vm.createContext({
    state, String, document: {querySelector: () => null},
    inputHistory: ['sent prompt'], inputHistoryIndex: 1, inputHistoryDraft: 'regular',
    el: id => id === 'director-chat-input' ? input : null,
    contextualModes: {}, persistentMode: () => true,
    finishProgress: () => {}, syncModeUi: () => {},
  });
  vm.runInContext(block('  function scrollStudioChatToLatest() {', '  function renderMessages() {') +
    block('  function studioWorkspaceVisible() {', '  function registerContextMode(mode) {'), context);
  vm.runInContext('setMode("storyboard")', context);
  assert.equal(state.activeMode, 'chat');
  assert.equal(input.value, 'regular');
  context.document.querySelector = () => ({});
  vm.runInContext('setMode("storyboard")', context);
  assert.equal(state.activeMode, 'storyboard');
  assert.equal(input.value, 'story');
  assert.equal(context.inputHistoryIndex, 1);
  assert.equal(context.inputHistoryDraft, 'story');
});
