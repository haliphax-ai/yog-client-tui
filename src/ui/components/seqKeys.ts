/**
 * Terminal escape-sequence → textarea key-event translation for the input
 * bar.
 *
 * The two app-level carve-outs (Shift+Enter newline, Shift+Up ring handoff)
 * are matched in `InputComponent` as sequence sets; everything else decodes
 * to a `SeqKey` the textarea model already binds: CSI letter/`~`/`u` finals
 * with the xterm modifier byte, and the legacy (non-CSI) SS3 / Alt+letter
 * escapes some terminals still send.
 */
import { KeyCode, KeyMod } from "@oakoliver/bubbletea";

/** A key event fed to the textarea model (shape of bubbletea's `Key`). */
interface SeqKey {
  readonly text?: string;
  readonly mod?: number;
  readonly code: number;
}

/**
 * Legacy (non-CSI) sequences the input claims: SS3 application-mode arrows
 * (ESC O x) and the Alt+letter escapes some terminals still send for word
 * navigation / case transforms.
 */
const LEGACY_SEQ_KEYS: Readonly<Record<string, SeqKey>> = {
  "\x1bOA": { code: KeyCode.Up },
  "\x1bOB": { code: KeyCode.Down },
  "\x1bOC": { code: KeyCode.Right },
  "\x1bOD": { code: KeyCode.Left },
  "\x1bOH": { code: KeyCode.Home },
  "\x1bOF": { code: KeyCode.End },
  "\x1b[1~": { code: KeyCode.Home }, // rxvt
  "\x1b[4~": { code: KeyCode.End }, // rxvt
  "\x1b[3~": { code: KeyCode.Delete },
  "\x1bb": { code: KeyCode.Left, mod: KeyMod.Alt }, // alt+left
  "\x1bf": { code: KeyCode.Right, mod: KeyMod.Alt }, // alt+right
  "\x1bc": { code: 99, mod: KeyMod.Alt }, // alt+c
  "\x1bl": { code: 108, mod: KeyMod.Alt }, // alt+l
  "\x1bu": { code: 117, mod: KeyMod.Alt }, // alt+u
  "\x1bd": { code: 100, mod: KeyMod.Alt }, // alt+d
  "\x1b<": { code: 60, mod: KeyMod.Alt }, // alt+<
  "\x1b>": { code: 62, mod: KeyMod.Alt }, // alt+>
  "\x1bF": { code: 70, mod: KeyMod.Alt | KeyMod.Shift }, // alt+shift+f
  "\x1bB": { code: 66, mod: KeyMod.Alt | KeyMod.Shift }, // alt+shift+b
};

/**
 * Modifier bits for a CSI parameter byte. The wire value is 1 + a bitmask;
 * kitty's full alphabet extends past xterm's shift+alt+ctrl with
 * super/hyper/meta and — critically — the LOCK states (caps 64, num 128),
 * which report keyboard STATE, not key semantics. A terminal with NumLock
 * latched sends Shift+Up as `ESC[1;130A` (1 + 128 + 1) and plain Esc as
 * `ESC[27;129u` (1 + 128): byte-identical keys with a dead modifier byte.
 * The lock bits are stripped BEFORE matching, everywhere.
 */
const LOCK_BITS = 0b1100_0000; // caps_lock | num_lock
function modFor(param: number): number {
  const bits = (param - 1) & ~LOCK_BITS;
  if (bits < 0 || bits > 7) return KeyMod.None;
  return (
    ((bits & 1) !== 0 ? KeyMod.Shift : KeyMod.None) |
    ((bits & 2) !== 0 ? KeyMod.Alt : KeyMod.None) |
    ((bits & 4) !== 0 ? KeyMod.Ctrl : KeyMod.None)
  );
}

/** Key code for a CSI-u (Kitty) code point: control chars, space, arrows,
 *  Home/End. Other code points are printable — the textarea types them. */
const CSI_U_CODES: ReadonlyMap<number, number> = new Map([
  [13, KeyCode.Enter],
  [8, KeyCode.Backspace],
  [127, KeyCode.Backspace],
  [9, KeyCode.Tab],
  [27, KeyCode.Escape],
  [32, KeyCode.Space],
  [65, KeyCode.Up],
  [66, KeyCode.Down],
  [67, KeyCode.Right],
  [68, KeyCode.Left],
  [70, KeyCode.End],
  [72, KeyCode.Home],
]);

