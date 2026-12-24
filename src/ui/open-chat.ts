/**
 * Opens a chat in a new tab. On phones and tablets the system may hand the link to the chat's own
 * app instead, which leaves the new tab empty and in front of the trainer. Such a tab closes itself
 * when the player comes back to it. One that loaded a page is left alone: loading replaces its
 * document, and this listener with it.
 */
export function openChat(url: string): void {
  const tab = window.open(url, '_blank');
  if (!tab) return;
  tab.opener = null;
  let left = false;
  tab.document.addEventListener('visibilitychange', () => {
    if (tab.document.hidden) left = true;
    else if (left) tab.close();
  });
}
