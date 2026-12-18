import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Keep real editor interactions together with the data-loss and security regressions.
const coreFiles = [
  'tests/integration',
  'tests/unit/literary-commentary-engine.test.ts',
  'tests/unit/components/ai-shared-chat-markdown.test.ts',
  'tests/unit/components/canvas-format.test.ts',
  'tests/unit/components/draft-note-saver.test.ts',
  'tests/unit/components/structured-file.test.ts',
  'tests/unit/composables/app-lifecycle.test.ts',
  'tests/unit/composables/close-tab.test.ts',
  'tests/unit/components/book-translation-model.test.ts',
  'tests/unit/services/chapters.test.ts',
  'tests/unit/services/account-sync.test.ts',
  'tests/unit/services/autosave.test.ts',
  'tests/unit/services/cloud-sync-status.test.ts',
  'tests/unit/services/config-transfer.test.ts',
  'tests/unit/services/conflict-handlers.test.ts',
  'tests/unit/services/document-split.test.ts',
  'tests/unit/services/file-deletion.test.ts',
  'tests/unit/services/project-open-owner.test.ts',
  'tests/unit/services/project-sync.test.ts',
  'tests/unit/services/project-watcher-owner.test.ts',
  'tests/unit/services/project-workspace-state.test.ts',
  'tests/unit/services/rename-coordinator.test.ts',
  'tests/unit/services/webdav-directory.test.ts',
  'tests/unit/stores/project-switch-flush.test.ts',
  'tests/unit/stores/tabs-merge.test.ts',
  'tests/unit/stores/tabs-save.test.ts',
  'tests/unit/utils/doc-wordcount.test.ts',
  'tests/unit/utils/ime.test.ts',
  'tests/unit/utils/path.test.ts',
  'tests/unit/utils/publish-url.test.ts',
  'tests/unit/utils/sync-error.test.ts',
];

const args = process.argv.slice(2);
const vitest = fileURLToPath(import.meta.resolve('vitest/package.json')).replace(/package\.json$/, 'vitest.mjs');
const result = spawnSync(process.execPath, [vitest, 'run', ...(args.length ? args : coreFiles)], {
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
