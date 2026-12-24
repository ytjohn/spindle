/**
 * What the channel does on a game with no custom code — stock Evennia,
 * as observed against Evennia 6.0.0: `logged_in`, then "You become
 * <name>.", then the room as text typed "look". There is no `ping`
 * input function; an unknown one is answered with nothing and logged as
 * an error on the server, so the channel must not send it unasked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EvenniaChannel, type UnsolicitedMeta } from "../../../src/channels/evennia/channel";
import { bindEvenniaChannel, getBoundEvenniaChannel } from "../../../src/channels/evennia/binding";
import { resolveEvenniaConfig } from "../../../src/channels/evennia/config";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LIMBO = "Limbo\nWelcome to your new Evennia-based game!\nExits: north";

function makeChannel(extra: Record<string, unknown> = {}) {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: { agent: { id: "a", name: "Ada" }, channels: { evennia: { account: "ada", action_throttle_ms: 0, ...extra } } } as never,
  });
  const sent: unknown[][] = [];
  const internals = ch as unknown as { ws: unknown; handleIncoming(raw: string): void };
  internals.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} };
  const got: Array<{ text: string; meta?: UnsolicitedMeta }> = [];
  ch.setUnsolicitedHandler((text, meta) => got.push({ text, meta }));
  const frame = (cmd: string, args: unknown[] = [], kwargs: Record<string, unknown> = {}) =>
    internals.handleIncoming(JSON.stringify([cmd, args, kwargs]));
  return { ch, sent, got, frame, text: (line: string, kw: Record<string, unknown> = {}) => frame("text", [line], kw) };
}

describe("evennia channel on a stock game", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
  });

  it("is findable by its extension as soon as it is constructed, under the name it was given", () => {
    const { ch } = makeChannel({ name: "tavern" });
    expect(getBoundEvenniaChannel()).toBe(ch);
    expect(ch.name).toBe("tavern");
    expect(makeChannel().ch.name).toBe("evennia");
  });

  it("the stock login sequence is one message: the notice with the room, without 'You become'", () => {
    const { got, frame, text } = makeChannel();
    frame("logged_in", [], { options: {} });
    text("<br>You become |wada|n.<br>");
    text(LIMBO.replace(/\n/g, "<br>"), { type: "look" });
    expect(got).toEqual([{ text: `You are now connected to evennia as ada. Your surroundings:\n${LIMBO}`, meta: undefined }]);
  });

  it("never sends the custom ping unless the game is said to have it", async () => {
    const { ch, sent, frame } = makeChannel();
    frame("logged_in");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    ch.refreshEmbodiment();
    expect(sent.filter((f) => f[0] === "ping")).toEqual([]);

    const withPing = makeChannel({ embodiment_ping: true });
    withPing.frame("logged_in");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(withPing.sent.filter((f) => f[0] === "ping")).toHaveLength(1);
  });

  it("without the ping, the room is the first line of the last look, and listeners hear it change", async () => {
    const { ch, frame, text } = makeChannel();
    const changes: Array<string | null> = [];
    ch.onLivenessChange(() => changes.push(ch.getLiveness().room));
    frame("logged_in");
    expect(ch.getLiveness().room).toBeNull();
    text(LIMBO, { type: "look" });
    expect(ch.getLiveness()).toMatchObject({ room: "Limbo", room_id: null, puppet: null });

    // A look the agent asked for counts the same.
    const p = ch.sendAndCapture("north");
    await vi.advanceTimersByTimeAsync(0);
    text("The Square\nA wide cobbled square.", { type: "look" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await p).toBe("The Square\nA wide cobbled square.");
    expect(ch.getLiveness().room).toBe("The Square");
    expect(changes.filter((c) => c !== null)).toEqual(["Limbo", "The Square"]);
  });

  it("text types are background only when the config names them", () => {
    const plain = makeChannel();
    plain.frame("logged_in");
    plain.text(LIMBO, { type: "look" });
    plain.text("Rain begins.", { type: "weather" });
    expect(plain.got.at(-1)).toEqual({ text: "Rain begins.", meta: undefined });

    const tagged = makeChannel({ background_types: ["weather"] });
    tagged.frame("logged_in");
    tagged.text(LIMBO, { type: "look" });
    tagged.text("Rain begins.", { type: "weather" });
    expect(tagged.got.at(-1)).toEqual({ text: "Rain begins.", meta: { background: true } });
  });

  it("quotes an account name with a space in it when logging in", () => {
    const { ch, sent } = makeChannel({ account: "Ada Lovelace" });
    const internals = ch as unknown as { cfg: { password: string }; openConnection(): Promise<void>; ws: any };
    internals.cfg.password = "pw";
    const listeners: Record<string, () => void> = {};
    const RealWebSocket = globalThis.WebSocket;
    (globalThis as any).WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      addEventListener(name: string, fn: () => void) { listeners[name] = fn; }
      send(s: string) { sent.push(JSON.parse(s)); }
      close() {}
    };
    try {
      void internals.openConnection();
      listeners.open();
    } finally {
      (globalThis as any).WebSocket = RealWebSocket;
    }
    expect(sent.at(-1)).toEqual(["text", ['connect "Ada Lovelace" pw'], {}]);
  });
});

describe("channels.evennia config", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evennia-config-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("needs only an account, and defaults the rest", () => {
    const c = resolveEvenniaConfig({ account: " ada " }, "Ada", dir, {});
    expect(c).toMatchObject({
      name: "evennia",
      account: "ada",
      displayNames: ["ada", "Ada"],
      wsUrl: "ws://127.0.0.1:4002",
      password: "",
      passwordEnv: "EVENNIA_PASSWORD",
      captureWindowMs: 800,
      actionThrottleMs: 2000,
      coalesceWindowMs: 800,
      backgroundTypes: [],
      embodimentPing: false,
      reconnectMaxRetries: 0,
    });
  });

  it("takes the password from the environment first, then from env_file, never from the block itself", () => {
    writeFileSync(join(dir, "bot.env"), "# comment\nMY_PW=from-file\nOTHER=x\n");
    const block = { account: "ada", password_env: "MY_PW", env_file: "bot.env", password: "ignored" };
    expect(resolveEvenniaConfig(block, undefined, dir, {}).password).toBe("from-file");
    expect(resolveEvenniaConfig(block, undefined, dir, { MY_PW: "from-env" }).password).toBe("from-env");
    expect(resolveEvenniaConfig({ account: "ada", password_env: "MY_PW" }, undefined, dir, {}).password).toBe("");
  });

  it("refuses a block it cannot use, saying which key", () => {
    expect(() => resolveEvenniaConfig(undefined)).toThrow(/channels\.evennia is missing/);
    expect(() => resolveEvenniaConfig({})).toThrow(/account is required/);
    expect(() => resolveEvenniaConfig({ account: "a", name: "My Game" })).toThrow(/name must be/);
    expect(() => resolveEvenniaConfig({ account: "a", capture_window_ms: -1 })).toThrow(/capture_window_ms/);
    expect(() => resolveEvenniaConfig({ account: "a", background_types: "ambient" })).toThrow(/background_types/);
  });

  it("start() refuses to connect without a password, naming the variable to set", async () => {
    const ch = new EvenniaChannel({
      agentDir: dir,
      config: { agent: { id: "a" }, channels: { evennia: { account: "ada", password_env: "NO_SUCH_EVENNIA_PW" } } } as never,
    });
    await expect(ch.start({} as never, {} as never)).rejects.toThrow(/NO_SUCH_EVENNIA_PW/);
    bindEvenniaChannel(null);
  });
});
