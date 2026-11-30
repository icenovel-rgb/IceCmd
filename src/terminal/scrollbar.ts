/**
 * Keeps the scrollbar on screen while there is history above the viewport.
 *
 * xterm.js 6 replaced the native scrollbar with VS Code's own, which stays at
 * opacity 0 until the pointer moves over it or the view scrolls, and fades out
 * again 0.8s later. Reading back through a long claude or codex answer, there
 * was nothing to show that more lay above or how far — and over a remote
 * desktop, where hover effects lag or never arrive, it never appeared at all.
 *
 * The library decides visibility itself (the setting is fixed at "auto"), so
 * the host gets a class while the normal buffer holds scrollback and
 * `styles.css` overrides the fade under it. The alternate screen has no
 * scrollback, and a full-screen TUI scrolls itself, so the bar stays hidden
 * there rather than showing a thumb that moves nothing.
 */
import type { Terminal } from "@xterm/xterm";

const SCROLLABLE_CLASS = "has-scrollback";

export function showScrollbarWhenScrollable(term: Terminal, host: HTMLElement): () => void {
  let shown = false;
  const update = () => {
    const buffer = term.buffer.active;
    const scrollable = buffer.type === "normal" && buffer.baseY > 0;
    if (scrollable === shown) return;
    shown = scrollable;
    host.classList.toggle(SCROLLABLE_CLASS, scrollable);
  };

  const subscriptions = [
    term.onWriteParsed(update),
    term.onScroll(update),
    term.onResize(update),
    term.buffer.onBufferChange(update),
  ];
  update();

  return () => {
    subscriptions.forEach((subscription) => subscription.dispose());
    host.classList.remove(SCROLLABLE_CLASS);
  };
}
