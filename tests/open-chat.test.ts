import { afterEach, describe, expect, it, vi } from 'vitest';
import { openChat } from '../src/ui/open-chat';

/** A new tab that has not loaded anything yet. */
function emptyTab() {
  const document = Object.assign(new EventTarget(), { hidden: true });
  const show = (visible: boolean) => {
    document.hidden = !visible;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  return { document, show, close: vi.fn(), opener: {} as unknown };
}

describe('openChat', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('closes an empty tab on the way back from the app, not when it first appears', () => {
    const tab = emptyTab();
    const open = vi.fn(() => tab);
    vi.stubGlobal('window', { open });
    openChat('https://chat.example/new');
    expect(open).toHaveBeenCalledWith('https://chat.example/new', '_blank');
    expect(tab.opener).toBeNull();
    tab.show(true);
    tab.show(false);
    expect(tab.close).not.toHaveBeenCalled();
    tab.show(true);
    expect(tab.close).toHaveBeenCalledOnce();
  });

  it('does nothing when the tab is blocked', () => {
    vi.stubGlobal('window', { open: () => null });
    expect(() => openChat('https://chat.example/new')).not.toThrow();
  });
});
