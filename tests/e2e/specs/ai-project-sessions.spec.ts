import { test, expect, openRecentProject } from '../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../fixtures/mock-data';

test('switching projects must preserve the previously active chat of each project', async ({app}) => {
  await app.evaluate(async project => {
    const session = {id: 'old-active-a', title: 'Project A active chat', createdAt: Date.now()-10*86400000,
      updatedAt: Date.now()-10*86400000, messages: [{role:'user', content:'Keep this conversation'}]};
    await (window as any).__TAURI_INTERNALS__.invoke('write_ai_session', {projectDir: project, kind: 'talk', id: session.id, bodyJson: JSON.stringify(session)});
    const modulePath = '/app/lib/components/ai-talk/sessions.svelte.ts';
    const {aiTalkSessions} = await import(modulePath);
    aiTalkSessions.activeId = session.id;
  }, MOCK_PROJECT_DIR);
  await openRecentProject(app);
  await app.getByTestId('panel-toggle-ai-talk').click();
  await expect(app.getByTestId('ai-talk-session-tab-old-active-a')).toBeVisible();
  await app.evaluate(async () => {
    const modulePath = '/app/lib/stores/project.svelte.ts';
    const {projectStore} = await import(modulePath);
    await projectStore.setProject('/tmp/another-project', null, []);
  });
  await expect(app.getByTestId('ai-talk-session-tab-old-active-a')).toHaveCount(0);
  await expect(app.locator('[data-testid^="ai-talk-session-tab-"]')).toHaveCount(1);
  await app.evaluate(async project => {
    const modulePath = '/app/lib/stores/project.svelte.ts';
    const {projectStore} = await import(modulePath);
    await projectStore.setProject(project, null, []);
  }, MOCK_PROJECT_DIR);
  await expect.poll(() => app.evaluate(async project =>
    (window as any).__TAURI_INTERNALS__.invoke('read_ai_session', {projectDir: project, kind:'talk', id:'old-active-a'}), MOCK_PROJECT_DIR)
  ).not.toBeNull();
  await expect(app.getByTestId('ai-talk-session-tab-old-active-a')).toBeVisible();
});
