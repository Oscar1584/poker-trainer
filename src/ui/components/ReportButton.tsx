import { useEffect, useState } from 'preact/hooks';
import { Modal as Dialog } from './Controls';
import type { Feedback } from '../../session/types';

type ModalComponent = typeof import('./ReportModal').default;

/** Loads the report dialog only when it is first opened, to keep the main bundle small. */
export function ReportDialog({ feedback, onClose }: { feedback?: Feedback | null; onClose: () => void }) {
  const [Modal, setModal] = useState<ModalComponent | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void import('./ReportModal').then(
      m => active && setModal(() => m.default),
      () => active && setFailed(true),
    );
    return () => { active = false; };
  }, []);
  if (Modal) return <Modal feedback={feedback} onClose={onClose} />;
  return (
    <Dialog title="Report a problem" onClose={onClose}>
      <p role="status">{failed ? 'Could not open the form. Check your connection and try again.' : 'Loading form…'}</p>
    </Dialog>
  );
}

/** A "Report a problem" button with its dialog. */
export function ReportButton({ feedback, class: cls = 'btn small', label = 'Report a problem' }: { feedback?: Feedback | null; class?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button class={cls} onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && <ReportDialog feedback={feedback} onClose={() => setOpen(false)} />}
    </>
  );
}
