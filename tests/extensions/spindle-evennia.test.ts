/**
 * The spindle-evennia extension against a real EvenniaChannel whose
 * socket is a stub: what each tool sends to the game, and how what
 * happens in the room reaches the agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import register, { composeDelivery, evenniaGuide, EVENNIA_TOOLS } from "../../src/extensions/spindle-evennia/index";
import { EvenniaChannel } from "../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../src/channels/evennia/binding";
import { bindSessionKind } from "../../src/agent/session-kind";
import { bindProvenanceTracker } from "../../src/provenance/binding";
import { _resetHiddenToolProgress, isToolProgressHidden } from "../../src/channels/telegram/binding";
import { _resetKnownToolNames, knownToolNames } from "../../src/util/fake-tool-calls";
import type { Origin } from "../../src/provenance/types";

const WINDOW = 500;

function setup(extra: Record<string, unknown> = {}) {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      agent: { id: "a" },
      channels: { evennia: { account: "ada", action_throttle_ms: 0, coalesce_window_ms: WINDOW, ...extra } },
    } as never,
  });
  const sent: unknown[][] = [];
  const internals = ch as unknown as { ws: unknown; loggedIn: boolean; handleIncoming(raw: string): void };
  internals.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} };
  internals.loggedIn = true;

  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => any>>();
  const commands = new Map<string, any>();
  const pi = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (name: string, c: any) => commands.set(name, c),
    on: (name: string, fn: (e: any, c: any) => any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
  };
  const delivered: Array<{ text: string; origin: Origin; as?: string }> = [];
  bindProvenanceTracker({
    ownsSessionManager: () => true,
    dispatch: async (text: string, origin: Origin, opts: { streamingBehavior?: string } = {}) => {
      delivered.push({ text, origin, as: opts.streamingBehavior });
    },
  } as any);
  const text = (line: string, kw: Record<string, unknown> = {}) =>
    internals.handleIncoming(JSON.stringify(["text", [line], kw]));
  const call = (name: string, params: Record<string, unknown>) => tools.get(name).execute("c1", params);
  const lastSent = () => sent.filter((f) => f[0] === "text").at(-1)?.[1];
  return { ch, pi, tools, handlers, commands, delivered, text, call, sent, lastSent, internals };
}

describe("spindle-evennia", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
    bindProvenanceTracker(null);
    bindSessionKind("main");
    _resetKnownToolNames();
    _resetHiddenToolProgress();
  });

  it("registers the five tools, names them as maskable, and keeps them out of Telegram's progress", () => {
    const s = setup();
    register(s.pi as any);
    expect([...s.tools.keys()]).toEqual([...EVENNIA_TOOLS]);
    for (const name of EVENNIA_TOOLS) {
      expect(knownToolNames()).toContain(name);
      expect(isToolProgressHidden(name)).toBe(true);
    }
    expect(s.commands.has("evennia-status")).toBe(true);
  });

  it("registers nothing in a helper session, and does not take the channel's inbound text", () => {
    const s = setup();
    const seen: string[] = [];
    s.ch.setUnsolicitedHandler((t) => seen.push(t));
    bindSessionKind("scheduler");
    register(s.pi as any);
    expect(s.tools.size).toBe(0);
    s.text("Ada waves.");
    expect(seen).toEqual(["Ada waves."]);
  });

  it("registers nothing when there is no channel", () => {
    const s = setup();
    bindEvenniaChannel(null);
    register(s.pi as any);
    expect(s.tools.size).toBe(0);
  });

  it("each tool sends the command a player would type and returns what the game answered", async () => {
    const s = setup();
    register(s.pi as any);
    const answer = async (p: Promise<any>, reply: string) => {
      await vi.advanceTimersByTimeAsync(0);
      s.text(reply);
      await vi.advanceTimersByTimeAsync(1_000);
      return p;
    };

    const look = await answer(s.call("mud_look", {}), "Limbo\nA grey void.");
    expect(s.lastSent()).toEqual(["look"]);
    expect(look.content[0].text).toBe("Limbo\nA grey void.");

    await answer(s.call("mud_look", { target: "the lamp" }), "A brass lamp.");
    expect(s.lastSent()).toEqual(["look the lamp"]);
    await answer(s.call("mud_move", { direction: "north" }), "The Square");
    expect(s.lastSent()).toEqual(["north"]);
    await answer(s.call("mud_say", { message: "hello\nthere" }), 'You say, "hello there"');
    expect(s.lastSent()).toEqual(["say hello there"]);
    await answer(s.call("mud_emote", { action: "waves." }), "ada waves.");
    expect(s.lastSent()).toEqual(["pose waves."]);
    await answer(s.call("mud_cmd", { command: "get lamp" }), "You pick up the lamp.");
    expect(s.lastSent()).toEqual(["get lamp"]);

    // The answers were the tools' results, not room events.
    await vi.advanceTimersByTimeAsync(WINDOW * 2);
    expect(s.delivered).toEqual([]);
  });

  it("after a move or a raw command it asks the game where the character is, when the game can say", async () => {
    const s = setup({ embodiment_ping: true });
    register(s.pi as any);
    const pings = () => s.sent.filter((f) => f[0] === "ping").length;
    const finish = async (p: Promise<any>) => {
      await vi.advanceTimersByTimeAsync(0);
      s.text("ok");
      await vi.advanceTimersByTimeAsync(1_000);
      await p;
    };
    await finish(s.call("mud_look", {}));
    await finish(s.call("mud_say", { message: "hi" }));
    expect(pings()).toBe(0);
    await finish(s.call("mud_move", { direction: "north" }));
    expect(pings()).toBe(1);
    await finish(s.call("mud_cmd", { command: "enter van" }));
    expect(pings()).toBe(2);

    // A game without the ping is never sent one.
    const plain = setup();
    register(plain.pi as any);
    const p = plain.call("mud_move", { direction: "north" });
    await vi.advanceTimersByTimeAsync(0);
    plain.text("ok");
    await vi.advanceTimersByTimeAsync(1_000);
    await p;
    expect(plain.sent.filter((f) => f[0] === "ping")).toEqual([]);
  });

  it("sends nothing for an empty argument or while disconnected, and says so", async () => {
    const s = setup();
    register(s.pi as any);
    const before = s.sent.length;
    expect((await s.call("mud_say", { message: "  \n " })).details).toEqual({ error: "empty" });
    expect((await s.call("mud_move", { direction: "" })).details).toEqual({ error: "empty" });
    s.internals.loggedIn = false;
    const r = await s.call("mud_look", {});
    expect(r.details).toEqual({ error: "not_connected" });
    expect(r.content[0].text).toContain("Nothing was sent");
    expect(s.sent.length).toBe(before);
  });

  it("room lines close together reach the agent as one follow-up, prefixed with the channel's name, from the room", async () => {
    const s = setup({ name: "tavern" });
    register(s.pi as any);
    s.text("The Tavern\nA warm room.", { type: "look" });
    await vi.advanceTimersByTimeAsync(WINDOW);
    s.delivered.length = 0;

    s.text("Bo arrives from the north.");
    await vi.advanceTimersByTimeAsync(WINDOW - 1);
    s.text('Bo says, "evening."');
    await vi.advanceTimersByTimeAsync(WINDOW - 1);
    expect(s.delivered).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0].text).toBe('[tavern] Bo arrives from the north.\nBo says, "evening."');
    expect(s.delivered[0].as).toBe("followUp");
    expect(s.delivered[0].origin).toMatchObject({
      channel: "tavern",
      actor: { kind: "system", id: "room" },
      place: { room: "The Tavern" },
    });
  });

  it("background never opens a turn; the last five ride along with the next thing that does", async () => {
    const s = setup({ background_types: ["weather"] });
    register(s.pi as any);
    for (let i = 1; i <= 7; i++) s.text(`gust ${i}`, { type: "weather" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.delivered).toEqual([]);

    s.text("Bo waves.");
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(s.delivered.map((d) => d.text)).toEqual([
      "[evennia] [background: gust 3 · gust 4 · gust 5 · gust 6 · gust 7]\nBo waves.",
    ]);
    s.text("Bo leaves.");
    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(s.delivered[1].text).toBe("[evennia] Bo leaves.");
  });

  it("with a zero window every line is delivered at once", () => {
    const s = setup({ coalesce_window_ms: 0 });
    register(s.pi as any);
    s.text("one");
    s.text("two");
    expect(s.delivered.map((d) => d.text)).toEqual(["[evennia] one", "[evennia] two"]);
  });

  it("adds its guide after whatever the prompt already is, the same text every run", async () => {
    const s = setup({ name: "tavern" });
    register(s.pi as any);
    const [hook] = s.handlers.get("before_agent_start")!;
    const a = await hook({ systemPrompt: "BASE + earlier extension" }, {});
    const b = await hook({ systemPrompt: "BASE + earlier extension" }, {});
    expect(a).toEqual(b);
    expect(a.systemPrompt).toBe(`BASE + earlier extension\n\n${evenniaGuide("tavern", "ada")}`);
    expect(a.systemPrompt).toContain("[tavern]");
    expect(a.systemPrompt).toContain('"ada"');
  });

  it("composeDelivery flattens background and leaves room lines as they came", () => {
    expect(composeDelivery("x", ["a", "b"], [])).toBe("[x] a\nb");
    expect(composeDelivery("x", ["a"], ["rain\n  falls", "wind"])).toBe("[x] [background: rain falls · wind]\na");
  });
});
