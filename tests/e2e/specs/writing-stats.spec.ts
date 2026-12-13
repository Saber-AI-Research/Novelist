import { test, expect } from '../fixtures/app-fixture';

for (const goal of [500, 0]) {
  test(goal ? 'daily progress uses today’s words and the project goal' : 'zero goal hides progress but keeps today’s count', async ({ app, mockState }) => {
    const dir = '/mock/stats';
    await mockState.openProject(dir, []);
    await mockState.setProjectConfig({
      project: { name: 'Daily writing', type: 'novel', version: '1.0' },
      outline: { order: [] },
      writing: { daily_goal: goal, auto_save_minutes: 1 },
    });
    await app.evaluate(async (path) => {
      const host = window as unknown as {
        __TAURI_INTERNALS__: { invoke(command: string, args: unknown): Promise<unknown> };
        __test_api__: { openProject(dir: string): Promise<void> };
      };
      const tauri = host.__TAURI_INTERNALS__;
      const invoke = tauri.invoke.bind(tauri);
      tauri.invoke = (command, args) => command === 'get_writing_stats'
        ? Promise.resolve({ daily: [], total_words: 3000, chapters: [], streak_days: 0, today_words: 125, today_minutes: 8 })
        : invoke(command, args);
      await host.__test_api__.openProject(path);
    }, dir);

    await app.getByTestId('sidebar-stats-btn').click();
    await expect(app.getByText('+125', { exact: true })).toBeVisible();
    if (goal) await expect(app.getByText('25% of 500 goal', { exact: true })).toBeVisible();
    else await expect(app.getByText(/% of .* goal/)).toHaveCount(0);
  });
}