/** The final byte's key code for the letter forms (arrows, Home/End). */
const FINAL_LETTER_CODES: ReadonlyMap<string, number> = new Map([
  ["A", KeyCode.Up],
  ["B", KeyCode.Down],
  ["C", KeyCode.Right],
  ["D", KeyCode.Left],
  ["H", KeyCode.Home],
  ["F", KeyCode.End],
]);

/** The key code for a `~`-final sequence's kind (Home/End/Delete/PgUp/PgDn). */
const TILDE_KIND_CODES: ReadonlyMap<number, number> = new Map([
  [1, KeyCode.Home],
  [3, KeyCode.Delete],
  [4, KeyCode.End],
  [5, KeyCode.PgUp],
  [6, KeyCode.PgDown],
]);

/** The keyed table for a parameterized final byte (`~` kinds, `u` code
 *  points); undefined for finals that take no parameter. */
function paramTableFor(final: string): ReadonlyMap<number, number> | undefined {
  if (final === "~") return TILDE_KIND_CODES;
  return final === "u" ? CSI_U_CODES : undefined;
}

/** The key code a parsed CSI final byte resolves to; undefined for finals
 *  the textarea does not bind. */
function codeForFinal(final: string, params: number[]): number | undefined {
  const letter = FINAL_LETTER_CODES.get(final);
  if (letter !== undefined) return letter;
  const kind = params[0];
  return kind === undefined ? undefined : paramTableFor(final)?.get(kind);
}

/**
 * Parse a CSI sequence (ESC [ params final) into a key event: arrows, Home/
 * End (C and `~` forms), PgUp/PgDn, Delete, Backspace, Enter, Tab, Esc —
 * each with its modifier bits. Returns undefined for sequences the textarea
 * does not bind (unknown finals, printable/other CSI-u code points).
 */
function parseSeqKey(seq: string): SeqKey | undefined {
  if (!seq.startsWith("\x1b[")) return undefined;
  const match = /^([\d;]*)([A-Za-z~])$/.exec(seq.slice(2));
  if (match === null) return undefined;
  const params = (match[1] as string) === "" ? [] : (match[1] as string).split(";").map(Number);
  const bridge = csiULetter(params);
  if (bridge !== undefined) return bridge; // ctrl+letter under kitty encoding
  const code =
    codeForFinal(match[2] as string, params) ?? printableCodePoint(params, match[2] as string);
  if (code === undefined) return undefined;
  return { code, mod: modOf(params) };
}

/** The modifier bits from a CSI-u parameter list (None when absent). */
function modOf(params: readonly number[]): KeyMod {
  return params.length >= 2 ? modFor(params[1] ?? 0) : KeyMod.None;
}

/**
 * Printable CSI-u code points (letters, space, punctuation): unbound on
 * the textarea's key table, but the input layer's shift-demotion types
 * them — surface the raw codepoint instead of dropping the key.
 *
 * Shifted NAVIGATION keys (arrows, Home/End) surface too — the literal
 * sequence sets match the kitty form before this runs, and some senders
 * emit the UPPERASCII codepoint for a shifted key (Shift+Down as
 * `ESC[67;2u`, the same variance the Shift+C copy binding already
 * carries two forms for). Without the arrow finals here a sender that
 * uppercases its codepoints drops Shift+Up/Down entirely: the decode
 * yields undefined (not printable), so neither the sequence set nor the
 * demotion can claim it — the ring handoff dies.
 */
function printableCodePoint(params: readonly number[], final: string): number | undefined {
  if (final !== "u") return undefined;
  const [cp, modByte] = params;
  if (cp === undefined || !isShiftOnlyByte(modByte)) return undefined;
  // Arrow/Home/End finals in their UPPERASCII kitty form (A=65..H=72).
  if (cp >= 65 && cp <= 72) return cp + 128;
  if (cp < 32 || cp > 126 || cp === 127) return undefined;
  return cp;
}

