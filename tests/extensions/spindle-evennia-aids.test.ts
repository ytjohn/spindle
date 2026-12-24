/**
 * The help for small models in spindle-evennia (channels.evennia.aids),
 * driven through the real extension and a real EvenniaChannel on a stub
 * socket: what is refused, what ends a turn, what is changed in the
 * request to the model, and that all of it can be turned off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import register, { MAX_CORRECTIONS_IN_A_ROW, writtenCallCorrection } from "../../src/extensions/spindle-evennia/index";
import { REFUSED, OUTPUT_RUN_CEILING, TOOL_RUN_CEILING } from "../../src/extensions/spindle-evennia/guards";
import { EvenniaChannel } from "../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../src/channels/evennia/binding";
import { bindSessionKind } from "../../src/agent/session-kind";
import { _resetStopAfterTurn, consumeStopAfterTurn, installStopAfterTurn } from "../../src/agent/stop-after-turn";
import { consumePlannedAbort } from "../../src/agent/planned-abort";
import { bindProvenanceTracker } from "../../src/provenance/binding";
import { _resetHiddenToolProgress } from "../../src/channels/telegram/binding";
import { _resetKnownToolNames } from "../../src/util/fake-tool-calls";
import type { Origin } from "../../src/provenance/types";

function setup(extra: Record<string, unknown> = {}, opts: { stopHook?: boolean } = {}) {
  const ch = new EvenniaChannel({
    agentDir: "/nonexistent",
    config: {
      agent: { id: "a" },
      channels: { evennia: { account: "ada", action_throttle_ms: 0, capture_window_ms: 10, coalesce_window_ms: 0, ...extra } },
    } as never,
  });
  const sent: unknown[][] = [];
  const internals = ch as unknown as { ws: unknown; loggedIn: boolean; handleIncoming(raw: string): void };
  internals.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)), close: () => {} };
  internals.loggedIn = true;
  // The game answers every command at once, so a tool call resolves on the next tick.
  ch.sendAndCapture = vi.fn(async (line: string) => `ok: ${line}`);

  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => any>>();
  const pi = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    on: (name: string, fn: (e: any, c: any) => any) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
  };
  const delivered: Array<{ text: string; origin: Origin }> = [];
  let owner: string | null = "evennia";
  bindProvenanceTracker({
    ownsSessionManager: () => true,
    currentRun: () => (owner === null ? null : { owner: { channel: owner, actor: { kind: "system", id: "room" } } }),
    dispatch: async (text: string, origin: Origin) => {
      delivered.push({ text, origin });
    },
  } as any);
  const agent: { shouldStopAfterTurn?: () => Promise<boolean> } = {};
  if (opts.stopHook !== false) installStopAfterTurn(agent as never);

  register(pi as any);
  const ctx = { abort: vi.fn() };
  const call = (name: string, params: Record<string, unknown> = {}) => tools.get(name).execute("c1", params, undefined, undefined, ctx);
  const fire = async (event: string, payload: unknown = {}) => {
    let last: unknown;
    for (const h of handlers.get(event) ?? []) last = (await h(payload, ctx)) ?? last;
    return last;
  };
  const toolStart = (toolName: string, args: Record<string, unknown> = {}) => fire("tool_execution_start", { toolName, args });
  const assistant = (content: unknown[]) => fire("message_end", { message: { role: "assistant", content } });
  const say = (message: string) => call("mud_say", { message });
  return { ch, tools, handlers, delivered, call, say, fire, toolStart, assistant, ctx, agent, sent, internals, setOwner: (o: string | null) => (owner = o) };
}

/** Did the extension ask for the turn to end? Reads and clears the request. */
const turnEndRequested = (): string | null => consumeStopAfterTurn();

