'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {test, expect} = require('./test.cjs');
const {openDirector} = require('./helpers.cjs');

const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAALUlEQVR4nGN0TKlloCVgoqnpoxaMWjBqwagFoxaMWjBqwagFoxaMWjBqARUBAErBAWK46tBKAAAAAElFTkSuQmCC';
const model = 'acceptance::vision-model';
const question = 'What hardware detail is missing?';
const answer = 'The reference has two rivets at the seam.';
const guidance = 'Describe seam hardware when visible.';

async function setFolder(page, folder) {
  await page.evaluate(folder => setApplicationSetContext(folder), folder);
  await page.waitForFunction(folder => state.folder === folder && state.folderStateWritable && state.items.length === 1, folder);
  await page.evaluate(() => window.openSetDashboard());
  const definition = page.locator('#set-dashboard-definition');
  await expect(definition).toBeVisible();
  if (!await definition.evaluate(node => node.open)) await definition.locator(':scope > summary').click();
}

test('Captioning guidance persists per Set and is used by ordinary and prepared Caption Assist', async ({page}) => {
  const temp = fs.readFileSync(path.resolve(__dirname, '../../test-results/studio-temp-root.txt'), 'utf8').trim();
  for (const folder of ['Guidance Audit One', 'Guidance Audit Two']) {
    const root = path.join(temp, 'sets', folder);
    fs.mkdirSync(root, {recursive:true});
    fs.writeFileSync(path.join(root, 'item.png'), Buffer.from(png, 'base64'));
    fs.writeFileSync(path.join(root, 'item.txt'), 'Original caption');
    fs.writeFileSync(path.join(root, '.webcap_state.json'), JSON.stringify({set_training_focus:'Hardware details'}));
  }
  const saved = path.join(temp, 'sets', 'Guidance Audit One', '.webcap_state.json');
  await page.setViewportSize({width:1440,height:1000});
  await page.goto('/');
  await page.waitForFunction(() => state.dirStack && state.dirStack.length && state.folderStateWritable);
  await setFolder(page, 'Guidance Audit One');
  const field = page.locator('#set-dashboard-caption-guidance');
  await expect(field).toHaveValue('');
  await field.fill(guidance);
  expect(await page.evaluate(() => state.setCaptionGuidance)).toBe('');
  await expect(page.locator('#set-dashboard-guidance-status')).toHaveText('Unsaved changes');
  await page.evaluate(() => window.closeSetDashboard());
  await setFolder(page, 'Guidance Audit Two');
  await expect(field).toHaveValue('');
  await page.evaluate(() => window.closeSetDashboard());
  await setFolder(page, 'Guidance Audit One');
  await expect(field).toHaveValue(guidance);
  await page.locator('#set-dashboard-guidance-save').click();
  await expect.poll(() => JSON.parse(fs.readFileSync(saved, 'utf8')).set_caption_guidance).toBe(guidance);
  await expect(page.locator('#set-dashboard-guidance-save')).toBeDisabled();
  await expect(page.locator('#set-dashboard-guidance-status')).toContainText('Saved · active');
  const request = await page.evaluate(() => buildCaptionAssistRequest(state.items[0]));
  expect(request.captionGuidance).toBe(guidance);
  expect(request.trainingFocus).toBe('Hardware details');
  const preparation = await page.evaluate(() => captureCaptionPreparationInput(state.items[0], false));
  expect(preparation.request.captionGuidance).toBe(guidance);
  expect(fs.readFileSync(path.join(path.dirname(saved),'item.txt'),'utf8')).toBe('Original caption');
  await page.evaluate(() => window.closeSetDashboard());
  await setFolder(page, 'Guidance Audit Two');
  await expect(field).toHaveValue('');
  expect(await page.evaluate(() => buildCaptionAssistRequest(state.items[0]))).not.toHaveProperty('captionGuidance');
  await page.evaluate(() => window.closeSetDashboard());
  await setFolder(page, 'Guidance Audit One');
  await expect(field).toHaveValue(guidance);
  await page.reload();
  await page.waitForFunction(() => state.dirStack && state.dirStack.length && state.folderStateWritable);
  await setFolder(page, 'Guidance Audit One');
  await expect(field).toHaveValue(guidance);
  await page.locator('#set-dashboard-reports > summary').click();
  await page.locator('#set-dashboard-review-captions').click();
  const copy = page.locator('#caption-sheet-copy');
  const sheet = page.locator('#caption-sheet-text');
  await expect(copy).toBeEnabled();
  const displayed = await sheet.inputValue();
  expect(displayed).toContain('Original caption');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {configurable:true,value:{
      writeText:async text=>{window.__copiedCaptions=text;}
    }});
  });
  await copy.click();
  await expect(page.locator('#caption-sheet-copy-status')).toHaveText('Copied');
  expect(await page.evaluate(()=>window.__copiedCaptions)).toBe(displayed);
});

