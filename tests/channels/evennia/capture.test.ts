/**
 * sendAndCapture: a reply that lands just after the capture window.
 *
 * `page` writes a Msg row before Evennia answers, and under load the
 * answer ("You paged X with: '...'.") arrived ~820ms after the send —
 * 20ms past an 800ms window. The tool then reported no reply, the
 * confirmation surfaced seconds later as an unsolicited event, and
 * agents re-sent the page. Every other command answered within the window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvenniaChannel } from "../../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../../src/channels/evennia/binding";

function makeChannel() {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      channels: {
        evennia: {
          account: "capture_test_bot",
          capture_window_ms: 800,
          action_throttle_ms: 0,
        },
      },
    } as never,
  });
  const sent: string[] = [];
  const internals = ch as unknown as {
    ws: unknown;
    loggedIn: boolean;
    handleIncoming(raw: string): void;
  };
  internals.ws = { readyState: 1 /* OPEN */, send: (s: string) => sent.push(s) };
  internals.loggedIn = true;
  const unsolicited: string[] = [];
  ch.setUnsolicitedHandler((t: string) => unsolicited.push(t));
  const text = (line: string) => internals.handleIncoming(JSON.stringify(["text", [line], {}]));
  const oob = (cmd: string, kwargs: Record<string, unknown>) =>
    internals.handleIncoming(JSON.stringify([cmd, [], kwargs]));
  return { ch, sent, text, oob, unsolicited };
}

describe("EvenniaChannel.sendAndCapture", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
  });

  it("returns a reply that arrives inside the window, at the window's end", async () => {
    const { ch, text } = makeChannel();
    let result: string | undefined;
    const p = ch.sendAndCapture("look").then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(100);
    text("A room.");
    await vi.advanceTimersByTimeAsync(699);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(result).toBe("A room.");
  });

  it("waits past an empty window for a late page confirmation", async () => {
    const { ch, text, oob, unsolicited } = makeChannel();
    let result: string | undefined;
    const p = ch.sendAndCapture("page ada = Pong.").then((r) => (result = r));
    // Window closes with nothing collected: the capture stays open.
    await vi.advanceTimersByTimeAsync(820);
    expect(result).toBeUndefined();
    expect(ch.isPending()).toBe(true);
    // The live wire order: the page OOB, then the confirmation text.
    oob("page", { to: "Ada", text: "Pong.", kind: "page", dir: "out", status: "delivered" });
    text("You paged Ada with: 'Pong.'.");
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(result).toBe("You paged Ada with: 'Pong.'.");
    // Captured, not delivered later as an unsolicited room event.
    expect(unsolicited).toEqual([]);
    expect(ch.isPending()).toBe(false);
  });

  it("collects every line of a late reply, not just the first", async () => {
    const { ch, text } = makeChannel();
    let result: string | undefined;
    const p = ch.sendAndCapture("page guide = hi").then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(900);
    text("guide is offline. They will see your message if they list their pages later.");
    await vi.advanceTimersByTimeAsync(50);
    text("You paged guide with: 'hi'.");
    await vi.advanceTimersByTimeAsync(1000);
    await p;
    expect(result).toBe(
      "guide is offline. They will see your message if they list their pages later.\n" +
        "You paged guide with: 'hi'.",
    );
  });

  it("still gives up on a command that never answers", async () => {
    const { ch } = makeChannel();
    let result: string | undefined;
    const p = ch.sendAndCapture("quietcmd").then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    expect(result).toBe("");
    expect(ch.isPending()).toBe(false);
  });

  it("text after the capture ends goes to the unsolicited handler as before", async () => {
    const { ch, text, unsolicited } = makeChannel();
    const p = ch.sendAndCapture("look");
    await vi.advanceTimersByTimeAsync(100);
    text("A room.");
    await vi.advanceTimersByTimeAsync(700);
    await p;
    text("Mira Stone says, \"hi\"");
    expect(unsolicited).toEqual(["Mira Stone says, \"hi\""]);
  });
});
