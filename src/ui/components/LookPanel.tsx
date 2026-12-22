import '../looks.css';
import { useState } from 'preact/hooks';
import { CHIP_COLOURS, LOOKS, MOTIONS } from '../looks';
import { settingsStore, TRAIN_MODES, type TrainMode, updateSettings, useStore } from '../store';
import { loadMotion } from '../switch-motion';
import { Modal, Seg } from './Controls';

const noteOf = (list: typeof LOOKS, id: string) => list.find((x) => x.id === id)?.note;

/** Look, chip colour and switch animation. Every choice applies at once. */
export default function LookPanel({ onClose }: { onClose: () => void }) {
  const s = useStore(settingsStore);
  const [sample, setSample] = useState<TrainMode>('practice');
  const pickMotion = (motion: string) => {
    updateSettings({ motion });
    // Show it straight away on the sample switch.
    void loadMotion(motion).then(() => {
      if (settingsStore.get().motion === motion) setSample((m) => (m === 'practice' ? 'weak' : 'practice'));
    });
  };
  return (
    <Modal title="Look" onClose={onClose}>
      <div class="look-list looks" role="group" aria-label="Look">
        {LOOKS.map((l) => (
          <button key={l.id} type="button" class="look-choice" aria-pressed={s.look === l.id} onClick={() => updateSettings({ look: l.id })}>
            <span class="look-sample" data-look={l.id} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {l.name}
          </button>
        ))}
      </div>
      <p class="note">{noteOf(LOOKS, s.look)}</p>
      {s.look === 'today' && (
        <Seg<'dark' | 'light'>
          label="Dark or light"
          value={s.theme}
          onChange={(theme) => updateSettings({ theme })}
          options={[
            { id: 'dark', label: 'Dark' },
            { id: 'light', label: 'Light' },
          ]}
        />
      )}

      <h3>Chip colour</h3>
      <div class="look-list" role="group" aria-label="Chip colour">
        {CHIP_COLOURS.map((c) => (
          <button key={c.id} type="button" class={`look-chip${c.id === 'auto' ? ' auto' : ''}`} data-chip={c.id} title={c.name} aria-label={c.name} aria-pressed={s.chip === c.id} onClick={() => updateSettings({ chip: c.id })}>
            {c.id === 'auto' ? c.name : <span class="chip-disc" />}
          </button>
        ))}
      </div>

      <h3>Switch animation</h3>
      <div class="look-try">
        <Seg<TrainMode> label="Try the animation" value={sample} onChange={setSample} options={TRAIN_MODES} />
      </div>
      <div class="look-list" role="group" aria-label="Switch animation">
        {MOTIONS.map((m) => (
          <button key={m.id} type="button" class={`chipbtn${s.motion === m.id ? ' on' : ''}`} aria-pressed={s.motion === m.id} onClick={() => pickMotion(m.id)}>
            {m.name}
          </button>
        ))}
      </div>
      <p class="note">{noteOf(MOTIONS, s.motion)}</p>
    </Modal>
  );
}
