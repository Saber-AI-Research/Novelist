import { t } from '$lib/i18n';
import { commands, type OpenedDocument } from '$lib/ipc/commands';

/**
 * "Open in Novelist" on iPad and iPhone: documents handed over by the Files app
 * or a share sheet. Rust queues them (`take_opened_documents`) and announces
 * them with `documents-opened`; this decides where each one goes.
 */

export interface StagedDocument {
  path: string;
  name: string;
}

export interface OpenedDocumentsContext {
  currentProject(): string | null;
  openProject(dir: string): Promise<void>;
  openFile(path: string): Promise<unknown>;
  /** Copy a staged document into an open project and show it. */
  importIntoProject(stagedPath: string, projectDir: string): Promise<void>;
  /** Start a book project from an EPUB. */
  importBook(source: StagedDocument): void;
  /** Show a message; `null` withdraws the last one. */
  notify(message: string | null): void;
}

function hasExtension(name: string, extension: string): boolean {
  return name.toLowerCase().endsWith(extension);
}

export function createOpenedDocuments(ctx: OpenedDocumentsContext) {
  /** Single documents that arrived while no project was open to put them in. */
  let waiting: StagedDocument[] = [];
  let announcedWaiting = false;
  let queue: Promise<void> = Promise.resolve();

  /** One at a time: opening a project or a file replaces shared editor state. */
  function enqueue(task: () => Promise<void>): Promise<void> {
    queue = queue.then(task).catch((error: unknown) => {
      ctx.notify(t('mobile.importFailed', { error: error instanceof Error ? error.message : String(error) }));
    });
    return queue;
  }

  async function accept(document: OpenedDocument): Promise<void> {
    if (document.kind === 'failed') {
      ctx.notify(t('mobile.openInFailed', { name: document.name, error: document.error }));
      return;
    }
    if (document.kind === 'library') {
      if (ctx.currentProject() !== document.project_dir) await ctx.openProject(document.project_dir);
      // A refused switch (unsaved text, missing folder) has already been reported.
      if (ctx.currentProject() === document.project_dir) await ctx.openFile(document.path);
      return;
    }
    if (hasExtension(document.name, '.zip')) {
      const imported = await commands.importLibraryProject(document.path);
      if (imported.status === 'error') ctx.notify(t('library.importFailed', { error: imported.error }));
      else await ctx.openProject(imported.data);
      return;
    }
    if (hasExtension(document.name, '.epub')) {
      ctx.importBook({ path: document.path, name: document.name });
      return;
    }
    waiting.push({ path: document.path, name: document.name });
    if (ctx.currentProject()) {
      await importWaiting();
    } else {
      announcedWaiting = true;
      ctx.notify(t('mobile.openInWaiting', { name: document.name }));
    }
  }

  async function importWaiting(): Promise<void> {
    const projectDir = ctx.currentProject();
    if (!projectDir) return;
    const documents = waiting;
    waiting = [];
    if (announcedWaiting) ctx.notify(null);
    announcedWaiting = false;
    for (const document of documents) await ctx.importIntoProject(document.path, projectDir);
  }

  return {
    /** Take whatever the system has handed over since the last call. */
    receive: () => enqueue(async () => {
      const opened = await commands.takeOpenedDocuments();
      if (opened.status === 'error') return;
      for (const document of opened.data) await accept(document);
    }),
    /** Call once a project is open: documents that waited for one go into it. */
    projectOpened: () => (waiting.length > 0 ? enqueue(importWaiting) : Promise.resolve()),
  };
}
