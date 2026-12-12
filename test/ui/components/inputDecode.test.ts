import { describe, expect, it } from "vitest";

import {
  createInputDecoder,
  matchSequence,
  PASTE_END,
  PASTE_START,
  type InputHandlers,
} from "../../../src/ui/components/index.ts";

function harness() {
  const events: string[] = [];
  const handlers: InputHandlers = {
    onSequence: (seq) => events.push(`seq:${seq}`),
    onChar: (ch) => events.push(`char:${ch}`),
    onPasteEnd: (content) => events.push(`paste:${content}`),
  };
  return { events, handlers };
}

describe("matchSequence", () => {
  it("parses CSI sequences with parameter bytes", () => {
    expect(matchSequence("\x1b[13;2u")).toBe("\x1b[13;2u");
    expect(matchSequence("\x1b[A")).toBe("\x1b[A");
    expect(matchSequence("\x1b[27;2;13~")).toBe("\x1b[27;2;13~");
    expect(matchSequence("\x1b[200~")).toBe("\x1b[200~");
  });

  it("returns null for plain input and incomplete escapes", () => {
    expect(matchSequence("a")).toBeNull();
    expect(matchSequence("\x1b")).toBeNull();
    expect(matchSequence("\x1b[")).toBeNull();
    expect(matchSequence("\x1b[13;2")).toBeNull(); // incomplete
    expect(matchSequence("\x1bX")).toBeNull(); // not CSI/SS3
  });
});

describe("createInputDecoder", () => {
  it("forwards sequences and characters", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode("ab");
    decode("\x1b[13;2u");
    expect(events).toEqual(["char:a", "char:b", "seq:\x1b[13;2u"]);
  });

  it("buffers bracketed paste and delivers it as one event", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode(`${PASTE_START}hello\nworld${PASTE_END}`);
    expect(events).toEqual(["paste:hello\nworld"]);
  });

  it("reassembles a paste split across chunks", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode(`${PASTE_START}hel`);
    decode("lo\n");
    decode(`wor${PASTE_END}`);
    expect(events).toEqual(["paste:hello\nwor"]);
  });

  it("keeps control characters inside a paste literal (never routed)", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode(`${PASTE_START}a\r\nb${PASTE_END}`);
    expect(events).toEqual(["paste:a\r\nb"]);
  });

  it("does not treat paste markers as chars outside paste mode", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode(PASTE_START);
    decode("x");
    decode(PASTE_END);
    expect(events).toEqual(["paste:x"]);
  });

  it("a bare ESC flushes as a char before the protocol answer (the Esc key)", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    // Legacy regime (no kitty answer yet): the bare ESC byte IS the Esc
    // key — the cascade depends on it — so it flushes immediately and a
    // split frame stays broken exactly as before the carry existed.
    decode("\x1b");
    expect(events).toEqual(["char:\x1b"]);
  });

  it("under the kitty answer, a split frame is reassembled", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    // main.ts queries the kitty keyboard protocol at startup; the
    // response (`CSI ? flags u`) arms prefix holding. From then on the
    // Esc key arrives as CSI 27u, so a bare/partial ESC prefix can only
    // be a frame the terminal's single write(2) got split by the kernel
    // across "data" events — hold and join it.
    decode("\x1b[?1u");
    decode("\x1b");
    decode("[32;2u");
    // (the query response itself is swallowed — it is never a key)
    expect(events).toEqual(["seq:\x1b[32;2u"]);
    // SS3 frames ride the same carry.
    decode("\x1bO");
    decode("A");
    expect(events).toEqual(["seq:\x1b[32;2u", "seq:\x1bOA"]);
  });

  it("a split paste-end marker completes and never strands the decoder", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    // The end marker itself can land split across chunks (a big paste's
    // tail write is as splittable as any key chord). Without holding the
    // partial marker, the decoder stays in paste mode and silently
    // buffers EVERY later key — Esc included — until the NEXT complete
    // end marker: the whole UI reads as dead.
    decode(`${PASTE_START}abc`);
    decode("\x1b[201");
    decode("~");
    expect(events).toEqual(["paste:abc"]);
    decode("\x1b[27u");
    expect(events).toEqual(["paste:abc", "seq:\x1b[27u"]);
  });

  it("lock-state bits in the modifier byte are stripped (NumLock terminal)", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    // A NumLock-latched terminal sends Shift+Up as `1;130A` and Esc as
    // `27;129u`. The canonical form (lock bits masked) must reach the
    // router, whose bindings are the lock-free literals.
    decode("\x1b[1;130A");
    expect(events).toEqual(["seq:\x1b[1;130A"]);
    decode("\x1b[27;129u");
    expect(events).toEqual(["seq:\x1b[1;130A", "seq:\x1b[27;129u"]);
  });

  it("under the kitty answer, the Esc key is the CSI 27u sequence", () => {
    const { events, handlers } = harness();
    const decode = createInputDecoder(handlers);
    decode("\x1b[?1u");
    decode("\x1b[27u");
    expect(events).toEqual(["seq:\x1b[27u"]);
  });
});
