const SAVE_DELAY_MS = 1000;
const RETRY_DELAY_MS = 5000;

export type DraftSaveStatus = 'saved' | 'unsaved' | 'saving' | 'error' | 'restoring';

export function createDraftAutosave({
  initialSnapshot,
  currentSnapshot,
  saveSnapshot,
  onStatus,
}: {
  initialSnapshot: string;
  currentSnapshot: () => string;
  saveSnapshot: (snapshot: string) => Promise<void>;
  onStatus: (status: DraftSaveStatus) => void;
}) {
  let lastSaved = initialSnapshot;
  let lastObserved = initialSnapshot;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> | undefined;
  let restoring = false;
  let disposed = false;

  function schedule(failed = false) {
    clearTimeout(timer);
    if (disposed || restoring) return;
    if (!saving && currentSnapshot() === lastSaved) {
      onStatus('saved');
      return;
    }
    onStatus(failed ? 'error' : 'unsaved');
    if (!saving) timer = setTimeout(flush, failed ? RETRY_DELAY_MS : SAVE_DELAY_MS);
  }

  async function save(snapshot: string) {
    await saveSnapshot(snapshot);
    lastSaved = snapshot;
  }

  function flush() {
    if (disposed || restoring || saving) return;
    const snapshot = currentSnapshot();
    if (snapshot === lastSaved) {
      onStatus('saved');
      return;
    }
    onStatus('saving');
    saving = save(snapshot).then(() => finishSave(false), () => finishSave(true));
  }

  function finishSave(failed: boolean) {
    saving = undefined;
    schedule(failed);
  }

  return {
    changed() {
      const snapshot = currentSnapshot();
      if (snapshot === lastObserved) return;
      lastObserved = snapshot;
      schedule();
    },
    async restore<T>(readDraft: () => Promise<T>, applyDraft: (draft: T) => void) {
      if (disposed || restoring) return;
      restoring = true;
      clearTimeout(timer);
      onStatus('restoring');
      try {
        // An older PATCH must finish before the server replaces the draft.
        await saving;
        if (disposed) return;
        const draft = await readDraft();
        if (disposed) return;
        applyDraft(draft);
        lastSaved = lastObserved = currentSnapshot();
      } finally {
        restoring = false;
        schedule();
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      if (restoring) return;
      // Capture this editor's graph before another editor can load into the store.
      const snapshot = currentSnapshot();
      void Promise.resolve(saving)
        .then(async () => {
          if (snapshot !== lastSaved) await save(snapshot);
        })
        .catch(() => undefined);
    },
  };
}
