import { useEffect, useState } from 'preact/hooks';
import type { Feedback } from '../../session/types';

type ModalComponent = typeof import('./ReportModal').default;

/** Loads the report dialog only when it is first opened, to keep the main bundle small. */
export function ReportDialog({ feedback, onClose }: { feedback?: Feedback | null; onClose: () => void }) {
  const [Modal, setModal] = useState<ModalComponent | null>(null);
  useEffect(() => {
    void import('./ReportModal').then((m) => setModal(() => m.default));
  }, []);
  return Modal ? <Modal feedback={feedback} onClose={onClose} /> : null;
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
