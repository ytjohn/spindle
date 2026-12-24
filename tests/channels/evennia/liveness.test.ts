/**
 * The channel's room, kept current, with `embodiment_ping` on. The 60s
 * ping lags a move, so tools ask again right after one
 * (refreshEmbodiment), and anyone watching hears about a changed
 * puppet/room/socket via onLivenessChange.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvenniaChannel } from "../../../src/channels/evennia/channel";

function makeChannel() {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      channels: {
        evennia: {
          account: "liveness_test_bot",
          embodiment_ping: true,
          capture_window_ms: 800,
          action_throttle_ms: 0,
        },
      },
    } as never,
  });
  const sent: unknown[][] = [];
  const internals = ch as unknown as {
    ws: unknown;
    loggedIn: boolean;
    handleIncoming(raw: string): void;
  };
  internals.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  internals.loggedIn = true;
  const pings = () => sent.filter((f) => f[0] === "ping");
  /** Answer the latest ping the way the server does (JSON string in args[0]). */
  const pong = (fields: Record<string, unknown>, nonce?: unknown) => {
    const last = pings().at(-1) as [string, unknown[], { nonce?: string }] | undefined;
    const payload = { ok: true, logged_in: true, nonce: nonce === undefined ? last?.[2].nonce : nonce, ...fields };
    internals.handleIncoming(JSON.stringify(["pong", [JSON.stringify(payload)], {}]));
  };
  return { ch, sent, pings, pong };
}

describe("liveness: room", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("refreshEmbodiment sends an out-of-band ping with a fresh nonce", () => {
    const { ch, pings } = makeChannel();
    ch.refreshEmbodiment();
    ch.refreshEmbodiment();
    expect(pings()).toHaveLength(2);
    const [a, b] = pings() as Array<[string, unknown[], { nonce: string }]>;
    expect(a[1]).toEqual([]);
    expect(a[2].nonce).toMatch(/^agent-/);
    expect(b[2].nonce).not.toBe(a[2].nonce);
  });

  it("a pong that moves the character updates getLiveness and notifies; an unchanged one does not", () => {
    const { ch, pong } = makeChannel();
    const seen: Array<string | null> = [];
    ch.onLivenessChange(() => seen.push(ch.getLiveness().room));

    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "The Workshop", room_id: 126 });
    expect(ch.getLiveness()).toMatchObject({ puppet: "Casey", room: "The Workshop", room_id: 126 });
    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "The Workshop", room_id: 126 });
    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "Workshop", room_id: 7 });
    expect(seen).toEqual(["The Workshop", "Workshop"]);
  });

  it("a superseded ping's pong is ignored: it may describe the room the character just left", () => {
    const { ch, pings, pong } = makeChannel();
    ch.refreshEmbodiment();
    const stale = (pings()[0] as [string, unknown[], { nonce: string }])[2].nonce;
    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "Old Room", room_id: 1 }, stale);
    expect(ch.getLiveness().room).toBeNull();
    pong({ puppet: "Casey", room: "New Room", room_id: 2 });
    expect(ch.getLiveness().room).toBe("New Room");
  });

  it("a dropped socket clears the room and notifies", () => {
    const { ch, pong } = makeChannel();
    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "Workshop", room_id: 7 });
    const listener = vi.fn();
    const off = ch.onLivenessChange(listener);
    // What the ws "close" listener does, minus the reconnect.
    const internals = ch as unknown as { stopped: boolean; ws: { readyState: number } };
    internals.stopped = true;
    type Close = () => void;
    const handlers: Record<string, Close> = {};
    const fake = { readyState: 1, send: () => {}, close: () => handlers.close?.(), addEventListener: (n: string, h: Close) => (handlers[n] = h) };
    const realWs = globalThis.WebSocket;
    (globalThis as any).WebSocket = Object.assign(function () {
      return fake;
    }, { OPEN: 1 });
    try {
      void (ch as unknown as { openConnection(): Promise<void> }).openConnection();
    } finally {
      (globalThis as any).WebSocket = realWs;
    }
    fake.close();
    expect(ch.getLiveness().room).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    fake.close();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("a listener that throws does not stop the others", () => {
    const { ch, pong } = makeChannel();
    const good = vi.fn();
    ch.onLivenessChange(() => {
      throw new Error("boom");
    });
    ch.onLivenessChange(good);
    ch.refreshEmbodiment();
    pong({ puppet: "Casey", room: "Workshop", room_id: 7 });
    expect(good).toHaveBeenCalledTimes(1);
  });
});
