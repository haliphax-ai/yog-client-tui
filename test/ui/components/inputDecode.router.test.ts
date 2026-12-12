import { beforeEach, describe, expect, it } from "vitest";

import { getState, resetForTests } from "../../../src/core/index.ts";
import { ChatViewport } from "../../../src/ui/components/index.ts";
import { InputComponent } from "../../../src/ui/components/index.ts";
import { createInputDecoder } from "../../../src/ui/components/index.ts";
import {
  getTopLevel,
  routeChar,
  routeKey,
  setTopLevel,
  type Globals,
} from "../../../src/ui/components/index.ts";

/**
 * End-to-end input path test: raw bytes as a terminal would send them →
 * decoder → key router → InputComponent → store. This pins the behavior the
 * live client depends on (Shift+Enter encodings, paste framing, Enter submit).
 */
function wire() {
  resetForTests();
  const viewport = new ChatViewport();
  const input = new InputComponent();
  viewport.ring = "log";
  input.ring = "input";
  const chain = [viewport, input];
  setTopLevel("input");
  const calls: string[] = [];
  const globals: Globals = {
    quit: () => calls.push("quit"),
    focusNext: () => calls.push("focusNext"),
    focusPrev: () => calls.push("focusPrev"),
    scrollBy: (delta) => calls.push(`scrollBy:${delta}`),
    jump: (top) => calls.push(`jump:${top}`),
    shiftEnter: () => calls.push("shiftEnter"),
    submit: () => calls.push("submit"),
    abortTurn: () => calls.push("abortTurn"),
    dismissEsc: () => false,
    abortBackgroundJobs: () => undefined,
    toggleJobs: () => calls.push("toggleJobs"),
    pageRows: () => 24,
  };
  const decode = createInputDecoder({
    onSequence: (seq) => routeKey(chain, seq, globals),
    onChar: (ch) => routeChar(chain, ch, globals),
    onPasteEnd: (content) => input.paste(content),
  });
  return { input, calls, decode };
}

