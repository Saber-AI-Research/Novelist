import { test, expect } from '../fixtures/app-fixture';

async function installEncryption(app: import('@playwright/test').Page, locked = false, legacy = false) {
  await app.evaluate(([locked, legacy]) => {
    const host = (window as any).__TAURI_INTERNALS__;
    const original = host.invoke.bind(host);
    let state = { enabled: locked || legacy, locked, mode: legacy ? 'legacy' : locked ? 'password' : null };
    host.invoke = async (command: string, args: Record<string, unknown>) => {
      const account = {
        connected: true, endpoint: 'https://dav.example.com/', remote_directory: 'Novelist',
        username: 'writer', host: 'dav.example.com', credential_storage: 'system_keychain',
      };
      if (command === 'get_cloud_account') return account;
      if (command === 'check_cloud_account') return { account, state: 'online', message: null };
      if (command === 'project_encryption_status') return state;
      if (command === 'unlock_project_encryption' && state.mode === 'legacy') throw 'project_encryption_password_required';
      if (command === 'enable_project_encryption_with_password' || command === 'unlock_project_encryption') {
        if (args.value !== 'one-sync-password') throw 'project_encryption_password_invalid';
        state = { enabled: true, locked: false, mode: 'password' };
        return { ...state, remembered: args.remember };
      }
      return original(command, args);
    };
  }, [locked, legacy] as const);
  await app.evaluate(() => (window as any).__test_api__.toggleSettings());
  await app.getByTestId('settings-section-sync').click();
}

test('project encryption is optional and only asks for a password when enabled', async ({ app }) => {
  await installEncryption(app);
  await expect(app.getByTestId('project-encryption-state')).toHaveText('Off');
  await expect(app.getByTestId('account-recovery-key')).toHaveCount(0);
  await expect(app.getByTestId('project-encryption-secret')).toHaveCount(0);
  await app.getByTestId('project-encryption-enable').click();
  const secret = app.getByTestId('project-encryption-secret');
  await expect(secret).toHaveAttribute('type', 'password');
  await secret.fill('one-sync-password');
  await app.getByTestId('project-encryption-submit').click();
  await expect(app.getByTestId('project-encryption-state')).toHaveText('On');
  await expect(secret).toHaveCount(0);
  await expect(app.getByTestId('settings-dialog')).not.toContainText('one-sync-password');
});

test('locked encrypted folders explain a wrong password and allow retry', async ({ app }) => {
  await installEncryption(app, true);
  await expect(app.getByTestId('project-encryption-state')).toHaveText('Locked');
  await app.getByTestId('project-encryption-unlock').click();
  await app.getByTestId('project-encryption-secret').fill('wrong-password');
  await app.getByTestId('project-encryption-submit').click();
  await expect(app.getByTestId('project-encryption').getByRole('alert')).toContainText('sync password is incorrect');
  await expect(app.getByTestId('project-encryption-state')).toHaveText('Locked');
  await app.getByTestId('project-encryption-secret').fill('one-sync-password');
  await app.getByTestId('project-encryption-submit').click();
  await expect(app.getByTestId('project-encryption-state')).toHaveText('On');
});

test('a folder encrypted before sync passwords only offers setting one, once', async ({ app }) => {
  await installEncryption(app, false, true);
  const section = app.getByTestId('project-encryption');
  await expect(app.getByTestId('project-encryption-state')).toHaveText('On');
  await expect(section).toContainText('encrypted before sync passwords existed');
  await expect(section.locator('details')).toHaveCount(0);
  await expect(section).not.toContainText('recovery key');
  await app.getByTestId('project-encryption-set-password').click();
  await app.getByTestId('project-encryption-secret').fill('one-sync-password');
  await expect(app.getByTestId('project-encryption-submit')).toHaveText('Set sync password');
  await app.getByTestId('project-encryption-submit').click();
  await expect(app.getByTestId('project-encryption-set-password')).toHaveCount(0);
  await expect(section).toContainText('same sync password');
});

test('a locked folder without a sync password offers no key entry', async ({ app }) => {
  await installEncryption(app, true, true);
  const section = app.getByTestId('project-encryption');
  await expect(app.getByTestId('project-encryption-state')).toHaveText('Locked');
  await expect(section).toContainText('on a device that already syncs it');
  await expect(app.getByTestId('project-encryption-unlock')).toHaveCount(0);
  await expect(app.getByTestId('project-encryption-secret')).toHaveCount(0);
});

test('sync tabs have keyboard navigation and keep optional account setup separate', async ({ app }) => {
  await installEncryption(app);
  const cloud = app.getByTestId('settings-sync-pane-cloud');
  await cloud.focus();
  await app.keyboard.press('End');
  await expect(app.getByTestId('settings-sync-pane-account')).toBeFocused();
  await expect(app.getByTestId('settings-sync-account')).toBeVisible();
  await expect(app.getByTestId('settings-sync-cloud')).toHaveCount(0);
  await app.keyboard.press('Home');
  await expect(cloud).toBeFocused();
  await expect(app.getByTestId('settings-sync-cloud')).toBeVisible();
});
