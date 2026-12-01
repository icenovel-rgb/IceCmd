/**
 * Harness check for the scrollbar. Dev-only: loaded with the harness, never part
 * of a normal build.
 *
 * xterm 6 fades its scrollbar out unless the pointer is over it, so reading back
 * through a long answer gave no sign that there was more above. With scrollback
 * in the pane, the bar has to be on screen with no pointer anywhere near it.
 */
import type { TermEntry } from "./terminal/termRegistry";
import { writeSession } from "./terminal/ipc";

type Check = (name: string, ok: boolean, detail?: string) => void;

/** Comfortably more than any pane is tall, so the buffer must scroll. */
const LINES = 200;
const SETTLE_MS = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function checkScrollbarShown(entry: TermEntry, check: Check): Promise<void> {
  const host = entry.host;
  check("the pane has a host to hold the scrollbar", Boolean(host));
  if (!host) return;

  const lines = Array.from({ length: LINES }, (_, i) => `scroll check line ${i + 1}`).join("\r\n");
  await new Promise<void>((resolve) => entry.term.write(`${lines}\r\n`, resolve));
  await sleep(SETTLE_MS);

  const bar = host.querySelector<HTMLElement>(".xterm-scrollable-element > .scrollbar.vertical");
  check("the pane has a vertical scrollbar", Boolean(bar));
  if (!bar) return;
  check(
    "a pane with scrollback marks itself scrollable",
    host.classList.contains("has-scrollback"),
    `baseY=${entry.term.buffer.active.baseY}`,
  );
  const style = getComputedStyle(bar);
  check(
    "its scrollbar is on screen without hovering",
    style.opacity === "1" && style.pointerEvents !== "none",
    `opacity=${style.opacity} pointer-events=${style.pointerEvents}`,
  );
  const slider = bar.querySelector<HTMLElement>(".slider");
  const sliderHeight = slider?.getBoundingClientRect().height ?? 0;
  check(
    "and its thumb is shorter than the track",
    sliderHeight > 0 && sliderHeight < bar.getBoundingClientRect().height,
    `thumb=${sliderHeight.toFixed(0)} track=${bar.getBoundingClientRect().height.toFixed(0)}`,
  );
}

const write = (entry: TermEntry, data: string) =>
  new Promise<void>((resolve) => entry.term.write(data, resolve));

const press = (target: HTMLElement) => {
  const rect = target.getBoundingClientRect();
  const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, bubbles: true, cancelable: true };
  target.dispatchEvent(new MouseEvent("mousedown", { ...at, button: 0, buttons: 1 }));
  document.dispatchEvent(new MouseEvent("mouseup", { ...at, button: 0, buttons: 0 }));
};

/** What the pane sends while `act` runs, read off xterm rather than the shell. */
async function sentDuring(entry: TermEntry, act: () => void): Promise<string> {
  let sent = "";
  const listener = entry.term.onData((data) => {
    sent += data;
  });
  act();
  await sleep(120);
  listener.dispose();
  return sent;
}

const visible = (node: HTMLElement | null) =>
  Boolean(node) && getComputedStyle(node as HTMLElement).display !== "none" && (node as HTMLElement).getBoundingClientRect().height > 0;

/**
 * A full-screen program (claude's `"tui": "fullscreen"`) draws on the alternate
 * screen, where xterm has no history and so no scrollbar. The rail stands in for
 * it and turns presses into wheel notches for the program.
 *
 * Run on a pane of its own: the notches are typed at the live shell under it.
 */
export async function checkAltScreenRail(entry: TermEntry, check: Check): Promise<void> {
  const host = entry.host;
  check("the rail pane has a host", Boolean(host));
  if (!host) return;
  const rail = host.querySelector<HTMLElement>(".alt-scroll-rail");
  check("the pane carries a full-screen scroll rail", Boolean(rail));
  if (!rail) return;
  check("the rail stays out of the way on the normal screen", !visible(rail));

  await write(entry, "\x1b[?1049h\x1b[?1000h\x1b[?1006h");
  await sleep(SETTLE_MS);
  check("the rail shows once a program takes the alternate screen", visible(rail));

  const screen = host.querySelector<HTMLElement>(".xterm-screen");
  const railRect = rail.getBoundingClientRect();
  const screenRect = screen?.getBoundingClientRect();
  check(
    "the rail covers no text cell",
    Boolean(screenRect) && railRect.left >= (screenRect?.right ?? Infinity) - 1,
    `rail.left=${railRect.left.toFixed(0)} screen.right=${screenRect?.right.toFixed(0)}`,
  );

  const up = rail.querySelector<HTMLElement>(".alt-scroll-arrow.up");
  const down = rail.querySelector<HTMLElement>(".alt-scroll-arrow.down");
  if (!up || !down) {
    check("the rail has both arrows", false);
    return;
  }
  const upSent = await sentDuring(entry, () => press(up));
  check("▲ sends a wheel-up report to a program that took the mouse", /\x1b\[<64;\d+;\d+M/.test(upSent), JSON.stringify(upSent));
  const downSent = await sentDuring(entry, () => press(down));
  check("▼ sends a wheel-down report", /\x1b\[<65;\d+;\d+M/.test(downSent), JSON.stringify(downSent));
  const wheelSent = await sentDuring(entry, () =>
    rail.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true })),
  );
  check("the wheel over the rail reaches the program", /\x1b\[<64;/.test(wheelSent), JSON.stringify(wheelSent));

  await write(entry, "\x1b[?1006l\x1b[?1000l");
  const arrowSent = await sentDuring(entry, () => press(down));
  check("without the mouse, ▼ is a down-arrow key", /\x1b[[O]B/.test(arrowSent), JSON.stringify(arrowSent));

  await write(entry, "\x1b[?1049l");
  await sleep(SETTLE_MS);
  check("the rail goes away with the alternate screen", !visible(rail));
  // The notches were typed at a live shell; clear the line they built.
  await writeSession(entry.paneId, "");
  await sleep(300);
}
