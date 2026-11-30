/**
 * Makes Windows Hangul IME text reach the shell exactly once.
 *
 * Measured on WebView2 (see `imeDebug.ts`, which produced the trace below). This
 * IME sometimes commits a syllable without ever firing composition events:
 *
 *   +14049  keydown keyCode=229      xterm queues its textarea-diff fallback
 *   +14050  keypress                 xterm sends "안"                     ①
 *   +14051  input insertText "안"    textarea goes from "" to "안"
 *   +14056  the queued fallback runs diff is "안", so it sends it again    ②
 *
 * The fallback exists so that non-composition characters typed while an IME is
 * active still reach the shell, and it decides what to send by diffing the
 * textarea on a `setTimeout(0)`. That timer races the IME's own `input` event:
 * fire first and the diff is empty, fire second and the syllable is sent twice.
 * The same trace shows both outcomes one keystroke apart — which is why the
 * doubling looked random. So the fallback is never queued: xterm consults the
 * custom key handler before its composition helper, and for keyCode 229 that
 * helper ends the keydown anyway, so returning false changes nothing else.
 *
 * Doing only that (0.5.0 – 0.6.5) left a hole. The fallback was also the one
 * route for text that arrives as an `input` event with no keypress in front of
 * it: xterm's own input handler ignores a composed event while a key is down,
 * so such text went nowhere — a keystroke silently swallowed. That case is
 * delivered here instead, and only when neither a keypress nor xterm will.
 *
 * Until 0.6.13 "neither a keypress nor xterm will" was guessed from the order
 * of key events, which a remote desktop does not keep. Over RustDesk into the
 * macOS app the text lands *before* its keydown (measured typing 어떻게):
 *
 *   keydown Shift                      xterm now waits for a keypress
 *   input insertText "ㄸ"              neither xterm nor the old guess sent it
 *   keydown 229 "ㄸ"
 *   input insertReplacementText "떠"   DEL + "떠" — the DEL took the 어
 *
 * So the guard no longer guesses: it watches what actually went out since the
 * last keydown or input, and sends the text only if nothing did.
 *
 * The macOS Korean IME in WKWebView does not compose at all (measured 0.6.7,
 * typing 안녕하세요):
 *
 *   input insertText "ㅎ"             xterm sends "ㅎ"
 *   input insertReplacementText "하"  the "ㅎ" is rewritten in place — dropped
 *   input insertReplacementText "핫"
 *   input insertReplacementText "하"  the ㅅ moves on to the next syllable,
 *   input insertText "세"             which arrives whole
 *
 * xterm only knows insertText, so the shell kept the first jamo of every
 * syllable that did not begin with a borrowed consonant: "ㅇㄴㅎ세요". A
 * replacement is sent here as what it does to the textarea — one DEL per
 * character it took away, then what it put in.
 */
import type { Terminal } from "@xterm/xterm";

/** Every IME keystroke arrives under this keyCode, whatever key was pressed. */
const IME_KEY_CODE = 229;
/** What the Backspace key sends; the line editor takes it as one character back. */
const DEL = "\x7f";

/**
 * What turned `before` into `after`, both ending at the caret: how many
 * characters came off the end and what went on. Counted in code points, so a
 * Hangul syllable is one character — as it is to the line editor.
 */
function replacementEdit(before: string, after: string): string {
  const old = Array.from(before);
  const now = Array.from(after);
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) same += 1;
  return DEL.repeat(old.length - same) + now.slice(same).join("");
}

/** Call after `term.open()`: the textarea the IME writes into is created there. */
export function guardImeInput(term: Terminal): void {
  const area = term.textarea;
  if (!area) throw new Error("guardImeInput needs a terminal that has been opened");

  let inComposition = false;
  // Compositions that have ended but whose text xterm has not sent yet.
  let compositionsSending = 0;
  // Everything xterm (or this guard) sent since the last keydown or input event.
  // All of xterm's synchronous routes for a keystroke's text — its keydown, its
  // keypress, its own input handler — run before the input listener below, so
  // by then this says whether the text has gone out.
  let sentSinceMark = "";
  term.onData((data) => {
    sentSinceMark += data;
  });

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    sentSinceMark = "";
    if (event.keyCode !== IME_KEY_CODE) return true;

    // Ending the keydown here also skips the scroll xterm would have done, and
    // typing is exactly when the user wants to be looking at the prompt.
    const buffer = term.buffer.active;
    if (buffer.viewportY !== buffer.baseY) term.scrollToBottom();
    return false;
  });

  area.addEventListener("compositionstart", () => {
    inComposition = true;
  });
  area.addEventListener("compositionend", () => {
    inComposition = false;
    // xterm sends a finished composition from a setTimeout(0) queued by its own
    // listener, which was added in open() and so ran before this one. Text that
    // lands until that timer fires is picked up by that same send. (Input that
    // lands *between* the two timers would be missed by both; that takes a new
    // IME keystroke inside one turn of the timer queue, and was never seen.)
    compositionsSending += 1;
    window.setTimeout(() => {
      compositionsSending -= 1;
    }, 0);
  });
  area.addEventListener("input", (event) => {
    if (!(event instanceof InputEvent) || event.inputType !== "insertText" || !event.data) return;
    const alreadySent = sentSinceMark.endsWith(event.data);
    sentSinceMark = "";
    // Text inside a composition, or right behind one, rides with xterm's send.
    if (inComposition || compositionsSending > 0) return;
    if (alreadySent) return;
    // Nothing else delivered it. Over a remote desktop the text can land before
    // the keydown it belongs to, with Shift already down; xterm then waits for a
    // keypress that never comes. An IME that commits twice under one key also
    // comes through here, once per commit.
    term.input(event.data);
    sentSinceMark = "";
  });

  // The textarea as it stood before a replacement, read again once it has landed.
  let beforeReplacement: string | null = null;
  area.addEventListener("beforeinput", (event) => {
    beforeReplacement = event.inputType === "insertReplacementText" ? area.value : null;
  });
  area.addEventListener("input", (event) => {
    if (!(event instanceof InputEvent) || event.inputType !== "insertReplacementText") return;
    const before = beforeReplacement;
    beforeReplacement = null;
    if (before === null) return;
    // Rewriting a syllable as itself, which this IME does on every keystroke, sends nothing.
    const edit = replacementEdit(before, area.value);
    if (edit) term.input(edit);
    sentSinceMark = "";
  });
}