describe("live input byte path", () => {
  beforeEach(() => resetForTests());

  it("typed characters land in the store", () => {
    const { decode, input } = wire();
    decode("hi");
    expect(input.handleChar("!")).toBe("handled");
    expect(getState().input).toBe("hi!");
  });

  it("Shift+Enter (CSI-u / Kitty) inserts a newline without submitting", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\x1b[13;2u");
    expect(getState().input).toBe("hi\n");
    expect(calls).toEqual([]);
  });

  it("Shift+Enter (xterm modifyOtherKeys) inserts a newline without submitting", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\x1b[27;2;13~");
    expect(getState().input).toBe("hi\n");
    expect(calls).toEqual([]);
  });

  it("ctrl+j still toggles the jobs drawer (the printable surface must not claim ctrl)", async () => {
    const { decode, calls } = wire();
    decode("\x1b[106;5u");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["toggleJobs"]);
  });

  it("Shift+Space types a space (kitty CSI 32;2u, text-less)", () => {
    const { decode } = wire();
    decode("hi");
    decode("\x1b[32;2u");
    expect(getState().input).toBe("hi ");
  });

  it("Shift+letter types the uppercase (kitty CSI 117;2u → U)", () => {
    const { decode } = wire();
    decode("hi");
    decode("\x1b[117;2u");
    expect(getState().input).toBe("hiU");
  });

  it("Shift+punctuation types the shifted symbol (kitty CSI 45;2u → _)", () => {
    const { decode } = wire();
    decode("hi");
    decode("\x1b[45;2u");
    expect(getState().input).toBe("hi_");
  });

  it("Shift+Backspace deletes (kitty CSI 127;2u, demoted to the plain key)", () => {
    const { decode } = wire();
    decode("hi");
    decode("\x1b[127;2u");
    expect(getState().input).toBe("h");
  });

  it("plain Enter submits", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\r");
    expect(calls).toEqual(["submit"]);
  });

  it("bracketed paste inserts multi-line text without submitting", () => {
    const { decode, calls } = wire();
    decode("\x1b[200~line1\nline2\x1b[201~");
    expect(getState().input).toBe("line1\nline2");
    expect(calls).toEqual([]);
  });

  it("a paste split across chunks is delivered intact", () => {
    const { decode, calls } = wire();
    decode("\x1b[200~hel");
    decode("lo\nwor");
    decode("ld\x1b[201~");
    expect(getState().input).toBe("hello\nworld");
    expect(calls).toEqual([]);
  });

  it("lock-latched Home/End jump the log (letter-final and codepoint forms)", () => {
    const { decode, calls } = wire();
    setTopLevel("log");
    decode("\x1b[1;129H"); // Home, letter final + lock
    expect(calls).toContain("jump:true");
    decode("\x1b[4;129F"); // End, letter final + lock
    expect(calls).toContain("jump:false");
    decode("\x1b[72;129u"); // Home, kitty codepoint + lock
    expect(calls).toContain("jump:true");
    decode("\x1b[70;129u"); // End, kitty codepoint + lock
    expect(calls).toContain("jump:false");
  });

  it("End as the CSI-1 letter-final form with lock bits jumps (live wire)", () => {
    const { decode, calls } = wire();
    setTopLevel("log");
    // The operator's captured wire for End: ESC[1;129F (numlock + kitty
    // letter-final) — canonicalizes to ESC[1F, which must be bound.
    decode("\x1b[1;129F");
    expect(calls).toContain("jump:false");
    // its Home twin
    decode("\x1b[1;129H");
    expect(calls).toContain("jump:true");
  });

  it("shift+enter modifyOtherKeys with lock bits newlines (27;129;13~)", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\x1b[27;129;13~");
    expect(getState().input).toBe("hi\n");
    expect(calls).not.toContain("submit");
  });

  it("lock-latched arrows scroll the log; lock-latched Shift+Enter newlines", () => {
    const { decode, calls } = wire();
    // Log ring: the numlocked arrow forms canonicalize to the bound forms.
    decode("\x1b[1;129A");
    expect(calls).toContain("scrollBy:-1");
    decode("\x1b[65;129u");
    expect(calls.filter((c) => c === "scrollBy:-1").length).toBe(2);
    decode("\x1b[1;129B");
    expect(calls).toContain("scrollBy:1");
    // Input ring: numlocked Shift+Enter inserts a newline (never submits).
    setTopLevel("input");
    decode("hi");
    decode("\x1b[13;130u");
    expect(getState().input).toBe("hi\n");
    expect(calls).not.toContain("submit");
    // The xterm modifyOtherKeys form with the same lock state.
    decode("\x1b[27;130;13~");
    expect(getState().input).toBe("hi\n\n");
    expect(calls).not.toContain("submit");
  });

  it("NumLock-latched kitty encodings route (lock bits are state, not semantics)", () => {
    const { decode, calls } = wire();
    // The exact bytes from the live debug log: a terminal with the lock
    // latched sends Shift+Up as `1;130A` (1+128+1) and Esc as `27;129u`
    // (1+128) — byte-identical keys to the lock-free forms once masked.
    decode("\x1b[1;130A");
    expect(getTopLevel()).toBe("log");
    setTopLevel("input");
    decode("\x1b[27;129u");
    expect(getState().input).toBe(""); // consumed, not typed
    // Shift+Space with the same lock state types the space.
    decode("hi");
    decode("\x1b[32;130u");
    expect(getState().input).toBe("hi "); // shift+space types through the lock bits
  });

  it("a split paste-end marker never strands Esc (the dead-UI bug)", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\x1b[200~pasted text");
    decode("\x1b[201");
    decode("~");
    decode("\x1b[27u");
    expect(getState().input).toBe("hipasted text"); // paste content is verbatim (no added separator)
    expect(calls).toEqual([]); // the paste ended; no stray keys swallowed
  });

  it("Shift+Space split across chunks types a space (no ghost abort)", () => {
    const { decode, calls } = wire();
    decode("hi");
    // Arming: the app queries the kitty protocol at startup; the response
    // arrives on stdin like any other sequence.
    decode("\x1b[?1u");
    // The chord's write(2) got split by the kernel: ESC byte alone, then
    // the frame tail. Without the carry the ESC flushed as a char (firing
    // the Esc cascade — aborting jobs / the turn) and "[32;2u" typed
    // literally.
    decode("\x1b");
    decode("[32;2u");
    expect(getState().input).toBe("hi ");
    expect(calls).toEqual([]);
  });

  it("Shift+Up split across chunks hands the ring to the log", () => {
    const { decode, calls } = wire();
    decode("hi");
    decode("\x1b[?1u");
    decode("\x1b");
    decode("[1;2A");
    expect(getTopLevel()).toBe("log");
    expect(getState().input).toBe("hi");
    expect(calls).toEqual([]);
  });
});
