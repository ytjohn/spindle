import { describe, expect, it } from "vitest";
import spindleThinking from "../../src/extensions/spindle-thinking";
import { bindThinkingCleanup } from "../../src/thinking/binding";
import { resolveThinkingCleanup } from "../../src/thinking/config";
import { stripRepeatedThoughts } from "../../src/thinking/repeats";

const rules = { drop: [] as RegExp[], maxChars: 200 };
const turn = (thinking: string, thinkingSignature: string | undefined = "reasoning_content") => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking, thinkingSignature },
    { type: "toolCall", name: "look" },
  ],
});
const thoughts = (messages: any[]) =>
  messages.flatMap((m) => m.content.filter((b: any) => b.type === "thinking").map((b: any) => b.thinking));

describe("stripRepeatedThoughts", () => {
  it("keeps the first copy, drops later ones, and leaves the rest of the turn", () => {
    const input = [turn("I should check."), turn("\n✅ I should   check.\n"), turn("Something new.")];
    const { messages, removed } = stripRepeatedThoughts(input, rules);
    expect(thoughts(messages)).toEqual(["I should check.", "Something new."]);
    expect(messages[1].content).toEqual([{ type: "toolCall", name: "look" }]);
    expect(removed).toEqual(["i should check."]);
    expect(input[1].content).toHaveLength(2);
  });

  it("never changes an earlier message when a later repeat arrives", () => {
    const first = [turn("same line"), turn("same line")];
    const before = stripRepeatedThoughts(first, rules).messages;
    const after = stripRepeatedThoughts([...first, turn("same line")], rules).messages;
    expect(after.slice(0, 2)).toEqual(before);
  });

  it("drops a configured line even once", () => {
    const { messages } = stripRepeatedThoughts([turn("27 times 43 equals 1161.")], { ...rules, drop: [/27 times 43/] });
    expect(thoughts(messages)).toEqual([]);
  });

  it("leaves signed thinking, long thoughts and an untouched list alone", () => {
    const long = "x".repeat(201);
    const input = [turn("sig", "EqQBCkg"), turn("sig", "EqQBCkg"), turn(long), turn(long), { role: "user", content: "sig" }];
    expect(stripRepeatedThoughts(input, rules).messages).toBe(input);
  });
});

describe("spindle-thinking extension", () => {
  const handlers = () => {
    const on: Record<string, (e: any) => Promise<any>> = {};
    spindleThinking({ on: (name: string, fn: any) => { on[name] = fn; } } as any);
    return on;
  };

  it("registers nothing unless enabled", () => {
    bindThinkingCleanup(resolveThinkingCleanup({} as any));
    expect(handlers()).toEqual({});
  });

  it("filters the context when enabled", async () => {
    bindThinkingCleanup(resolveThinkingCleanup({ thinking_cleanup: { enabled: true } } as any));
    const result = await handlers().context({ messages: [turn("again"), turn("again")] });
    expect(thoughts(result.messages)).toEqual(["again"]);
    bindThinkingCleanup(null);
  });
});
