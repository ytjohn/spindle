import { describe, expect, it } from "vitest";
import {
  OUTPUT_RUN_CEILING,
  OutputRunTracker,
  PAGE_PER_WINDOW,
  PageGate,
  TOOL_RUN_CEILING,
  ToolRunTracker,
  isOutputCall,
  isRepeatedLine,
  normalizeLine,
  parsePage,
  recordLine,
  toolRunKey,
  withinRollingLimit,
  type RecentLine,
} from "../../src/extensions/spindle-evennia/guards";
import { clampTurnPayload, forceToolChoice } from "../../src/extensions/spindle-evennia/request";
import { resolveEvenniaConfig } from "../../src/channels/evennia/config";

describe("repeat detection", () => {
  const W = 60_000;
  const say = (recent: RecentLine[], text: string, at: number) => {
    const dup = isRepeatedLine(recent, text, at, W, 3);
    if (!dup) recordLine(recent, text, at);
    return dup;
  };

  it("stops an alternating pair, which a last-line check would pass forever", () => {
    const recent: RecentLine[] = [];
    const lines = ["Just here.", "Still good.", "Just here.", "Still good.", "Just here."];
    expect(lines.map((l, i) => say(recent, l, i * 8_000))).toEqual([false, false, true, true, true]);
  });

  it("ignores case, punctuation and spacing; an empty line is never a repeat", () => {
    expect(normalizeLine("  Grounding.  Then I'll check!  ")).toBe("grounding then ill check");
    const recent: RecentLine[] = [];
    say(recent, "Morning, all.", 0);
    expect(say(recent, "morning all", 1_000)).toBe(true);
    expect(isRepeatedLine(recent, "...", 2_000, W, 3)).toBe(false);
  });

  it("allows a line again outside the window, or once it is no longer among the last few", () => {
    const recent: RecentLine[] = [];
    say(recent, "Morning.", 0);
    expect(say(recent, "Morning.", 61_000)).toBe(false);
    const varied: RecentLine[] = [];
    const lines = ["Hey.", "How was the shift?", "Coffee's good.", "Busy morning?", "Hey."];
    expect(lines.map((l, i) => say(varied, l, i * 5_000))).toEqual([false, false, false, false, false]);
  });
});

describe("rolling limit", () => {
  it("counts accepted calls only, and forgets them after the window", () => {
    const times: number[] = [];
    expect([0, 1, 2].map((t) => withinRollingLimit(times, t * 1000, 10_000, 3))).toEqual([true, true, true]);
    expect(withinRollingLimit(times, 3_000, 10_000, 3)).toBe(false);
    expect(times).toHaveLength(3);
    expect(withinRollingLimit(times, 10_500, 10_000, 3)).toBe(true);
  });
});

describe("pages", () => {
  it("reads the recipient and message from page, tell and pm, with switches and several recipients", () => {
    expect(parsePage("page Bo = hello there")).toEqual({ to: "bo", message: "hello there" });
    expect(parsePage("tell kim,Bo = hi")).toEqual({ to: "bo,kim", message: "hi" });
    expect(parsePage("page/last = again")).toEqual({ to: "(last)", message: "again" });
    expect(parsePage("page just replying")).toEqual({ to: "(last)", message: "just replying" });
    expect(parsePage("pages are nice")).toBeNull();
    expect(parsePage("look")).toBeNull();
  });

  it("judges each recipient separately: duplicates, then rate", () => {
    const gate = new PageGate();
    const p = (to: string, message: string) => ({ to, message });
    expect(gate.check(p("bo", "you there?"), 0)).toBe("ok");
    expect(gate.check(p("bo", "You there"), 1_000)).toBe("duplicate");
    expect(gate.check(p("kim", "you there?"), 1_000)).toBe("ok");
    for (let i = 1; i < PAGE_PER_WINDOW; i++) expect(gate.check(p("bo", `msg ${i}`), 2_000 + i)).toBe("ok");
    expect(gate.check(p("bo", "one more"), 3_000)).toBe("rate");
    expect(gate.check(p("bo", "one more"), 70_000)).toBe("ok");
  });
});

