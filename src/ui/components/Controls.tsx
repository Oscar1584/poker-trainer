import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { playMotion } from '../switch-motion';

/** Move within a single-choice control, skipping disabled options. */
export function moveChoice(e: KeyboardEvent) {
  if (!(e.currentTarget instanceof HTMLElement)) return;
  const buttons = Array.from(e.currentTarget.querySelectorAll('button:not(:disabled)'));
  const i = buttons.indexOf(e.target as HTMLButtonElement);
  if (i < 0) return;
  const next: Record<string, number> = {
    Home: 0, End: buttons.length - 1, ArrowLeft: i - 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowDown: i + 1,
  };
  if (!Object.hasOwn(next, e.key)) return;
  e.preventDefault();
  const button = buttons[(next[e.key] + buttons.length) % buttons.length] as HTMLButtonElement;
  button.focus();
  button.click();
}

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
  const root = useRef<HTMLDivElement>(null);
  const index = options.findIndex((o) => o.id === value);
  const shown = useRef(index);
  useLayoutEffect(() => {
    const from = shown.current;
    shown.current = index;
    if (root.current && from >= 0 && index >= 0 && from !== index) playMotion(root.current, from, index);
  }, [index]);
  return (
    <div class="seg" ref={root} role="radiogroup" onKeyDown={moveChoice} aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          tabIndex={value === o.id ? 0 : -1}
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

/** A labelled dropdown. */
export function SelectField<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { id: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange((e.target as HTMLSelectElement).value as T)}>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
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
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const el = dialog.current!;
    el.focus();
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close.current();
      } else if (e.key === 'Tab') {
        const items = Array.from(el.querySelectorAll<HTMLElement>('button:enabled, a[href], input:enabled, textarea:enabled, select:enabled, summary, [tabindex="0"]'))
          .filter(item => item.tabIndex >= 0 && item.getClientRects().length);
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (i < 0 || (e.shiftKey ? i === 0 : i === items.length - 1)) {
          e.preventDefault();
          (items[e.shiftKey ? items.length - 1 : 0] ?? el).focus();
        }
      }
    };
    window.addEventListener('keydown', on);
    document.body.classList.add('modal-open');
    return () => {
      window.removeEventListener('keydown', on);
      document.body.classList.remove('modal-open');
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [title]);
  return (
    <div class="modal-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal" ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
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
  if ((e.key === 'Enter' || e.key === ' ') && t?.closest('button, a, summary')) return true;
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

/** Scrolls a section that was just opened by a button or a key into view (no-op where scrollIntoView options are unsupported). */
export function revealSection(el: HTMLElement | null): void {
  if (!el) return;
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  try {
    el.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  } catch {
    /* old browsers */
  }
}

/** Whether a media query matches, kept up to date. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const on = () => setMatches(list.matches);
    on();
    list.addEventListener('change', on);
    return () => list.removeEventListener('change', on);
  }, [query]);
  return matches;
}
