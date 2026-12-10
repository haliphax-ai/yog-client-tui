/**
 * Terminal wiring for the composition root: the component chain, the
 * draw loop (the staged render pipeline), the scheduler, the copy/output
 * sinks, quit, the global key bindings, and the raw-input decoder.
 *
 * One object assembled once; `main.ts` seeds the store, then turns the
 * key handlers on. Nothing here parses input semantics — that lives in
 * the components (`ui/components`) and the router.
 */
import { getState, setState } from "../core/index.ts";
import { noticeLine } from "../core/index.ts";
import { pushLines } from "./logFeed.ts";
import type { Component } from "../ui/components/index.ts";
import { ChatViewport } from "../ui/components/index.ts";
import { InputComponent } from "../ui/components/index.ts";
import { StatusComponent } from "../ui/components/index.ts";
import { DrawerComponent } from "../ui/components/index.ts";
import { GeneratingComponent, JobsDrawerComponent } from "../ui/components/index.ts";
import { ToastComponent } from "../ui/components/index.ts";
import { dismissDrawerChildren, registerDrawerChild } from "../ui/components/index.ts";
import {
  composeMainPane,
  createScheduler,
  resetFrameCache,
  runPipeline,
  writeFrame,
  type Scheduler,
} from "../ui/pipeline/index.ts";
import { getTopLevel, routeChar, routeKey, type Globals } from "../ui/components/index.ts";
import { createInputDecoder } from "../ui/components/index.ts";
import { emitDebug, isKeyLogEnabled, keyLogPath, setKeyDumpSink } from "../ui/index.ts";
import type { CopyRequest } from "../core/index.ts";
import { wireCopySinks } from "./copySinks.ts";
import { termCols } from "./transcriptRebuild.ts";

/** The submit/abort/output hooks the globals need (wired by main). */
export interface AppHooks {
  submit(): void;
  abortTurn(): void;
  quit(code: number): void;
  /** Persist the last session id (composition root owns state.json). */
  saveState(lastSessionId: string | null): Promise<void>;
  /** The `out/` file sink (the filesystem is composition-root-only). */
  outputToFile(request: CopyRequest): void;
}

/**
 * The key-logger hex-dump sink decision (no fs here — the composition
 * root supplies the writer): undefined when the logger is off or
 * chunk-only; a consuming wrapper when `YOG_DEBUG_KEYS` names a file.
 */
export function keyDumpSink(): ((raw: string) => void) | undefined {
  if (!isKeyLogEnabled()) return undefined;
  const keyEnv = keyLogPath();
  if (keyEnv === undefined || keyEnv === "1") return undefined;
  return (raw: string) => emitKeyDump(keyEnv, raw);
}

/** The hex-dump writer hook (wired by the composition root). */
let dumpWriter: ((path: string, raw: string) => void) | undefined;

/** Wire the hex-dump writer (composition root; owns node:fs). */
export function setKeyDumpWriter(writer: (path: string, raw: string) => void): void {
  dumpWriter = writer;
}

function emitKeyDump(path: string, raw: string): void {
  dumpWriter?.(path, raw);
}

/** The assembled terminal: components, scheduler, globals, key decoder. */
export interface Terminal {
  viewport: ChatViewport;
  input: InputComponent;
  /** The background-jobs drawer view (the composition root wires its gate + fetch). */
  jobsDrawer: JobsDrawerComponent;
  chain: readonly Component[];
  scheduler: Scheduler;
  globals: Globals;
  /** The raw-input handler for `stdin.on("data")`. */
  handleData(chunk: string): void;
  /** Draw one frame now (also the resize hook). */
  draw(): void;
  /** Forget the diff baseline (a resize made the old frame meaningless). */
  resetFrame(): void;
  stopSpinner(): void;
}

