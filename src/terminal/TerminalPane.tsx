import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionKind } from "../types";
import ContextMenu from "../chrome/ContextMenu";
import { useWorkspace } from "../store/workspace";
import { listenForPathDrop } from "../sidebar/dnd";
import { copyEverything, copyText, pasteInto, selectionOf } from "./clipboard";
import { dropTextFor } from "./dropText";
import { typedForPty } from "./halfWidth";
import { guardImeInput } from "./ime";
import { copyOnSelect } from "./copyOnSelect";
import { showScrollbarWhenScrollable } from "./scrollbar";
import { mountAltScrollRail } from "./altScroll";
import { createSession, killSession, writeSession } from "./ipc";
import { isAdminKind } from "./elevation";
import { listen } from "@tauri-apps/api/event";
import type { SessionExit } from "../types";
import {
  attachWebgl,
  createEntry,
  disposeEntry,
  getEntry,
  isMeasurable,
  noteInput,
  resetInputModes,
  syncSize,
  writeOutput,
} from "./termRegistry";

/** ConPTY repaints the whole screen on resize, so coalesce bursts of them. */
const RESIZE_DEBOUNCE_MS = 80;

/**
 * The grid a pane is spawned with when it mounts inside a hidden stage — every
 * project but the active one, each time the app starts.
 *
 * There is nothing to measure there, and measuring anyway yields about ten
 * columns, which is what the child would then be told it has. An ordinary size
 * is a better guess than a wrong measurement: the shell comes up readable, and
 * the first time the pane is actually shown `syncSize` replaces this with the
 * real thing.
 */
const HIDDEN_SPAWN_COLS = 120;
const HIDDEN_SPAWN_ROWS = 30;

interface Props {
  paneId: string;
  cwd: string;
  kind: SessionKind;
  /** Only used when the terminal is first created; later changes go through applyFontSize. */
  initialFontSize: number;
  /** Told once, for an administrator pane, whether its shell really started elevated. */
  onElevation?: (elevated: boolean) => void;
}

interface Menu {
  x: number;
  y: number;
  /** Captured when the menu opens, so "복사" copies what was right-clicked. */
  selection: string;
}

