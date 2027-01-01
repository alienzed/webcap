'use strict';
const {test,expect}=require('./test.cjs');
const {openDirector,seedProject,seedScene,reopenDirectorIfClosed}=require('./helpers.cjs');

async function savedConversation(page) {
  const {activeByMode}=await page.request.get('/fs/director/chats').then(r=>r.json());
  return page.request.get('/fs/director/chats/'+activeByMode.storyboard+'?inspect=1')
    .then(r=>r.json()).then(result=>result.chat);
}

async function readProject(page,project) {
  await page.locator('#director-studio-actions-toggle').click();
  await page.locator('[data-studio-tool="read"]').click();
  const select=page.locator('#studio-dw-read-project');
  await expect(select.locator('option[value="'+project.id+'"]')).toHaveCount(1);
  await select.selectOption(project.id);
  await expect(page.locator('#studio-dw-read-send')).toBeEnabled();
  await page.locator('#studio-dw-read-send').click();
  await expect(page.locator('#studio-dw-read-panel')).toBeHidden();
}

test('first Read links a conversation, later Read does not reassign it, and the header and history allow explicit changes',async({page})=>{
  const a=await seedProject(page,'Association A');
  const b=await seedProject(page,'Association B');
  await openDirector(page);
  const title=page.locator('#director-chat-title');
  await expect(title).toHaveText('No associated Project');
  expect((await savedConversation(page)).storyAccess).toBeNull();
  await readProject(page,a);
  await expect(title).toHaveText(a.title);
  await expect.poll(async()=>(await savedConversation(page)).storyAccess?.storyId).toBe(a.id);
  await readProject(page,b);
  await expect(title).toHaveText(a.title);
  expect((await savedConversation(page)).storyAccess.storyId).toBe(a.id);
  const original=await savedConversation(page);
  const navigationBefore=await page.evaluate(()=>window.getStudioDirectorNavigation().projectId);
  const toggle=page.locator('#director-studio-project-toggle');
  await toggle.click();
  const menu=page.locator('#director-studio-project-menu');
  await expect(menu.getByRole('button',{name:a.title,exact:true})).toHaveAttribute('aria-pressed','true');
  await menu.getByRole('button',{name:b.title,exact:true}).click();
  await expect(title).toHaveText(b.title);
  await expect.poll(async()=>(await savedConversation(page)).storyAccess?.storyId).toBe(b.id);
  expect(await page.evaluate(()=>window.getStudioDirectorNavigation().projectId)).toBe(navigationBefore);
  expect((await savedConversation(page)).messages).toEqual(original.messages);
  await page.locator('#director-chat-history-toggle').click();
  const row=page.locator('.director-chat-history-item.is-current');
  await expect(row.locator('button:first-child strong').first()).toHaveText(b.title);
  await page.locator('#director-chat-history-close').click();
  await page.reload();
  await reopenDirectorIfClosed(page);
  await expect(title).toHaveText(b.title);
  await toggle.click();
  await menu.getByRole('button',{name:'No associated Project',exact:true}).click();
  await expect(title).toHaveText('No associated Project');
  await expect.poll(async()=>(await savedConversation(page)).storyAccess).toBeNull();
  expect((await savedConversation(page)).messages).toEqual(original.messages);
});

test('contextual Scene Director establishes its Project without a model call or Read snapshot',async({page})=>{
  const project=await seedProject(page,'Discussion Project');
  const scene=await seedScene(page,project.id,{title:'Opening',prompt:'A saved prompt.',durationSeconds:8});
  await openDirector(page);
  const saved=await page.request.get('/fs/storyboard?story='+project.id).then(r=>r.json());
  await page.evaluate(({story,sceneId})=>window.openStudioDirectorScene(story,sceneId,''),{story:saved.story,sceneId:scene.id});
  await expect(page.locator('#director-chat-title')).toHaveText(project.title);
  await expect.poll(async()=>(await savedConversation(page)).storyAccess?.storyId).toBe(project.id);
  expect((await savedConversation(page)).messages).toEqual([]);
});

test('cross-Project Write shows a non-blocking warning that follows the destination and association',async({page})=>{
  const a=await seedProject(page,'Warning Project A');
  const b=await seedProject(page,'Warning Project B');
  await openDirector(page);
  await readProject(page,a);
  await page.locator('#director-studio-actions-toggle').click();
  await page.locator('[data-studio-tool="project"]').click();
  const destination=page.locator('#studio-dw-write-project');
  const operation=page.locator('#studio-dw-write-operation');
  const warning=page.locator('#studio-dw-write-scope');
  const save=page.locator('#studio-dw-write-prepare');
  await expect(destination.locator('option[value="'+b.id+'"]')).toHaveCount(1);
  await expect(operation).toHaveValue('project');
  await expect(save).toHaveText('Revise Overview · Save');
  await destination.selectOption(a.id);
  await expect(warning).toBeHidden();
  await destination.selectOption(b.id);
  await expect(warning).toContainText(a.title);
  await expect(warning).toContainText(b.title);
  await expect(warning).toBeVisible();
  await expect(save).toBeEnabled();
  await operation.selectOption('scene-write');
  await expect(save).toHaveText('Create Scene(s) · Save');
  await expect(warning).toBeVisible();
  await expect(save).toBeEnabled();
  await expect.poll(async()=>(await savedConversation(page)).storyAccess?.storyId).toBe(a.id);
  await operation.selectOption('new-project');
  await expect(save).toHaveText('Create Project · Save');
  await expect(warning).toBeHidden();
  await operation.selectOption('project');
  await expect(save).toHaveText('Revise Overview · Save');
  await expect(warning).toBeVisible();
  await page.locator('#director-studio-project-toggle').click();
  await page.locator('#director-studio-project-menu').getByRole('button',{name:b.title,exact:true}).click();
  await expect(warning).toBeHidden();
  await expect(destination).toHaveValue(b.id);
  await destination.selectOption(a.id);
  await expect(warning).toBeVisible();
  await page.locator('#director-studio-project-toggle').click();
  await page.locator('#director-studio-project-menu').getByRole('button',{name:'No associated Project',exact:true}).click();
  await expect(warning).toBeHidden();
  await expect(destination).toHaveValue(a.id);
  await expect(save).toBeEnabled();
});