/** True when the CSI-u modifier byte carries shift and nothing else —
 *  lock bits (caps/num) are keyboard STATE, not key semantics, and are
 *  masked first (a NumLock-latched terminal sends shift keys with
 *  modByte 130, not 2). */
function isShiftOnlyByte(modByte: number | undefined): boolean {
  return modByte !== undefined && (modByte - 1) & ~LOCK_BITS
    ? ((modByte - 1) & ~LOCK_BITS) === 1
    : false;
}

/**
 * The kitty CSI-u ctrl+letter form (ESC[<cp>;5u) bridges to the C0 control
 * code the textarea layer binds ({Ctrl, 1..26}). Only plain ctrl+letter
 * bridges — ctrl+j stays unclaimed (the key router owns it as the jobs-
 * drawer toggle) and shifted/alt/ctrl+shift combos fall through. The
 * legacy C0 path (the input char loop) covers terminals without the
 * protocol, so this only fires when a terminal reports modified keys.
 */
function csiULetter(params: readonly number[]): SeqKey | undefined {
  const [cp, modByte] = params;
  // ctrl alone (lock-state masked — a num_lock-latched terminal sends
  // ctrl as modByte 133, not 5).
  if (modByte === undefined || ((modByte - 1) & ~LOCK_BITS) !== 4) return undefined;
  if (cp === undefined || cp < 97 || cp > 122 || cp === 106) return undefined;
  return { code: cp - 96, mod: KeyMod.Ctrl };
}
/**
 * The canonical form of an escape sequence: the modifier parameter byte
 * with the kitty lock-state bits (caps 64, num 128) stripped. All literal
 * sequence sets match against the CANONICAL form — a NumLock-latched
 * terminal sends Shift+Up as `ESC[1;130A` and Esc as `ESC[27;129u`, which
 * are byte-identical keys to `ESC[1;2A` / `ESC[27u` once the lock state is
 * masked. Sequences without a modifier parameter pass through untouched;
 * non-CSI input is returned as-is.
 */
export function canonicalSeq(seq: string): string {
  const parsed = parseCanonicalParts(seq);
  if (parsed === undefined) return seq;
  return rebuildCanonical(parsed, seq);
}

/** The canonical-decode inputs: params + final byte, or undefined when
 *  `seq` is not a modifier-parameterized CSI sequence. */
function parseCanonicalParts(seq: string): { params: string[]; final: string } | undefined {
  if (!seq.startsWith("\x1b[")) return undefined;
  const match = /^([\d;]*)([A-Za-z~])$/.exec(seq.slice(2));
  if (match === null) return undefined;
  const params = (match[1] as string) === "" ? [] : (match[1] as string).split(";");
  if (params.length < 2) return undefined;
  return { params, final: match[2] as string };
}

/** The masked modifier value with lock bits stripped (1 = none). */
function maskedMod(wire: number): number {
  return ((wire - 1) & ~LOCK_BITS) + 1;
}

/** Rebuild the canonical sequence from parsed parts + the original. */
function rebuildCanonical(parts: { params: string[]; final: string }, original: string): string {
  const mod = Number(parts.params[1]);
  if (!Number.isFinite(mod) || mod < 65) return original; // no lock bits set
  const masked = maskedMod(mod);
  // A trailing `;13~` tail is xterm modifyOtherKeys' CODEPOINT parameter
  // (`27;<mod>;<cp>~`) — only the modifier is masked; dropping parameters
  // there would corrupt the codepoint. The drop-to-parameterless rewrite
  // is only valid for the two-parameter kitty form.
  const modifyOtherKeys = parts.params.length >= 3 && parts.final === "~";
  if (masked === 1 && !modifyOtherKeys) {
    // Fully masked to "no modifiers": drop the parameter entirely so the
    // canonical form matches the modifier-less literal (Esc: `27;129u` →
    // `27u`, the exact string the router binds).
    return `\x1b[${parts.params[0] as string}${parts.final}`;
  }
  parts.params[1] = String(masked);
  return `\x1b[${parts.params.join(";")}${parts.final}`;
}

export { type SeqKey, parseSeqKey, LEGACY_SEQ_KEYS };
