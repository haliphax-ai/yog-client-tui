/**
 * The abort-notice state machine (yog#146): one Esc, ONE `turn aborted`
 * line — even though the wire can carry the terminal twice.
 *
 * The abort terminal arrives in two shapes:
 *  - the engine's own event (no cut-point usage — the totals were still
 *    accumulating when it threw), and
 *  - the adapter's synthesized event (the same terminal with the
 *    cut-point token totals attached — the adapter is the sole writer).
 *
 * A pending (bare) hold renders immediately — a silent Esc reads as a
 * dead one — and the totals-bearing event FILLS that entry in place
 * (entry-object identity: the fill keeps the log slot, only the lines
 * change). Consecutive identical notices still collapse (one Esc
 * aborting a FIFO chain emits one turn.aborted per handle).
 */
import { stripAnsi } from "../util/index.ts";
import type { LogEntry } from "./entries.ts";
import { noticeLine } from "./notices.ts";

/** The per-turn hold + the log mutations it drives. One instance per
 *  turn handler set (created in `createTurnEventHandlers`); NOT module
 *  state — a module-level hold leaked across turns and swallowed the
 *  next turn's totals-bearing notice. */
export class AbortNotice {
  /** The bare terminal's rendered entry (undefined = nothing pending). */
  private pending: LogEntry | undefined;

  constructor(
    private readonly entries: LogEntry[],
    private readonly notify: (kind: LogEntry["kind"], lines: string[]) => void,
  ) {}

  /**
   * Append the abort notice (or fill the pending one). `withTotals`
   * marks the totals-bearing event: it completes a pending bare entry;
   * without a pending entry it renders directly (an old server that
   * frames the terminal once, totals attached).
   */
  append(detail: string, withTotals: boolean): void {
    const held = this.pending;
    if (held !== undefined && withTotals) {
      this.pending = undefined;
      this.fill(held, detail);
      return;
    }
    const fresh = noticeLine("notice", "turn aborted", detail);
    const last = this.entries.at(-1);
    const same =
      last?.kind === "notice" &&
      last.lines.length === fresh.length &&
      last.lines.every((line, i) => stripAnsi(line) === stripAnsi(fresh[i] ?? ""));
    // The host's append owns the store push (pushLines mutates the same
    // array) and the render nudge — the class never touches `entries` on
    // the append path. Direct mutation is for the FILL only (in-place,
    // no push).
    if (!same) this.notify("notice", fresh);
    // A bare terminal holds its entry as the placeholder (usage may still
    // arrive); one with totals is the final shape — nothing held.
    this.pending = withTotals ? undefined : (this.entries.at(-1) as LogEntry | undefined);
  }

  /** Fill the held entry in place: same slot, new lines. */
  private fill(entry: LogEntry, detail: string): void {
    const at = this.entries.indexOf(entry);
    if (at === -1) return;
    const lines = noticeLine("notice", "turn aborted", detail);
    this.entries[at] = { ...entry, lines };
  }
}