export default function TerminalPane({ paneId, cwd, kind, initialFontSize, onElevation }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fontSizeRef = useRef(initialFontSize);
  fontSizeRef.current = initialFontSize;
  // A ref, not a dependency: a new callback must not respawn the shell.
  const onElevationRef = useRef(onElevation);
  onElevationRef.current = onElevation;
  const [menu, setMenu] = useState<Menu | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const rightClick = useWorkspace((s) => s.prefs.rightClick);

  // Owns the whole lifetime of one PTY. React.StrictMode is deliberately not
  // used (see main.tsx): its double-mount would spawn two shells per pane.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const entry = createEntry(paneId, fontSizeRef.current);
    entry.term.open(host);
    entry.host = host;
    // Needs the textarea that open() creates, and must be in place before any typing.
    guardImeInput(entry.term);
    const stopCopyOnSelect = copyOnSelect(entry.term, host);
    const stopScrollbar = showScrollbarWhenScrollable(entry.term, host);
    const stopAltScrollRail = mountAltScrollRail(entry.term, host);
    attachWebgl(entry);
    if (isMeasurable(entry)) {
      entry.fit.fit();
    } else {
      // Resized rather than left at xterm's default so the grid and the PTY agree
      // on one size; the pane is hidden, so nothing is drawn twice for it.
      entry.term.resize(HIDDEN_SPAWN_COLS, HIDDEN_SPAWN_ROWS);
    }

    // Wire input before spawning: ConPTY opens with a cursor-position query and
    // stays silent until the terminal answers, and that answer comes through
    // onData like any keystroke.
    // xterm turns a native paste into onData synchronously inside its own
    // listener, so a flag raised in the capture phase covers exactly that call.
    let pasting = false;
    const markPaste = () => {
      pasting = true;
      window.setTimeout(() => {
        pasting = false;
      }, 0);
    };
    host.addEventListener("paste", markPaste, true);
    const onData = entry.term.onData((raw) => {
      // Full-width mode and voice typing put "　" and "ｗ" where " " and "w" were meant.
      const data = typedForPty(raw, pasting);
      // Before the write, so a report is on record by the time its echo arrives.
      noteInput(entry, data);
      void writeSession(paneId, data);
    });
    const onBinary = entry.term.onBinary((data) => {
      void writeSession(paneId, data);
    });

    // Opt-in IME tracing; the module is never pulled into a normal build.
    let stopImeWatch: (() => void) | null = null;
    let paneGone = false;
    if (import.meta.env.VITE_ICECMD_IME_DEBUG) {
      void import("./imeDebug").then((module) => {
        if (paneGone) return;
        stopImeWatch = module.watchIme(paneId, entry.term);
      });
    }

    entry.sentCols = entry.term.cols;
    entry.sentRows = entry.term.rows;
    void createSession(
      {
        sessionId: paneId,
        cwd,
        kind,
        cols: entry.term.cols,
        rows: entry.term.rows,
        // Read here rather than subscribed to: the child's environment is fixed
        // at spawn, so making this a dependency would kill and respawn a live
        // shell the moment the switch was flipped.
        forceColor: useWorkspace.getState().prefs.forceColor,
      },
      (chunk) => writeOutput(entry, chunk),
    )
      .then((elevated) => {
        if (!paneGone && isAdminKind(kind)) onElevationRef.current?.(elevated);
      })
      .catch((error: unknown) => {
        if (paneGone) return;
        entry.term.write(`\r\n\x1b[31m[셸을 시작하지 못했습니다: ${String(error)}]\x1b[0m\r\n`);
      });

    // 관리자 셸이 끝나면(UAC 거절 포함) 이름표의 "관리자"를 거둔다.
    const stopExitWatch = isAdminKind(kind)
      ? listen<SessionExit>("session-exit", (event) => {
          if (!paneGone && event.payload.sessionId === paneId) onElevationRef.current?.(false);
        })
      : null;

    let resizeTimer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        syncSize(entry);
      }, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(host);

    return () => {
      paneGone = true;
      void stopExitWatch?.then((unlisten) => unlisten());
      stopImeWatch?.();
      stopCopyOnSelect();
      stopScrollbar();
      stopAltScrollRail();
      observer.disconnect();
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      host.removeEventListener("paste", markPaste, true);
      onData.dispose();
      onBinary.dispose();
      void killSession(paneId);
      disposeEntry(paneId);
    };
  }, [paneId, cwd, kind]);

  /*
   * The right button never reaches xterm.js.
   *
   * A TUI that has asked for mouse reporting — claude and codex both do — gets
   * every button press forwarded to it as an escape sequence, and a CLI that
   * treats button 2 as "paste" then pastes on its own while this app is also
   * putting up its menu. That is the duplicate: two independent pastes from one
   * click. Swallowing the press in the capture phase, on an ancestor of xterm's
   * own element, means only one of them can ever happen — the one asked for
   * here. `contextmenu` is a separate event and still arrives.
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const swallowRightButton = (event: MouseEvent) => {
      if (event.button !== 2) return;
      event.preventDefault();
      event.stopPropagation();
    };
    for (const type of ["mousedown", "mouseup", "auxclick"] as const) {
      host.addEventListener(type, swallowRightButton, true);
    }
    return () => {
      for (const type of ["mousedown", "mouseup", "auxclick"] as const) {
        host.removeEventListener(type, swallowRightButton, true);
      }
    };
  }, []);

  // The class is toggled by hand rather than through state: a drag fires an
  // `over` event continuously, and re-rendering a terminal on each one would
  // cost far more than the outline is worth.
  const markDrop = useCallback(
    (inside: boolean) => hostRef.current?.classList.toggle("drop-active", inside),
    [],
  );

  // Dropping files or folders on a pane types their paths at the cursor.
  useEffect(() => {
    const pending = listenForPathDrop({
      element: () => hostRef.current,
      onHover: markDrop,
      onDrop: (dropped) => {
        markDrop(false);
        void writeSession(paneId, dropTextFor(dropped.map((entry) => entry.path)));
      },
    });
    return () => {
      void pending.then((unlisten) => unlisten());
    };
  }, [paneId, markDrop]);

  return (
    <>
      <div
        className="terminal-host"
        ref={hostRef}
        /*
         * Blocking the WebView2 menu took Edge's copy/paste with it, so the pane
         * offers its own — or pastes outright, if that is what the user set in
         * 설정. 복사·붙여넣기 단축키는 어느 쪽이든 같은 두 가지를 한다.
         */
        onContextMenu={(event) => {
          event.preventDefault();
          if (rightClick === "paste") {
            void pasteInto(paneId);
            return;
          }
          setMenu({ x: event.clientX, y: event.clientY, selection: selectionOf(paneId) });
        }}
      />
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={closeMenu}
          entries={[
            // Offered only when there is something to copy, rather than shown greyed.
            ...(menu.selection
              ? [{ label: "복사", onSelect: () => void copyText(menu.selection) }]
              : []),
            // The one copy that needs no selection first, which is what a pane
            // full of something worth reporting usually is.
            { label: "모두 복사", onSelect: () => void copyEverything(paneId) },
            { label: "붙여넣기", onSelect: () => void pasteInto(paneId) },
            { label: "모두 선택", onSelect: () => getEntry(paneId)?.term.selectAll() },
            // Scrollback only: the shell keeps its prompt and whatever is typed
            // on it, which `cls` would not.
            { label: "화면 지우기", onSelect: () => getEntry(paneId)?.term.clear() },
            // For the pane a CLI left reporting mouse moves at a shell that only
            // echoes them; see `writeOutput`. cmd.exe has no `reset` of its own.
            { label: "입력 모드 초기화", onSelect: () => resetInputModes(paneId) },
          ]}
        />
      )}
    </>
  );
}