describe("run tracking", () => {
  it("keys a raw command by its verb and ignores tools that are not the game's", () => {
    expect(toolRunKey("mud_look", {})).toBe("mud_look");
    expect(toolRunKey("mud_cmd", { command: "  Look  north " })).toBe("mud_cmd:look");
    expect(toolRunKey("mud_cmd", {})).toBe("mud_cmd:");
    expect(toolRunKey("read", {})).toBeNull();
  });

  it("fires exactly once, at the ceiling, and a different key starts over", () => {
    const t = new ToolRunTracker();
    const fired = Array.from({ length: TOOL_RUN_CEILING + 2 }, () => t.note("mud_look"));
    expect(fired.filter(Boolean)).toHaveLength(1);
    expect(fired[TOOL_RUN_CEILING - 1]).toBe(true);
    t.note("mud_move");
    expect(t.count).toBe(1);
  });

  it("counts what others see or hear, across a turn", () => {
    expect(isOutputCall("mud_say", {})).toBe(true);
    expect(isOutputCall("mud_cmd", { command: "page bo = hi" })).toBe(true);
    expect(isOutputCall("mud_cmd", { command: "get lamp" })).toBe(false);
    expect(isOutputCall("mud_look", {})).toBe(false);
    const t = new OutputRunTracker();
    const fired = Array.from({ length: OUTPUT_RUN_CEILING }, () => {
      t.note("mud_look", {});
      return t.note("mud_emote", {});
    });
    expect(fired.indexOf(true)).toBe(OUTPUT_RUN_CEILING - 1);
  });
});

describe("request shaping", () => {
  it("lowers an output limit above the cap, in whichever field it is, and never raises one", () => {
    expect(clampTurnPayload({ max_tokens: 16000, model: "m" }, 2048)).toEqual({ max_tokens: 2048, model: "m" });
    expect(clampTurnPayload({ max_completion_tokens: 9000, max_output_tokens: 100 }, 2048)).toEqual({
      max_completion_tokens: 2048,
      max_output_tokens: 100,
    });
    expect(clampTurnPayload({ max_tokens: 512 }, 2048)).toBeUndefined();
    expect(clampTurnPayload({ max_tokens: 16000 }, null)).toBeUndefined();
    expect(clampTurnPayload("not a payload", 2048)).toBeUndefined();
    const original = { max_tokens: 16000 };
    clampTurnPayload(original, 10);
    expect(original.max_tokens).toBe(16000);
  });

  it("requires a call only when there are tools, the choice is open, and the model has stopped calling", () => {
    const tools = [{ type: "function" }];
    const call = { role: "assistant", tool_calls: [{ id: "1" }] };
    const prose = { role: "assistant", content: "x" };
    const user = { role: "user", content: "x" };
    expect(forceToolChoice({ tools, messages: [user] }, 3)).toMatchObject({ tool_choice: "required" });
    expect(forceToolChoice({ tools, messages: [user, call, prose, prose] }, 3)).toBeUndefined();
    expect(forceToolChoice({ tools, messages: [call, prose, user, prose, prose] }, 3)).toMatchObject({ tool_choice: "required" });
    expect(forceToolChoice({ tools, tool_choice: "auto", messages: [user] }, 3)).toMatchObject({ tool_choice: "required" });
    expect(forceToolChoice({ tools, tool_choice: "none", messages: [user] }, 3)).toBeUndefined();
    expect(forceToolChoice({ tools: [], messages: [user] }, 3)).toBeUndefined();
    expect(forceToolChoice({ messages: [user] }, 3)).toBeUndefined();
    expect(forceToolChoice({ tools, messages: [user] }, null)).toBeUndefined();
    expect(forceToolChoice({ tools }, 3)).toBeUndefined();
  });
});

describe("channels.evennia.aids", () => {
  const aids = (value?: unknown) => resolveEvenniaConfig({ account: "a", ...(value === undefined ? {} : { aids: value }) }, undefined, "/x", {}).aids;

  it("everything is on by default, with the documented numbers", () => {
    const on = { guards: true, turnMaxTokens: 2048, forceToolAfterTextTurns: 3, writtenCallCorrection: true };
    expect(aids()).toEqual(on);
    expect(aids(true)).toEqual(on);
    expect(aids({})).toEqual(on);
  });

  it("false turns everything off; options turn off one at a time, and 0 means no limit", () => {
    expect(aids(false)).toEqual({ guards: false, turnMaxTokens: null, forceToolAfterTextTurns: null, writtenCallCorrection: false });
    expect(aids({ guards: false, turn_max_tokens: 0, force_tool_after_text_turns: 5 })).toEqual({
      guards: false,
      turnMaxTokens: null,
      forceToolAfterTextTurns: 5,
      writtenCallCorrection: true,
    });
  });

  it("refuses values it cannot use, naming the key", () => {
    expect(() => aids("yes")).toThrow(/aids must be/);
    expect(() => aids({ turn_max_tokens: -1 })).toThrow(/turn_max_tokens/);
    expect(() => aids({ force_tool_after_text_turns: 1.5 })).toThrow(/force_tool_after_text_turns/);
    expect(() => aids({ guards: "no" })).toThrow(/guards/);
  });
});
