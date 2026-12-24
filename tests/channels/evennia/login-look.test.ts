/**
 * The login look. When a character is puppeted the game normally sends
 * the new session a look tagged {"type": "look"}; forcing another right
 * after logged_in would put the room description in front of the agent
 * twice on every reconnect. So the login notice waits for the server's
 * look and carries it; "look" is sent only if none arrives in time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvenniaChannel, type UnsolicitedMeta } from "../../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../../src/channels/evennia/binding";

const LOOK = "Market Square\nJewelry stores with security that knows what it's doing.\nExits: north";

function makeChannel() {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      channels: {
        evennia: {
          account: "look_test_bot",
          capture_window_ms: 800,
          action_throttle_ms: 0,
        },
      },
    } as never,
  });
  const sent: unknown[][] = [];
  const internals = ch as unknown as {
    ws: unknown;
    handleIncoming(raw: string): void;
  };
  internals.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} };
  const got: Array<{ text: string; meta?: UnsolicitedMeta }> = [];
  ch.setUnsolicitedHandler((text, meta) => got.push({ text, meta }));
  const frame = (cmd: string, args: unknown[] = [], kwargs: Record<string, unknown> = {}) =>
    internals.handleIncoming(JSON.stringify([cmd, args, kwargs]));
  const login = () => frame("logged_in");
  const text = (line: string, kwargs: Record<string, unknown> = {}) => frame("text", [line], kwargs);
  const looksSent = () => sent.filter((f) => f[0] === "text" && (f[1] as unknown[])[0] === "look").length;
  return { ch, got, sent, login, text, frame, looksSent };
}

describe("login look", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
  });

  it("the server's look rides in the notice and no second look is sent", async () => {
    const { got, login, text, frame, looksSent } = makeChannel();
    login();
    frame("room", [[], { name: "Market Square" }]);
    text(LOOK, { type: "look" });
    expect(got).toEqual([
      { text: `You are now connected to evennia as look_test_bot. Your surroundings:\n${LOOK}`, meta: undefined },
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looksSent()).toBe(0);
    expect(got).toHaveLength(1);
  });

  it("nothing is delivered before the look arrives", async () => {
    const { got, login, text } = makeChannel();
    login();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(got).toEqual([]);
    text(LOOK, { type: "look" });
    expect(got).toHaveLength(1);
  });

  it("sends look as a fallback when none arrives within 1.5s, and carries its reply", async () => {
    const { got, login, text, looksSent } = makeChannel();
    login();
    await vi.advanceTimersByTimeAsync(1_499);
    expect(looksSent()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(looksSent()).toBe(1);
    text(LOOK, { type: "look" });
    expect(got.map((g) => g.text)).toEqual([
      `You are now connected to evennia as look_test_bot. Your surroundings:\n${LOOK}`,
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looksSent()).toBe(1);
  });

  it("gives up with a bare notice (no promise of a look) when even the fallback goes unanswered", async () => {
    const { got, login, looksSent } = makeChannel();
    login();
    await vi.advanceTimersByTimeAsync(3_499);
    expect(got).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(got.map((g) => g.text)).toEqual(["You are now connected to evennia as look_test_bot."]);
    expect(looksSent()).toBe(1);
  });

  it("only the first look is taken; later looks are ordinary events", () => {
    const { got, login, text } = makeChannel();
    login();
    text(LOOK, { type: "look" });
    text(LOOK, { type: "look" });
    expect(got.map((g) => g.text)).toEqual([
      `You are now connected to evennia as look_test_bot. Your surroundings:\n${LOOK}`,
      LOOK,
    ]);
  });

  it("untyped text while waiting passes through; it is not taken for the look", () => {
    const { got, login, text } = makeChannel();
    login();
    text("[3 recent messages]");
    expect(got.map((g) => g.text)).toEqual(["[3 recent messages]"]);
    text(LOOK, { type: "look" });
    expect(got).toHaveLength(2);
    expect(got[1].text.startsWith("You are now connected")).toBe(true);
  });

  it("a tool capturing across the reconnect keeps its look; the notice goes alone", async () => {
    const { ch, got, login, text } = makeChannel();
    login();
    let result: string | undefined;
    const p = ch.sendAndCapture("look").then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(0);
    text(LOOK, { type: "look" });
    expect(got.map((g) => g.text)).toEqual(["You are now connected to evennia as look_test_bot."]);
    await vi.advanceTimersByTimeAsync(800);
    await p;
    expect(result).toBe(LOOK);
  });

  it("stop() while waiting delivers nothing and sends no look", async () => {
    const { ch, got, login, looksSent } = makeChannel();
    login();
    await ch.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(got).toEqual([]);
    expect(looksSent()).toBe(0);
  });

  it("each login waits afresh (a reconnect gets its own notice)", () => {
    const { got, login, text } = makeChannel();
    login();
    text(LOOK, { type: "look" });
    login();
    text(LOOK, { type: "look" });
    expect(got).toHaveLength(2);
    expect(got.every((g) => g.text.includes("Your surroundings:"))).toBe(true);
  });
});
