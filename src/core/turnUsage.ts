/**
 * Usage shaping for the turn presenters — the shared token-math the
 * terminal notices and the summary line compose from.
 *
 * `usageTotal` lives in `turnTracker.ts` (the rehydrate walk owns the
 * canonical copy); this module imports it — one definition, two users —
 * instead of the private duplicate `turnEvents.ts` used to carry.
 */
import type { TokenUsage } from "../client/index.ts";
import { formatTokenTotal } from "./toolFormat.ts";
import { usageTotal } from "./turnTracker.ts";

export { usageTotal };

/** Human-readable "N prompt · N completion · N total" segments for a
 *  terminal notice (max_rounds stop / abort). Empty when the turn has no
 *  numeric figures (all-non-numeric fields degrade to nothing). */
export function usageTokenParts(usage: TokenUsage | undefined): string[] {
  const has = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (usage === undefined) return [];
  const parts: string[] = [];
  if (has(usage.prompt_tokens)) parts.push(`${usage.prompt_tokens.toLocaleString("en-US")} prompt`);
  if (has(usage.completion_tokens))
    parts.push(`${usage.completion_tokens.toLocaleString("en-US")} completion`);
  if (has(usage.total_tokens)) parts.push(`${usage.total_tokens.toLocaleString("en-US")} total`);
  return parts;
}

/**
 * A terminal notice's detail with its token breakdown attached:
 * `· tokens: 1,000 prompt · 500 completion · 1,500 total`. The plain
 * detail when the usage has no numeric figures — the separator logic
 * (which suffix carries the breakdown) lived inline in BOTH the abort
 * and the max_rounds handlers; one builder now owns it.
 */
export function withTokenDetail(detail: string, usage: TokenUsage | undefined): string {
  const parts = usageTokenParts(usage);
  return parts.length > 0 ? `${detail} · tokens: ${parts.join(" · ")}` : detail;
}

/** The per-turn summary's token delta (this turn's contribution against
 *  the session total before it ran; 0 when unknown/first). */
export function turnTokenDelta(usage: TokenUsage | undefined, prevTotal: number): number {
  if (usage === undefined) return 0;
  return Math.max(0, usageTotal(usage) - prevTotal);
}
