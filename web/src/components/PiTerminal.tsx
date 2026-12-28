import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import "./PiTerminal.css";

import { noteActivity } from "../lib/activity";
import { terminalWebSocketUrl, type PiTerminalTarget } from "../lib/terminal-url";

export type { PiTerminalTarget };

/** Output this size within a few seconds is Pi working, not a footer or status-line redraw. */
const WATCHED_OUTPUT_CHARS = 1024;
const WATCH_WINDOW_MS = 5_000;

type PiTerminalServerMessage =
  | { type: "ready"; pid: number }
  | { type: "output"; data: string }
  | { type: "exit"; exitCode: number; signal: number }
  | { type: "error"; message: string };

type TerminalStatus = "connecting" | "connected" | "closed" | "error";

function terminalTheme(): NonNullable<ConstructorParameters<typeof Terminal>[0]>["theme"] {
  const styles = getComputedStyle(document.documentElement);
  return {
    background: styles.getPropertyValue("--panel2").trim(),
    foreground: styles.getPropertyValue("--text").trim(),
    cursor: styles.getPropertyValue("--text").trim(),
    cursorAccent: styles.getPropertyValue("--panel2").trim(),
    selectionBackground: `color-mix(in srgb, ${styles.getPropertyValue("--accent").trim()} 35%, transparent)`,
    black: "#484f58",
    red: styles.getPropertyValue("--danger").trim(),
    green: styles.getPropertyValue("--success").trim(),
    yellow: styles.getPropertyValue("--attention").trim(),
    blue: styles.getPropertyValue("--accent").trim(),
    magenta: styles.getPropertyValue("--thread-accent").trim(),
    cyan: styles.getPropertyValue("--link").trim(),
    white: styles.getPropertyValue("--text").trim(),
  };
}

/** Cmd+Up/Down -> the xterm Ctrl+Home/Ctrl+End sequences Pi binds to transcript top/bottom. */
const TRANSCRIPT_JUMP_KEYS: Record<string, string | undefined> = { ArrowUp: "\x1b[1;5H", ArrowDown: "\x1b[1;5F" };

/** `localStorage[TERMINAL_RENDERER_KEY] = "dom"` opts out of the GPU renderer (debugging, DOM-reading tests). */
export const TERMINAL_RENDERER_KEY = "pi-review-terminal-renderer";

/**
 * Prefer xterm's WebGL renderer: on Pi's full-screen redraws at 270x54 (M4 Pro, headed Chrome) the
 * DOM renderer drops to ~37 fps (p95 frame 42ms) while WebGL holds 60. Falls back to DOM when WebGL is
 * unavailable or its context is lost (e.g. too many live contexts); `data-renderer` records which.
 */
function useGpuRenderer(terminal: Terminal, surface: HTMLElement): void {
  surface.dataset.renderer = "dom";
  if (localStorage.getItem(TERMINAL_RENDERER_KEY) === "dom") return;
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      webgl.dispose();
      surface.dataset.renderer = "dom";
    });
    terminal.loadAddon(webgl);
    surface.dataset.renderer = "webgl";
  } catch (error) {
    console.warn("WebGL terminal renderer unavailable; using DOM", error);
  }
}

/**
 * Render a real interactive Pi TUI connected to a server-owned pseudoterminal.
 * Each change of a nonzero `focusRequest` moves keyboard focus into a connected terminal; a terminal
 * still connecting takes focus once it is ready, since input typed before then cannot reach Pi.
 */
