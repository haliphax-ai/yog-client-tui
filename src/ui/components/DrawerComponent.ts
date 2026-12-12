/**
 * Drawer: a generic padded container between the chat log and the text input.
 *
 * The drawer knows nothing about what it contains. Children are whatever has
 * registered via `registerDrawerChild` (in registration order); each child is
 * an ordinary component that renders itself — including rendering nothing
 * (`[]` / `""`) when it has nothing to say. When every registered child
 * renders nothing, the drawer is fully collapsed: zero rows, contributing
 * nothing to the frame.
 *
 * When visible, the drawer is displayed with horizontal and vertical padding
 * of 1 cell on every side (plan of record). Children render into the padded
 * interior (width minus 2 cells); their rows are truncated to that interior
 * so the padding style never word-wraps a child into extra rows.
 *
 * No keys, no focus — children handle themselves; the drawer only frames them.
 */
import { BaseComponent, type RenderContext } from "./Component.ts";
import { registeredDrawerChildren } from "./drawerRegistry.ts";
import { truncateAnsi } from "../../util/index.ts";
import { ST } from "../theme.ts";

/** Normalize a component render result into rows ("" renders nothing). */
function toRows(result: string | string[]): string[] {
  if (Array.isArray(result)) return result;
  return result === "" ? [] : result.split("\n");
}

export class DrawerComponent extends BaseComponent {
  constructor() {
    super(false);
  }

  /**
   * One padded block holding every child's rows. Fully empty — every
   * child renders nothing — collapses to ONE blank row: the log | drawer
   * gap itself (#146 design: the drawer never disappears entirely, so the
   * log needs no dynamic padding; the busy edge honestly grows the drawer
   * by the spinner's row).
   *
   * No blank rows before the first child with content, one blank row
   * between children with content (the spinner and the jobs table
   * must not butt together); never trailing — the block's bottom is
   * the input-side gap. Leading blanks from an idle producer (the
   * spinner's retained row) are suppressed: the jobs header must sit
   * exactly one blank row below the log separator.
   * must not butt together); never leading or trailing — the block's top
   * sits against the log's trailing separator and its bottom is the
   * input-side gap.
   */
  override render(ctx: RenderContext): string[] {
    const cols = Math.max(0, Math.floor(ctx.cols));
    const inner = Math.max(0, cols - 2);
    const rows: string[] = [];
    let hasContent = false;
    let lastHadRows = false;
    for (const child of registeredDrawerChildren()) {
      const childRows = toRows(child.render({ cols: inner }));
      if (childRows.length > 0 && hasContent) rows.push("");
      for (const row of childRows) {
        rows.push(truncateAnsi(row, inner));
      }
    }
    // All-blank content (every producer idle — the spinner's retained
    // row): the retained blank and this gap would stack with the log's
    // separator into a multi-blank seam. Collapse to ONE row: the gap.
    // Row parity across the busy edge is preserved by the viewport
    // budget's +1 seam refund (terminalWiring): drawer.measure is live,
    // so idle (1 row) and busy (2 rows) both compose terminal-exact.
    if (rows.every((row) => row.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim() === "")) {
      return ST.drawer.width(cols).render("").split("\n");
    }
    // The gap on the INPUT side: one blank row after the block. The
    // retained spinner slot + this gap keep the drawer two rows while
    // busy — the spinner occupies the retained slot, the gap stays put,
    // and composeMainPane's separator donation owns the seam in both
    // states.
    rows.push("");
    return ST.drawer.width(cols).render(rows.join("\n")).split("\n");
  }
  /** Row count of the padded block (0 when fully collapsed). */
  override measure(width: number): number {
    const cols = Math.max(0, Math.floor(width));
    return this.render({ cols }).length;
  }
}
