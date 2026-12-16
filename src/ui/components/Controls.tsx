import type { ComponentChildren } from 'preact';
import { useEffect } from 'preact/hooks';

/** Segmented control (single choice). */
export function Seg<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { id: T; label: string; disabled?: boolean; hint?: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div class="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          class={value === o.id ? 'on' : ''}
          disabled={o.disabled}
          title={o.hint}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Multi-select chips. An empty selection means "any". */
export function ChipSelect({
  selected,
  options,
  onChange,
  anyLabel,
  label,
}: {
  selected: string[];
  options: { id: string; label: string; disabled?: boolean; note?: string }[];
  onChange: (v: string[]) => void;
  anyLabel?: string;
  label: string;
}) {
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <div class="chips" role="group" aria-label={label}>
      {anyLabel && (
        <button type="button" class={`chipbtn${selected.length === 0 ? ' on' : ''}`} aria-pressed={selected.length === 0} onClick={() => onChange([])}>
          {anyLabel}
        </button>
      )}
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          class={`chipbtn${selected.includes(o.id) ? ' on' : ''}`}
          aria-pressed={selected.includes(o.id)}
          disabled={o.disabled}
          onClick={() => toggle(o.id)}
        >
          {o.label}
          {o.note && <span class="chip-note">{o.note}</span>}
        </button>
      ))}
    </div>
  );
}

/** Bottom sheet / centred dialog. Escape and a tap on the backdrop close it. */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', on);
    document.body.classList.add('modal-open');
    return () => {
      window.removeEventListener('keydown', on);
      document.body.classList.remove('modal-open');
    };
  }, [onClose]);
  return (
    <div class="modal-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal" role="dialog" aria-modal="true" aria-label={title}>
        <div class="row modal-head">
          <h2>{title}</h2>
          <span class="spacer" />
          <button class="btn small ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** True when keyboard shortcuts should be ignored (typing in a field, or a dialog is open). */
export function shortcutsBlocked(e: KeyboardEvent): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey) return true;
  const t = e.target as HTMLElement | null;
  const tag = t?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable) return true;
  return document.body.classList.contains('modal-open');
}

/** Copies text; falls back to a hidden textarea where the async clipboard API is unavailable. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the fallback */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/** Saves text as a file download via a Blob URL. */
export function downloadText(filename: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