describe("spindle-evennia aids", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    bindEvenniaChannel(null);
    bindProvenanceTracker(null);
    bindSessionKind("main");
    _resetStopAfterTurn();
    _resetKnownToolNames();
    _resetHiddenToolProgress();
  });

  describe("repeats and floods", () => {
    it("refuses a line just said, including the alternating pair, and says it was not said", async () => {
      const s = setup();
      expect((await s.say("Just here.")).details).toEqual({ sent: "say Just here." });
      expect((await s.say("Still good.")).details.sent).toBe("say Still good.");
      const again = await s.say("just here");
      expect(again.details).toEqual({ error: "duplicate" });
      expect(again.content[0].text).toBe(REFUSED.say_duplicate);
      expect((await s.say("STILL GOOD!")).details.error).toBe("duplicate");
      expect(s.ch.sendAndCapture).toHaveBeenCalledTimes(2);

      // Outside the window it is new again.
      await vi.advanceTimersByTimeAsync(61_000);
      expect((await s.say("Just here.")).details.sent).toBe("say Just here.");
    });

    it("limits how much can be said in a minute", async () => {
      const s = setup();
      for (let i = 0; i < 6; i++) expect((await s.say(`line ${i}`)).details.sent).toBeDefined();
      const seventh = await s.say("line 6");
      expect(seventh.details).toEqual({ error: "rate" });
      expect(seventh.content[0].text).toBe(REFUSED.say_rate);
    });

    it("applies the same to poses, and separately from speech", async () => {
      const s = setup();
      await s.call("mud_emote", { action: "waves." });
      expect((await s.call("mud_emote", { action: "Waves" })).content[0].text).toBe(REFUSED.emote_duplicate);
      expect((await s.say("waves")).details.sent).toBe("say waves");
    });

    it("refuses a repeated or rapid-fire page sent as a raw command, per recipient", async () => {
      const s = setup();
      expect((await s.call("mud_cmd", { command: "page bo = you there?" })).details.sent).toBeDefined();
      expect((await s.call("mud_cmd", { command: "page Bo = You there?" })).content[0].text).toBe(REFUSED.page_duplicate);
      expect((await s.call("mud_cmd", { command: "page kim = you there?" })).details.sent).toBeDefined();
      await s.call("mud_cmd", { command: "page bo = hello" });
      await s.call("mud_cmd", { command: "page bo = anyone" });
      expect((await s.call("mud_cmd", { command: "page bo = please" })).content[0].text).toBe(REFUSED.page_rate);
      // Other raw commands are not pages.
      expect((await s.call("mud_cmd", { command: "get lamp" })).details.sent).toBe("get lamp");
    });

    it("three refusals in a row end the turn; anything accepted between starts the count again", async () => {
      const s = setup();
      await s.say("hello");
      await s.say("hello");
      await s.say("hello");
      expect(turnEndRequested()).toBeNull();
      await s.say("hello");
      expect(turnEndRequested()).toBe("refusals");

      await s.fire("agent_start");
      await s.say("hello");
      await s.say("hello");
      await s.call("mud_look");
      await s.say("hello");
      await s.say("hello");
      expect(turnEndRequested()).toBeNull();
    });

    it("on a host without the stop hook, ending the turn falls back to an abort marked as planned", async () => {
      const s = setup({}, { stopHook: false });
      await s.say("hello");
      for (let i = 0; i < 3; i++) await s.say("hello");
      expect(s.ctx.abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.ctx.abort).toHaveBeenCalledTimes(1);
      expect(consumePlannedAbort("Request aborted")).toBe("refusals");
    });
  });

  describe("a turn that has stopped getting anywhere", () => {
    it("ends the turn at the twentieth call of one kind in a row, once", async () => {
      const s = setup();
      for (let i = 1; i < TOOL_RUN_CEILING; i++) await s.toolStart("mud_look");
      expect(turnEndRequested()).toBeNull();
      await s.toolStart("mud_look");
      expect(turnEndRequested()).toBe("run-ceiling");
      await s.toolStart("mud_look");
      expect(turnEndRequested()).toBeNull();
    });

    it("a different call, a new run, or new input starts the count again", async () => {
      const s = setup();
      for (let i = 0; i < TOOL_RUN_CEILING - 1; i++) await s.toolStart("mud_cmd", { command: "look sign" });
      await s.toolStart("mud_cmd", { command: "get lamp" });
      await s.toolStart("mud_cmd", { command: "look door" });
      expect(turnEndRequested()).toBeNull();

      for (let i = 0; i < TOOL_RUN_CEILING - 1; i++) await s.toolStart("mud_look");
      await s.fire("message_end", { message: { role: "user", content: [] } });
      await s.toolStart("mud_look");
      expect(turnEndRequested()).toBeNull();
    });

    it("ends a turn of talking without listening, whatever is interleaved", async () => {
      const s = setup();
      for (let i = 1; i < OUTPUT_RUN_CEILING; i++) {
        await s.toolStart(i % 2 ? "mud_say" : "mud_emote", {});
        await s.toolStart("mud_look");
      }
      expect(turnEndRequested()).toBeNull();
      await s.toolStart("mud_cmd", { command: "page bo = hi" });
      expect(turnEndRequested()).toBe("run-ceiling");
    });

    it("ignores tools that are not the game's, and never counts mud_wait", async () => {
      const s = setup();
      for (let i = 0; i < 30; i++) {
        await s.toolStart("read", {});
        await s.toolStart("mud_wait", {});
      }
      expect(turnEndRequested()).toBeNull();
    });
  });

  describe("mud_wait", () => {
    it("ends the turn and marks the channel as waiting", async () => {
      const s = setup();
      const r = await s.call("mud_wait", { reason: "for Bo to answer" });
      expect(r.content[0].text).toBe("Waiting. You will be told when something happens here.");
      expect(turnEndRequested()).toBe("mud_wait");
      expect(s.ch.getWait()).toMatchObject({ timed: false, reason: "for Bo to answer" });
    });

    it("a timed wait says so when it runs out, once, and only if nothing happened first", async () => {
      const s = setup();
      const r = await s.call("mud_wait", { minutes: 5 });
      expect(r.content[0].text).toBe("Waiting. You will be told when something happens here, or in 5 minutes.");
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(s.delivered).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(s.delivered.map((d) => d.text)).toEqual(["[evennia] 5 minutes have passed and nothing has happened here."]);
      expect(s.delivered[0].origin).toMatchObject({ channel: "evennia", actor: { kind: "system", id: "wait" } });
      expect(s.ch.getWait()).toBeNull();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(s.delivered).toHaveLength(1);
    });

    it("something happening in the room ends the wait and cancels its timer", async () => {
      const s = setup();
      await s.call("mud_wait", { minutes: 5 });
      s.internals.handleIncoming(JSON.stringify(["text", ["Bo arrives."], {}]));
      expect(s.ch.getWait()).toBeNull();
      expect(s.delivered.map((d) => d.text)).toEqual(["[evennia] Bo arrives."]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(s.delivered).toHaveLength(1);
    });

    it("any run starting ends the wait; asking for an absurd time is clamped", async () => {
      const s = setup();
      const r = await s.call("mud_wait", { minutes: 100000 });
      expect(r.content[0].text).toContain("or in 180 minutes");
      await s.fire("agent_start");
      expect(s.ch.getWait()).toBeNull();
      expect((await s.call("mud_wait", { minutes: 0.2 })).content[0].text).toContain("or in 1 minute.");
    });

    it("what was already queued when the turn ended is kept, and counts as the thing waited for", async () => {
      const s = setup();
      await s.call("mud_wait", {});
      const queued = [{ role: "user", content: "[evennia] Bo waves." }];
      const steered: unknown[] = [];
      (s.agent as any).followUpQueue = { messages: [...queued] };
      (s.agent as any).steer = (m: unknown) => steered.push(m);
      // pi asks whether to stop after the turn: no — there is input to act on.
      expect(await s.agent.shouldStopAfterTurn!()).toBe(false);
      expect(steered).toEqual(queued);
      expect(s.ch.getWait()).toBeNull();
    });
  });

  describe("the request to the model", () => {
    const payload = () => ({
      max_tokens: 16000,
      tools: [{ type: "function" }],
      messages: [{ role: "user", content: "x" }],
    });

    it("in a game run, caps the reply length and requires a call when none has been made yet", async () => {
      const s = setup();
      const out = (await s.fire("before_provider_request", { payload: payload() })) as Record<string, unknown>;
      expect(out.max_tokens).toBe(2048);
      expect(out.tool_choice).toBe("required");
    });

    it("stops requiring a call once the model is making them, and requires one again after three replies of prose", async () => {
      const s = setup();
      const called = { role: "assistant", tool_calls: [{ id: "1" }] };
      const prose = { role: "assistant", content: "I walk north." };
      const p = (messages: unknown[]) => ({ ...payload(), max_tokens: 100, messages });
      expect(await s.fire("before_provider_request", { payload: p([called, prose, prose]) })).toBeUndefined();
      const out = (await s.fire("before_provider_request", { payload: p([called, prose, prose, prose]) })) as Record<string, unknown>;
      expect(out.tool_choice).toBe("required");
    });

    it("leaves a run from anywhere else alone", async () => {
      const s = setup();
      s.setOwner("telegram");
      expect(await s.fire("before_provider_request", { payload: payload() })).toBeUndefined();
      s.setOwner(null);
      expect(await s.fire("before_provider_request", { payload: payload() })).toBeUndefined();
    });

    it("takes its numbers from the config, and 0 turns each off", async () => {
      const custom = setup({ aids: { turn_max_tokens: 500, force_tool_after_text_turns: 0 } });
      const out = (await custom.fire("before_provider_request", { payload: payload() })) as Record<string, unknown>;
      expect(out.max_tokens).toBe(500);
      expect(out.tool_choice).toBeUndefined();
    });
  });

  describe("a call written as text", () => {
    const written = [{ type: "text", text: 'Sure. mud_say("hello there") and then mud_move("north")' }];

    it("is answered with a plain statement that nothing happened", async () => {
      const s = setup();
      await s.assistant(written);
      expect(s.delivered.map((d) => d.text)).toEqual([writtenCallCorrection("evennia", ["mud_say", "mud_move"])]);
      expect(s.delivered[0].text).toContain("Nothing happened");
      expect(s.delivered[0].origin).toMatchObject({ channel: "evennia", actor: { id: "tool-correction" } });
    });

    it("is corrected twice in a row at most, and again after a real call", async () => {
      const s = setup();
      for (let i = 0; i < MAX_CORRECTIONS_IN_A_ROW + 2; i++) await s.assistant(written);
      expect(s.delivered).toHaveLength(MAX_CORRECTIONS_IN_A_ROW);
      await s.assistant([{ type: "toolCall", name: "mud_look" }]);
      await s.assistant(written);
      expect(s.delivered).toHaveLength(MAX_CORRECTIONS_IN_A_ROW + 1);
    });

    it("ordinary prose, a reply that also made a real call, and runs from elsewhere are left alone", async () => {
      const s = setup();
      await s.assistant([{ type: "text", text: "I look around (twice) and say hello." }]);
      await s.assistant([{ type: "text", text: 'mud_say("hi")' }, { type: "toolCall", name: "mud_say" }]);
      s.setOwner("telegram");
      await s.assistant(written);
      expect(s.delivered).toEqual([]);
    });
  });

  it("aids: false turns all of it off, and the tools still work", async () => {
    const s = setup({ aids: false });
    for (let i = 0; i < 10; i++) expect((await s.say("hello")).details.sent).toBe("say hello");
    for (let i = 0; i < 40; i++) await s.toolStart("mud_look");
    expect(turnEndRequested()).toBeNull();
    expect(await s.fire("before_provider_request", { payload: { max_tokens: 16000, tools: [{}], messages: [] } })).toBeUndefined();
    await s.assistant([{ type: "text", text: 'mud_say("hi")' }]);
    expect(s.delivered).toEqual([]);
    // mud_wait is a tool, not an aid: it is still there.
    expect((await s.call("mud_wait", {})).content[0].text).toContain("Waiting");
  });

  it("each aid can be turned off on its own", async () => {
    const s = setup({ aids: { guards: false } });
    await s.say("hello");
    expect((await s.say("hello")).details.sent).toBe("say hello");
    const out = (await s.fire("before_provider_request", { payload: { max_tokens: 16000 } })) as Record<string, unknown>;
    expect(out.max_tokens).toBe(2048);

    const t = setup({ aids: { written_call_correction: false } });
    await t.assistant([{ type: "text", text: 'mud_say("hi")' }]);
    expect(t.delivered).toEqual([]);
    await t.say("hello");
    expect((await t.say("hello")).details.error).toBe("duplicate");
  });
});