async function pasteScreenshot(page) {
  return page.locator('#director-chat-input').evaluate((input,png) => {
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], 'screenshot.png', {type:'image/png'}));
    return input.dispatchEvent(new ClipboardEvent('paste', {clipboardData:clipboard,bubbles:true,cancelable:true}));
  }, png);
}

for (const mode of ['chat', 'storyboard']) {
  test(mode + ' clipboard questions leave editable evidence, not a chat message or image attachment', async ({page}) => {
    const requests = [];
    await page.route('**/caption/vision-capabilities*', route => route.fulfill({json:{
      ok:true, available:true, models:[{id:model,label:'Acceptance VL'}], defaultModel:model
    }}));
    await page.route('**/caption/vision-question', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({status:202,json:{ok:true,job:{jobId:'clipboard-test',status:'completed',modelId:model,result:{text:answer}}}});
    });
    const implicitChat = [];
    const savedChats = [];
    page.on('request', req => {
      if(req.url().endsWith('/fs/director/chat') && req.method()==='POST') implicitChat.push(req.postDataJSON());
      if(req.url().includes('/fs/director/chats/') && req.method()==='PUT') savedChats.push(req.postDataJSON());
    });
    if (mode === 'storyboard') {
      await openDirector(page);
    } else {
      await page.goto('/');
      await page.locator('#director-chat-rail-btn').click();
    }
    const input = page.locator('#director-chat-input');
    const send = page.locator('#director-chat-send');
    const tray = page.locator('#director-chat-vision-paste');
    await expect(input).toBeEnabled();
    await expect(tray).toBeHidden();
    const hint=page.locator('#director-chat-composer-hint');
    await expect(hint).toContainText('Paste screenshots');
    await expect(hint).toBeVisible();
    expect(await hint.evaluate(node=>parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
    await input.fill(question);
    // A plain text clipboard event is not cancelled.
    expect(await input.evaluate(node => {
      const clipboard = new DataTransfer(); clipboard.setData('text/plain','a text paste');
      return node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:clipboard,bubbles:true,cancelable:true}));
    })).toBe(true);
    expect(await pasteScreenshot(page)).toBe(false);
    await expect(tray.locator('img')).toHaveCount(1);
    await expect(send).toHaveText('Ask VL');
    expect(await pasteScreenshot(page)).toBe(false);
    await expect(tray.locator('img')).toHaveCount(2);
    await expect(send).toBeEnabled();
    await send.click();
    await expect(input).toHaveValue(new RegExp(answer));
    await expect(tray.locator('img')).toHaveCount(0);
    await expect(tray).toBeVisible();
    await expect(page.locator('#director-chat-vision-paste-status')).toContainText('Review, then Send');
    await expect(send).toHaveText('Send');
    expect(requests).toEqual([{model,question,images:['data:image/png;base64,'+png,'data:image/png;base64,'+png]}]);
    expect(implicitChat).toEqual([]);
    await expect.poll(() => savedChats.some(chat => String(chat.draft || '').includes(answer))).toBe(true);
    expect(JSON.stringify(savedChats)).not.toContain('data:image/');
    expect(JSON.stringify(savedChats)).not.toContain(png);
    expect(savedChats.every(chat => !(chat.messages || []).length)).toBe(true);
  });
}
