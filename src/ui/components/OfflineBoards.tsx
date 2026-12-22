import { useEffect } from 'preact/hooks';
import { plural } from '../format';
import { createStore, useStore } from '../store';

/*
 * Flops and turns without a connection: how many boards are saved on this device, how many are
 * left, and saving more. The state lives here rather than in a screen, so saving goes on while the
 * player trains.
 */

interface OfflineState {
  /** Null until counted. */
  boards: { saved: number; total: number; megabytesEach: number } | null;
  saving: { done: number; count: number } | null;
  error: string | null;
}

const offlineStore = createStore<OfflineState>({ boards: null, saving: null, error: null });
const patch = (p: Partial<OfflineState>): void => offlineStore.set((s) => ({ ...s, ...p }));
let stop: AbortController | null = null;

async function countBoards(): Promise<void> {
  const { savedBoards, MB_PER_BOARD } = await import('../../data/boards');
  const { saved, total } = await savedBoards();
  patch({ boards: { saved: saved.size, total, megabytesEach: MB_PER_BOARD } });
}

async function save(count: number): Promise<void> {
  if (stop) return;
  stop = new AbortController();
  patch({ saving: { done: 0, count }, error: null });
  try {
    const { saveBoards } = await import('../../data/boards');
    await saveBoards(count, (done) => patch({ saving: { done, count } }), stop.signal);
  } catch (err) {
    const full = (err as Error)?.name === 'QuotaExceededError';
    patch({ error: full ? 'There is no space left for more boards on this device.' : 'Saving stopped. Check your connection and try again: the boards already saved are kept.' });
  } finally {
    stop = null;
    await countBoards().catch(() => undefined);
    patch({ saving: null });
  }
}

async function remove(): Promise<void> {
  const { removeSavedBoards } = await import('../../data/boards');
  await removeSavedBoards();
  await countBoards();
}

function useOfflineBoards(): OfflineState {
  const state = useStore(offlineStore);
  useEffect(() => {
    void countBoards().catch(() => undefined);
  }, []);
  return state;
}

/** One line for the Train screen. */
export function OfflineNote() {
  const { boards } = useOfflineBoards();
  if (!boards) return null;
  const { saved, total } = boards;
  const text = navigator.onLine
    ? `Offline training: ${saved} of ${total} boards saved.`
    : saved
      ? `You are offline. Flops and turns are dealt from the ${plural(saved, 'board')} saved on this device.`
      : 'You are offline and no boards are saved, so only Preflop works until you are connected again.';
  return (
    <p class="note offline-note">
      {text} <a href="#/settings?s=offline">{!saved ? 'Save boards' : saved < total ? 'Save more' : 'Manage'}</a>
    </p>
  );
}

const SOME = 100;

/** The Settings section. */
export function OfflineSection() {
  const { boards, saving, error } = useOfflineBoards();
  const saved = (boards?.saved ?? 0) + (saving?.done ?? 0);
  const left = boards ? boards.total - saved : 0;
  const size = (count: number): string => `about ${Math.ceil(count * (boards?.megabytesEach ?? 0))} MB`;
  return (
    <section class="panel" id="settings-offline">
      <h2>Train offline</h2>
      <p>
        Preflop always works offline. Flops and turns use the solver's answers for each board, so without a connection you train on the boards saved
        here. They don't run out: a saved board keeps giving you new hands.
      </p>
      {!boards ? (
        <span class="spinner tiny" />
      ) : (
        <>
          <p>
            <b>
              {saved} of {boards.total} boards saved
            </b>{' '}
            · {left ? `${left} left to save (${size(left)})` : 'everything is saved'}
          </p>
          <progress max={boards.total} value={saved} aria-label="Boards saved" />
          {error && <p class="wrong" role="alert">{error}</p>}
          <div class="row">
            {saving ? (
              <button class="btn" onClick={() => stop?.abort()}>
                <span class="spinner tiny" /> Stop saving
              </button>
            ) : (
              <>
                {left > SOME && (
                  <button class="btn primary" onClick={() => void save(SOME)}>
                    Save {SOME} more ({size(SOME)})
                  </button>
                )}
                {left > 0 && (
                  <button class="btn" onClick={() => void save(left)}>
                    Save all ({size(left)})
                  </button>
                )}
                {saved > 0 && (
                  <button class="btn ghost" onClick={() => void remove()}>
                    Remove saved boards
                  </button>
                )}
              </>
            )}
          </div>
          <p class="note">The first boards saved cover every kind of flop. Keep the app open while it saves. When the solver data is updated, save the boards again.</p>
        </>
      )}
    </section>
  );
}
