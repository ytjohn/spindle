/**
 * Two adjustments to the request sent to the model during a game turn.
 * Both work on an OpenAI-style chat payload and leave any other shape
 * alone. Each returns a changed copy, or undefined for "no change".
 */

const LIMIT_FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;

/**
 * Lower the output-token limit to `cap` where the request asks for more.
 *
 * A game turn is a line of speech or one action. A model that has lost
 * the thread will write until it hits the limit, and at a general-purpose
 * limit of many thousands of tokens on a slow local model that is a long
 * time during which the character does nothing. Never raises a limit.
 */
export function clampTurnPayload(payload: unknown, cap: number | null): Record<string, unknown> | undefined {
  if (cap === null || payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  let changed: Record<string, unknown> | undefined;
  for (const field of LIMIT_FIELDS) {
    const v = p[field];
    if (typeof v === "number" && v > cap) {
      changed ??= { ...p };
      changed[field] = cap;
    }
  }
  return changed;
}

type Msg = { role?: unknown; tool_calls?: unknown };
const hasCall = (m: Msg): boolean => Array.isArray(m.tool_calls) && m.tool_calls.length > 0;

/**
 * Require a tool call when the model has stopped making them.
 *
 * Small models copy the shape of their own recent replies. After a few
 * turns answered in prose — or at the very start, with no real call in
 * the history to copy — they keep answering in prose, describing actions
 * instead of taking them. `tool_choice: "required"` breaks that: the next
 * reply must be a call, and once one is in the history the model follows
 * it again.
 *
 * Applied when no assistant message so far has a tool call, or the last
 * `streak` assistant messages have none. Left alone when the request has
 * no tools or already sets a tool_choice other than "auto". Only safe
 * when one of the tools is a way to do nothing (mud_wait).
 */
export function forceToolChoice(payload: unknown, streak: number | null): Record<string, unknown> | undefined {
  if (streak === null || payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const p = payload as Record<string, unknown>;
  if (!Array.isArray(p.tools) || p.tools.length === 0) return undefined;
  if (p.tool_choice !== undefined && p.tool_choice !== "auto") return undefined;
  if (!Array.isArray(p.messages)) return undefined;
  const replies = (p.messages as Msg[]).filter((m) => m && m.role === "assistant");
  const anyCall = replies.some(hasCall);
  const recent = replies.slice(-streak);
  const textStreak = recent.length >= streak && recent.every((m) => !hasCall(m));
  if (anyCall && !textStreak) return undefined;
  return { ...p, tool_choice: "required" };
}