/** Assemble the component chain, the draw loop, and the key surface. */
export function wireTerminal(
  client: {
    sessionId: string | undefined;
    /** The idle-abort message (the Esc cascade's background-jobs arm).
     *  The reply decodes to `AbortTurnResult`: `requested` names the live
     *  turn that was unwound, the count of killed jobs rides the reply. */
    abortTurn(): Promise<{ requested?: boolean; backgroundJobs?: number }>;
  },
  hooks: AppHooks,
): Terminal {
  const viewport = new ChatViewport();
  const input = new InputComponent();
  const status = new StatusComponent();
  const drawer = new DrawerComponent();
  const generating = new GeneratingComponent();
  const jobsDrawer = new JobsDrawerComponent();
  const toast = new ToastComponent();
  registerDrawerChild(generating);
  registerDrawerChild(jobsDrawer);
  registerDrawerChild(toast);
  const spinner = spinnerHooks();
  // Top-level focus ring: the log and the input are the two ring targets.
  viewport.ring = "log";
  input.ring = "input";
  const chain: readonly Component[] = [viewport, input, drawer, status];

  /** Rows the composition consumes from the viewport for the log gap: the
   *  drawer's top padding is that gap when the drawer is visible (one row),
   *  and the composition's own blank row is the gap when it is collapsed
   *  (zero — the blank reuses or replaces a viewport row in place). */
  /**
   * The seam donation is per-frame: when the drawer's first row is BLANK
   * (idle — the gap row), the log's trailing separator would stack with
   * it, so the separator is donated (consumed) and the viewport budget
   * gains a refund row. When the drawer's first row is CONTENT (busy —
   * the spinner), the separator itself is the seam blank above the
   * spinner and no donation happens. Both branches compose
   * terminal-exact: 24 rows idle and busy, no status-bar bounce.
   */
  const drawerSeamDonated = (drawerRows: readonly string[]): boolean =>
    drawerRows.length > 0 &&
    (drawerRows[0] as string).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim() === "";

  /** Rows available to the log viewport in the current terminal layout. */
  const viewportRows = (donated: boolean): number =>
    Math.max(
      1,
      (process.stdout.rows ?? 24) -
        input.measure(termCols()) -
        drawer.measure(termCols()) -
        status.measure(termCols()) +
        (donated ? 1 : 0),
    );

  let drawerRowsCache: string[] | undefined;
  let seamDonated = false;

  /** Run one frame through the staged render pipeline. */
  const draw = (): void => {
    const cols = termCols();
    runPipeline({
      width: cols,
      setMetrics: () => {
        // Drawer rows decide the seam BEFORE the viewport renders: the
        // donation (and its budget refund) is a per-frame fact.
        const drawerRows = drawer.render({ cols });
        drawerRowsCache = drawerRows;
        seamDonated = drawerSeamDonated(drawerRows);
        viewport.setViewportRows(viewportRows(seamDonated));
      },
      paint: () => {
        const drawerRows = drawerRowsCache ?? drawer.render({ cols });
        const vpRows = viewport.render({ cols });
        const body = drawerSeamDonated(drawerRows) ? vpRows.slice(0, -1) : vpRows;
        return composeMainPane(body, drawerRows, input.render({ cols }), status.render({ cols }));
      },
      emit: writeFrame,
    });
  };

  // Single wiring point: every setState notifies this store subscriber,
  // which coalesces redraws with the FRAME_MS timer and runs the pipeline
  // on flush.
  const scheduler = createScheduler(draw);

  viewport.copyActions = wireCopySinks(toast, () => client.sessionId, hooks.outputToFile);

  const globals: Globals = {
    quit: () => hooks.quit(0),
    focusNext: () => viewport.cycleFocus(1),
    focusPrev: () => viewport.cycleFocus(-1),
    scrollBy: (delta) => viewport.scrollBy(delta, viewportRows(seamDonated)),
    jump: (top) => viewport.jump(top, viewportRows(seamDonated)),
    submit: hooks.submit,
    shiftEnter: () => input.shiftEnter(),
    abortTurn: hooks.abortTurn,
    // The Esc cascade's drawer arm: the drawer registry walks its
    // children newest-first; the first child that closes something (the
    // jobs view, when open) claims the key. ANY future drawer feature
    // that implements `dismiss()` joins the cascade for free.
    dismissEsc: () => dismissDrawerChildren(),
    // The cascade's idle arm: the same `turn.abort` message the parent
    // arm sends — idle, the server kills the session's background jobs
    // (the reply carries the count) and queues the prelude notice for the
    // next turn. The count echoes HERE, immediately — the prelude only
    // renders in the log after the next submit rebuilds the transcript,
    // and a silent keypress reads as a dead one. A transport failure is
    // logged; nothing else is affected.
    abortBackgroundJobs: () => {
      void client
        .abortTurn()
        .then((result) => {
          // The cascade kills the wake turn AND its jobs (server-side).
          // The turn.aborted frame lands on the WATCH stream and renders
          // the one abort notice there — the reply renders only the
          // background-jobs count (the jobs part has no other log
          // footprint until the next submit; the turn notice does).
          const abortedJobs = result.backgroundJobs;
          if (abortedJobs !== undefined) {
            pushLines("notice", noticeLine("notice", "background jobs", `aborted ${abortedJobs}`));
            // Surface the state flip without waiting for the next poll tick.
            void jobsDrawer.poll();
          }
          setState({ busyForeign: false });
        })
        .catch((err: unknown) => {
          pushLines(
            "error",
            noticeLine("error", "abort failed", err instanceof Error ? err.message : String(err)),
          );
        });
    },
    // Ctrl+J: the drawer toggle (the /jobs command is the always-works
    // path; this is the keyboard arm of the same drawer hook).
    toggleJobs: () => jobsDrawer.toggle(),
    pageRows: () => process.stdout.rows ?? 24,
  };

  return {
    viewport,
    input,
    jobsDrawer,
    chain,
    scheduler,
    globals,
    handleData: keyHandler(chain, globals, keyDumpSink()),
    draw,
    resetFrame: resetFrameCache,
    stopSpinner: spinner.stop,
  };
}

