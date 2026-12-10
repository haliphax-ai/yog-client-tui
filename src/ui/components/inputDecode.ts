/**
 * Raw stdin decoding for the TUI: escape sequences, single characters, and
 * bracketed-paste framing. The composition root feeds each `data` chunk
 * through a decoder created by {@link createInputDecoder}; the decoder turns
 * the byte stream into high-level events (sequences, chars, paste end).
 *
 * Bracketed paste (`ESC[?2004h`) wraps pasted text in `ESC[200~` ... `ESC[201~`
 * markers. Everything between the markers is buffered as a single paste and
 * delivered as one `onPasteEnd(content)` event — pasted newlines therefore
 * never travel through the char/key path (they can't trigger a submit).
 */

/** Decoder callbacks (wired by the composition root). */
export interface InputHandlers {
  /** A well-formed escape sequence (arrows, Shift+Tab, Shift+Enter, …). */
  onSequence(seq: string): void;
  /** One decoded character (printable or control such as `\r`, `\t`). */
  onChar(ch: string): void;
  /** A bracketed paste finished; `content` is the literal pasted text. */
  onPasteEnd(content: string): void;
}

/** Bracketed-paste start marker. */
export const PASTE_START = "\x1b[200~";

/** Bracketed-paste end marker. */
export const PASTE_END = "\x1b[201~";

/**
 * Longest well-formed escape sequence at the start of `rest` (CSI `ESC [`
 * or SS3 `ESC O`, parameter bytes up to a final byte); null when the rest
 * starts with plain input or a lone/incomplete escape.
 */
export function matchSequence(rest: string): string | null {
  if (!rest.startsWith("\x1b") || rest.length < 2) return null;
  const kind = rest[1];
  if (kind !== "[" && kind !== "O") return null;
  for (let j = 2; j < rest.length; j += 1) {
    const c = rest.charCodeAt(j);
    if (c >= 0x30 && c <= 0x3f) continue; // parameter bytes
    if (c >= 0x40 && c <= 0x7e) return rest.slice(0, j + 1); // final byte
    return null;
  }
  return null; // incomplete at the end of this chunk
}

/** The paste framing state that persists across chunks: inside a paste,
 *  everything (sequences included) buffers verbatim until the end marker. */
interface PasteBuffer {
  pasting: boolean;
  content: string;
  /**
   * The terminal answered the kitty keyboard-protocol query (`CSI ? u`).
   * Under the protocol the Esc KEY arrives as `CSI 27u`, never the bare
   * ESC byte — so once this flips, a bare ESC can only be a split-frame
   * prefix and holding it is unambiguous (see `pending`).
   */
  kitty: boolean;
  /**
   * A partial escape prefix waiting for its continuation bytes. stdin
   * chunks are timing slices, not message boundaries — a terminal writes
   * one escape sequence (often a whole key chord like Shift+Space's
   * ESC[32;2u) in a single write(2), and the kernel can split it across
   * "data" events. Without the carry, the ESC byte alone flushes as a
   * char (aborting the turn / firing the Esc cascade) and the remaining
   * "[32;2u" types literally into the input. Held and joined with the
   * next chunk; `pending` cannot end mid-code-point (an escape
   * introduces ASCII only).
   */
  pending: string;
}

/** A sequence seen while pasting: the end marker flushes the buffer (one
 *  `onPasteEnd`), everything else accumulates literally. */
function consumePastedSequence(pb: PasteBuffer, handlers: InputHandlers, seq: string): void {
  if (seq !== PASTE_END) {
    pb.content += seq;
    return;
  }
  pb.pasting = false;
  const content = pb.content;
  pb.content = "";
  handlers.onPasteEnd(content);
}

/** One well-formed escape sequence at the head of the unconsumed input. */
function consumeSequence(pb: PasteBuffer, handlers: InputHandlers, seq: string): void {
  if (pb.pasting) {
    consumePastedSequence(pb, handlers, seq);
    return;
  }
  if (seq === PASTE_START) {
    pb.pasting = true;
    pb.content = "";
    return;
  }
  // The kitty keyboard-protocol query response (`CSI ? <flags> u`, sent by
  // main at startup): arms bare-ESC prefix holding and is never a key.
  if (/^\x1b\[\?[\d;]*u$/.test(seq)) {
    pb.kitty = true;
    return;
  }
  handlers.onSequence(seq);
}

/** One decoded character at the head of the unconsumed input: buffered
 *  verbatim inside a paste, dispatched to `onChar` otherwise. Never clears
 *  the pending carry: the char path runs after the hold check (which
 *  either held the tail and returned, or was gated off in the legacy
 *  regime), so the only way a character is flushed while `pending` is set
 *  is the orphan-ESC drop at chunk entry — and that consumed the prefix
 *  deliberately. */
function consumeChar(pb: PasteBuffer, handlers: InputHandlers, ch: string): void {
  if (pb.pasting) {
    pb.content += ch;
    return;
  }
  handlers.onChar(ch);
}

/**
 * A streaming decoder for stdin chunks. Paste framing state (in-paste flag,
 * buffer) persists across chunks so a paste split over several `data` events
 * is still reassembled correctly.
 */
export function createInputDecoder(handlers: InputHandlers): (chunk: string) => void {
  const pb: PasteBuffer = { pasting: false, content: "", kitty: false, pending: "" };
  return (chunk: string): void => {
    let data = chunk;
    if (pb.pending !== "") {
      // A held bare ESC joins only a frame continuation ([ / O); anything
      // else is an orphan (under the protocol the Esc key is CSI 27u, so
      // a bare byte followed by a non-frame head is a broken write — the
      // byte is DROPPED, never flushed as a char: emitting it would fire
      // the Esc cascade on a split alt-chord). Longer prefixes always
      // join: CSI/SS3 continuation bytes only ever extend the frame.
      const joins = pb.pending !== "\x1b" || chunk.startsWith("[") || chunk.startsWith("O");
      data = joins ? pb.pending + chunk : chunk;
      pb.pending = "";
    }
    let i = 0;
    while (i < data.length) {
      const rest = data.slice(i);
      const seq = matchSequence(rest);
      if (seq !== null) {
        consumeSequence(pb, handlers, seq);
        i += seq.length;
        continue;
      }
      // Hold a partial escape frame for the next chunk. Only under the
      // kitty protocol is this unambiguous: the Esc key arrives as CSI
      // 27u there, so a bare (or otherwise incomplete) ESC prefix can
      // never be a keypress of its own. Without the protocol answer the
      // byte stream is legacy — the bare ESC byte IS the Esc key (the
      // cascade depends on it) and flushing stays immediate, exactly as
      // before this carry existed.
      // An incomplete paste-end marker inside a paste holds regardless of
      // the kitty gate: the framing bytes cannot be keypresses, so holding
      // is unambiguous even in the legacy regime — and a stranded paste
      // swallows EVERY subsequent key (Esc included) into paste content
      // until the next complete end marker, which reads as "the whole UI
      // is dead" (the Esc-did-nothing report).
      if (
        (pb.pasting || pb.kitty) &&
        rest.startsWith("\x1b") &&
        rest.length < 32 &&
        (rest.length === 1 ||
          (matchSequence(rest) === null && matchSequence("\x1b" + rest[1]) === null))
      ) {
        pb.pending = rest;
        return;
      }
      const cp = rest.codePointAt(0);
      if (cp === undefined) break;
      const ch = String.fromCodePoint(cp);
      consumeChar(pb, handlers, ch);
      i += ch.length;
    }
  };
}
