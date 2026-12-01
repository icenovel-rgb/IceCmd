/**
 * A scroll rail for full-screen programs, which the terminal's own scrollbar
 * cannot serve.
 *
 * claude with `"tui": "fullscreen"` — and codex, vim, less — draws on the
 * alternate screen. There the terminal holds exactly one screenful and no
 * history: the program keeps its own transcript and scrolls it when the wheel
 * is turned. xterm's scrollbar has nothing to measure, so 0.6.14 hid it, and
 * the pane where long answers are actually read had no scrollbar at all.
 *
 * The rail stands where that scrollbar would be and drives the program the
 * only way the program listens: as wheel notches. They are dispatched on
 * xterm's screen, so xterm encodes them exactly as it would a real wheel — a
 * mouse report when the program asked for the mouse, an arrow key when it did
 * not. The program never says where in its history it is, so the rail has no
 * thumb that claims a position; it has arrows, a grip to drag, and a track to
 * hold.
 */
import type { Terminal } from "@xterm/xterm";

const ALT_CLASS = "on-alt-screen";
/** Pointer travel on the grip that turns into one notch. */
const DRAG_PX_PER_NOTCH = 12;
/** Held on an arrow or the track: the first repeat waits, then they come quickly. */
const REPEAT_DELAY_MS = 300;
const REPEAT_EVERY_MS = 60;

type Direction = -1 | 1;

/** One wheel notch, sent through xterm so it is encoded for whatever the program asked. */
export function sendWheelNotch(term: Terminal, direction: Direction): boolean {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) return false;
  const rect = screen.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  screen.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY: direction,
      deltaMode: WheelEvent.DOM_DELTA_LINE,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      bubbles: true,
      cancelable: true,
    }),
  );
  return true;
}

function element(className: string, text = ""): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

function buildRail(): { rail: HTMLDivElement; up: HTMLDivElement; down: HTMLDivElement; grip: HTMLDivElement } {
  const rail = element("alt-scroll-rail");
  rail.title = "전체화면 프로그램 스크롤 — 화살표를 누르고 있거나, 가운데를 끌거나, 휠을 굴린다";
  const up = element("alt-scroll-arrow up", "▲");
  const grip = element("alt-scroll-grip");
  const down = element("alt-scroll-arrow down", "▼");
  rail.append(up, grip, down);
  return { rail, up, down, grip };
}

/** Sends a notch now, then keeps sending while the button stays down. */
function holdToRepeat(notch: () => void): () => void {
  notch();
  let interval: number | null = null;
  const delay = window.setTimeout(() => {
    interval = window.setInterval(notch, REPEAT_EVERY_MS);
  }, REPEAT_DELAY_MS);
  return () => {
    window.clearTimeout(delay);
    if (interval !== null) window.clearInterval(interval);
  };
}

/** Grip drag: every DRAG_PX_PER_NOTCH of travel is one notch, down meaning newer. */
function dragToScroll(startY: number, notch: (direction: Direction) => void): (y: number) => void {
  let anchor = startY;
  return (y: number) => {
    const steps = Math.trunc((y - anchor) / DRAG_PX_PER_NOTCH);
    if (steps === 0) return;
    const direction: Direction = steps > 0 ? 1 : -1;
    for (let i = 0; i < Math.abs(steps); i += 1) notch(direction);
    anchor += steps * DRAG_PX_PER_NOTCH;
  };
}

function directionOfTrackPress(event: MouseEvent, grip: HTMLElement): Direction {
  const gripRect = grip.getBoundingClientRect();
  return event.clientY < gripRect.top + gripRect.height / 2 ? -1 : 1;
}

/**
 * Mounts the rail in `host` and shows it only while the alternate screen is up.
 * Returns the teardown.
 */
export function mountAltScrollRail(term: Terminal, host: HTMLElement): () => void {
  const { rail, up, down, grip } = buildRail();
  host.appendChild(rail);
  const notch = (direction: Direction) => {
    sendWheelNotch(term, direction);
  };

  let shown = false;
  const update = () => {
    const onAlt = term.buffer.active.type === "alternate";
    if (onAlt === shown) return;
    shown = onAlt;
    host.classList.toggle(ALT_CLASS, onAlt);
  };

  let release: (() => void) | null = null;
  const endPress = () => {
    release?.();
    release = null;
    document.removeEventListener("mouseup", endPress);
    document.removeEventListener("mousemove", onDrag);
    rail.classList.remove("dragging");
  };
  let dragMove: ((y: number) => void) | null = null;
  const onDrag = (event: MouseEvent) => dragMove?.(event.clientY);

  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    // Keeps the keyboard focus in the terminal and stops a text selection starting.
    event.preventDefault();
    event.stopPropagation();
    endPress();
    if (event.target === grip) {
      dragMove = dragToScroll(event.clientY, notch);
      rail.classList.add("dragging");
      release = () => {
        dragMove = null;
      };
      document.addEventListener("mousemove", onDrag);
    } else {
      const direction: Direction =
        event.target === up ? -1 : event.target === down ? 1 : directionOfTrackPress(event, grip);
      release = holdToRepeat(() => notch(direction));
    }
    document.addEventListener("mouseup", endPress);
  };

  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.deltaY !== 0) notch(event.deltaY < 0 ? -1 : 1);
  };

  rail.addEventListener("mousedown", onMouseDown);
  rail.addEventListener("wheel", onWheel, { passive: false });
  const subscriptions = [term.buffer.onBufferChange(update), term.onWriteParsed(update)];
  update();

  return () => {
    endPress();
    subscriptions.forEach((subscription) => subscription.dispose());
    rail.removeEventListener("mousedown", onMouseDown);
    rail.removeEventListener("wheel", onWheel);
    rail.remove();
    host.classList.remove(ALT_CLASS);
  };
}
