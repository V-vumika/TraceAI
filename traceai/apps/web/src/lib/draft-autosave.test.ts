import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDraftAutosave } from './draft-autosave';

function editor(saveSnapshot = vi.fn<(snapshot: string) => Promise<void>>().mockResolvedValue(undefined)) {
  let snapshot = 'saved draft';
  const onStatus = vi.fn();
  const autosave = createDraftAutosave({
    initialSnapshot: snapshot,
    currentSnapshot: () => snapshot,
    saveSnapshot,
    onStatus,
  });
  return {
    autosave,
    saveSnapshot,
    onStatus,
    edit(value: string) {
      snapshot = value;
      autosave.changed();
    },
  };
}

describe('draft autosave and restore', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for an active save and discards queued edits after restore', async () => {
    const inFlight = Promise.withResolvers<void>();
    const draft = editor(vi.fn().mockReturnValueOnce(inFlight.promise));
    draft.edit('first edit');
    await vi.advanceTimersByTimeAsync(1000);
    expect(draft.saveSnapshot).toHaveBeenCalledWith('first edit');

    draft.edit('later edit');
    const readVersion = vi.fn().mockResolvedValue('old version');
    const restored = draft.autosave.restore(readVersion, draft.edit);
    await vi.runAllTimersAsync();
    expect(readVersion).not.toHaveBeenCalled();
    expect(draft.saveSnapshot).toHaveBeenCalledTimes(1);

    inFlight.resolve();
    await restored;
    await vi.runAllTimersAsync();
    expect(draft.onStatus).toHaveBeenLastCalledWith('saved');
    expect(draft.saveSnapshot).toHaveBeenCalledTimes(1);

    draft.edit('edit after restore');
    await vi.runAllTimersAsync();
    expect(draft.saveSnapshot).toHaveBeenLastCalledWith('edit after restore');
  });

  it('resumes saving the current draft if restore fails', async () => {
    const draft = editor();
    draft.edit('unsaved edit');
    const unavailable = new Error('Version unavailable');

    await expect(draft.autosave.restore(async () => { throw unavailable; }, draft.edit))
      .rejects.toBe(unavailable);
    await vi.runAllTimersAsync();

    expect(draft.saveSnapshot).toHaveBeenCalledExactlyOnceWith('unsaved edit');
    expect(draft.onStatus).toHaveBeenLastCalledWith('saved');
  });
});
