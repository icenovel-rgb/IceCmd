/**
 * Harness check for the scrollbar. Dev-only: loaded with the harness, never part
 * of a normal build.
 *
 * xterm 6 fades its scrollbar out unless the pointer is over it, so reading back
 * through a long answer gave no sign that there was more above. With scrollback
 * in the pane, the bar has to be on screen with no pointer anywhere near it.
 */
import type { TermEntry } from "./terminal/termRegistry";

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
