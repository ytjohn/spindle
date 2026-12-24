/**
 * Background lines. A game can tag its scenery text with a `type`, and
 * `background_types` lists the types to treat as background. The channel
 * must hand those to the extension flagged `background`, keep them out of
 * a tool's capture, and not count them as activity. Treated as ordinary
 * text, periodic scenery reads as varied room activity and wakes every
 * waiting agent each time it fires (in one case about every 10 minutes,
 * taking such turns from 28 to 132 in a morning).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvenniaChannel, type UnsolicitedMeta } from "../../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../../src/channels/evennia/binding";

function makeChannel() {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      channels: {
        evennia: {
          account: "env_test_bot",
          background_types: ["ambient"],
          capture_window_ms: 800,
          action_throttle_ms: 0,
        },
      },
    } as never,
  });
  const internals = ch as unknown as {
    ws: unknown;
    loggedIn: boolean;
    lastActivityAt: number;
    handleIncoming(raw: string): void;
  };
  internals.ws = { readyState: 1, send: () => {} };
  internals.loggedIn = true;
  const got: Array<{ text: string; meta?: UnsolicitedMeta }> = [];
  ch.setUnsolicitedHandler((text, meta) => got.push({ text, meta }));
  const send = (line: string, kwargs: Record<string, unknown> = {}) =>
    internals.handleIncoming(JSON.stringify(["text", [line], kwargs]));
  return { ch, got, send, internals };
}

describe("background lines", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
  });

  it("a line whose type is in background_types reaches the handler flagged as background", () => {
    const { got, send } = makeChannel();
    send("|xA delivery truck rumbles past.|n", { type: "ambient" });
    expect(got).toEqual([{ text: "A delivery truck rumbles past.", meta: { background: true } }]);
  });

  it("ordinary room text is not flagged", () => {
    const { got, send } = makeChannel();
    send("Sam Reyes leans on the broom.");
    send('Bo says, "Morning."', { type: "say" });
    expect(got.map((g) => g.meta?.background ?? false)).toEqual([false, false]);
  });

  it("is never collected into a tool's capture", async () => {
    const { ch, got, send } = makeChannel();
    let result: string | undefined;
    const p = ch.sendAndCapture("look").then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(100);
    send("A siren wails somewhere in the distance.", { type: "ambient" });
    send("Harbour Row. Old brick and new glass.");
    await vi.advanceTimersByTimeAsync(800);
    await p;
    expect(result).toBe("Harbour Row. Old brick and new glass.");
    expect(got.map((g) => g.text)).toEqual(["A siren wails somewhere in the distance."]);
  });

  it("does not count as activity", () => {
    const { send, internals } = makeChannel();
    internals.lastActivityAt = 12345;
    send("Scaffolding rattles in the wind.", { type: "ambient" });
    expect(internals.lastActivityAt).toBe(12345);
  });
});