/** The busy-spinner pair: the composition root flips the store's `busy`
 *  flag through these hooks, and the generating component feeds off the
 *  flag itself: while `busy`, its render runs and it owns a tick timer
 *  (armed/disarmed on the flag edge); while idle, it stops ticking and
 *  renders nothing. The component no longer depends on a paired stop call
 *  — the flag alone drives it, so a dropped `stop` cannot leave the
 *  spinner frozen on its last frame.
 */
function spinnerHooks(): { start(): void; stop(): void } {
  return {
    start: (): void => setState({ busy: true }),
    stop: (): void => setState({ busy: false }),
  };
}

/**
 * Key logger: `YOG_DEBUG_KEYS=1` adds the key/char/paste diagnostics to the
 * debug chunk stream; a path (`YOG_DEBUG_KEYS=/some/file`) does that AND
 * appends a hex dump of every raw input chunk to the file. Both are gated
 * on `YOG_DEBUG=1` (debug chunks) — `YOG_DEBUG_KEYS` alone stays inert.
 */
function keyHandler(
  chain: readonly Component[],
  globals: Globals,
  keyDump: ((raw: string) => void) | undefined,
): (chunk: string) => void {
  const keyLoggerOn = isKeyLogEnabled();
  setKeyDumpSink(keyDump);
  /** Raw-input decoder (sequences, chars, bracketed paste framing). */
  const decodeInput = createInputDecoder({
    onSequence: (seq) => {
      const code = Buffer.from(seq, "utf8").toString("hex");
      if (keyLoggerOn) emitDebug([`key ${code}`], seq);
      const routed = routeKey(chain, seq, globals);
      if (keyLoggerOn)
        emitDebug([`key ${code} ${routed ? "handled" : "unhandled"} ring=${getTopLevel()}`]);
    },
    onChar: (ch) => {
      const code = Buffer.from(ch, "utf8").toString("hex");
      if (keyLoggerOn) emitDebug([`char ${code}`], ch);
      const routed = routeChar(chain, ch, globals);
      if (keyLoggerOn)
        emitDebug([`char ${code} ${routed ? "handled" : "unhandled"} ring=${getTopLevel()}`]);
    },
    onPasteEnd: (content) => {
      if (keyLoggerOn) emitDebug([`paste ${Buffer.byteLength(content, "utf8")} bytes`], content);
      // The paste content is inserted verbatim by the input component.
      inputPaste(chain, content);
    },
  });
  return (chunk: string): void => {
    decodeInput(chunk);
  };
}

/** Deliver pasted text to the input component (the chain's ring side). */
function inputPaste(chain: readonly Component[], content: string): void {
  for (const component of chain) {
    if (component instanceof InputComponent) {
      component.paste(content);
      return;
    }
  }
}