export function PiTerminal({ prKey, headSha, session = "main", context, target, compact = false, focusRequest = 0 }: { prKey: string; headSha: string; session?: string; context?: string; target?: PiTerminalTarget; compact?: boolean; focusRequest?: number }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [error, setError] = useState<string | null>(null);

  // Before `ready`, the ready handler focuses the terminal.
  useEffect(() => { if (focusRequest > 0 && status === "connected") terminalRef.current?.focus(); }, [focusRequest]);
  useEffect(() => {
    if (containerRef.current == null) return;
    const container: HTMLDivElement = containerRef.current;
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    // The space below the last full row is xterm's viewport, not the canvas: paint it the same color.
    function applyTheme() {
      const theme = terminalTheme();
      container.style.setProperty("--terminal-bg", theme?.background ?? "");
      return theme;
    }
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily,
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 10_000,
      theme: applyTheme(),
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    // Inline images (charts, screenshots): the server launches Pi with PI_IMAGE_PROTOCOL=iterm2.
    terminal.loadAddon(new ImageAddon({ sixelSupport: false }));
    terminal.open(container);
    terminalRef.current = terminal;
    useGpuRenderer(terminal, container);
    const socket = new WebSocket(terminalWebSocketUrl(window.location.href, prKey, session, headSha, context, target));
    socketRef.current = socket;
    let ready = false;
    let pendingAckChars = 0;

    function send(message: Record<string, unknown>): void {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    }

    // Flow control: acknowledge output once xterm has actually parsed it, so the
    // server can pause the pty instead of flooding this terminal during bursts.
    function acknowledgeOutput(chars: number): void {
      pendingAckChars += chars;
      if (pendingAckChars < 32_768) return;
      send({ type: "ack", chars: pendingAckChars });
      pendingAckChars = 0;
    }

    function fit(): void {
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      fitAddon.fit();
      if (ready) send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
    }

    // Switch fonts only after loading so xterm invalidates any cached missing glyphs.
    let disposed = false;
    void document.fonts.load('13px "Pi Review Symbols"', "").then(() => {
      if (disposed) return;
      terminal.options.fontFamily = `"Pi Review Symbols", ${fontFamily}`;
      fit();
    }).catch((error) => console.warn("Could not load Pi terminal symbols font", error));

    // Resizing clears xterm's canvas until xterm draws again, in an animation frame of its own: a fit
    // after that frame shows a blank terminal, which flickers while the terminal is dragged to another
    // size. So request the fit's frame first and xterm's second. If xterm had one waiting already, it
    // draws before the fit; then none is waiting, and the next try is in order. Nor does xterm draw while
    // Pi is sending a synchronized update (at most a second).
    let fitFrame = 0;
    let drawn = false;
    const renderDisposable = terminal.onRender(() => { drawn = true; });
    function fitBeforeDraw(): void {
      drawn = false;
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = 0;
        if (drawn || terminal.modes.synchronizedOutputMode) fitBeforeDraw();
        else fit();
      });
      terminal.refresh(0, terminal.rows - 1);
    }
    const resizeObserver = new ResizeObserver(() => { if (fitFrame === 0) fitBeforeDraw(); });
    resizeObserver.observe(container);
    // Output is watched only while the terminal is on screen: not in a hidden side-panel tab, and not
    // an inline terminal scrolled out of the viewport.
    let onScreen = false;
    const visibilityObserver = new IntersectionObserver((entries) => { onScreen = entries.at(-1)?.isIntersecting ?? onScreen; });
    visibilityObserver.observe(container);
    const themeObserver = new MutationObserver(() => {
      terminal.options.theme = applyTheme();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const inputDisposable = terminal.onData((data) => send({ type: "input", data }));
    // Pi's transcript jumps are Ctrl+Home/End, which Mac keyboards lack (Fn+Ctrl+arrows are taken by
    // macOS Spaces). Map the Mac "go to top/end" convention, Cmd+Up/Down, to those sequences.
    terminal.attachCustomKeyEventHandler((event) => {
      const jump = event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey ? TRANSCRIPT_JUMP_KEYS[event.key] : undefined;
      if (jump == null) return true;
      if (event.type === "keydown") {
        event.preventDefault();
        send({ type: "input", data: jump });
      }
      return false;
    });

    let watch = { since: 0, chars: 0 };
    socket.addEventListener("message", (event) => {
      let message: PiTerminalServerMessage;
      try {
        message = JSON.parse(String(event.data)) as PiTerminalServerMessage;
      } catch {
        return;
      }
      if (message.type === "ready") {
        ready = true;
        setStatus("connected");
        window.requestAnimationFrame(() => {
          fit();
          terminal.focus();
        });
      } else if (message.type === "output") {
        const chars = message.data.length;
        // Watching Pi work in a terminal is review time, even without touching the keyboard.
        const now = Date.now();
        if (now - watch.since > WATCH_WINDOW_MS) watch = { since: now, chars: 0 };
        watch.chars += chars;
        if (watch.chars >= WATCHED_OUTPUT_CHARS && onScreen) noteActivity();
        terminal.write(message.data, () => acknowledgeOutput(chars));
      } else if (message.type === "exit") {
        setStatus("closed");
        terminal.write(`\r\n\x1b[2mPi exited (${message.exitCode}). Reopen the terminal to continue this session.\x1b[0m\r\n`);
      } else {
        setStatus("error");
        setError(message.message);
      }
    });
    socket.addEventListener("close", () => setStatus((current) => current === "error" || current === "closed" ? current : "closed"));
    socket.addEventListener("error", () => {
      setStatus("error");
      setError("Could not connect to the Pi terminal.");
    });

    window.requestAnimationFrame(fit);
    return () => {
      disposed = true;
      window.cancelAnimationFrame(fitFrame);
      inputDisposable.dispose();
      renderDisposable.dispose();
      themeObserver.disconnect();
      resizeObserver.disconnect();
      visibilityObserver.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
      if (terminalRef.current === terminal) terminalRef.current = null;
      socket.close();
      terminal.dispose();
    };
  }, [context, headSha, prKey, session, target?.line, target?.path, target?.side, target?.startLine]);

  return <div className={`pi-native-terminal${compact ? " compact" : ""}`}>
    <div ref={containerRef} className="pi-native-terminal-surface" aria-label="Interactive Pi terminal" />
    {status !== "connected" && <div className={`pi-native-terminal-status ${status}`} role="status">
      {status === "connecting" ? "Connecting to Pi…" : status === "closed" ? "Pi terminal closed." : error ?? "Pi terminal unavailable."}
    </div>}
  </div>;
}
