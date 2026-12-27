/**
 * Repeated thoughts in a context.
 *
 * Some models, with thinking turned down, fill the reasoning channel with a
 * stock line. It is sent back with the history, so a few copies teach the
 * model that this is how it thinks, and the line takes over. Keeping the
 * first copy and leaving out the rest removes the pressure without editing
 * anything already sent, so the provider's prefix cache survives.
 *
 * Only what is sent changes. The session file keeps every thought.
 */

export interface CleanupRules {
  /** Thoughts matching any of these are never sent, not even once. */
  drop: RegExp[];
  /** Longer thoughts are never touched: a long one repeating is not filler. */
  maxChars: number;
}

interface Block {
  type: string;
  thinking?: string;
  thinkingSignature?: string;
}

/**
 * Thinking an openai-completions server sent as plain text. Signed thinking
 * (Anthropic, Responses) must be returned as it came, or the request fails.
 */
const PLAIN_SIGNATURES = new Set(["reasoning", "reasoning_content", "reasoning_text"]);

/** What makes two thoughts "the same": words, not spacing, case or a leading mark. */
export function thoughtKey(text: string): string {
  return text.replace(/\s+/g, " ").replace(/^[^\p{L}\p{N}]+/u, "").trim().toLowerCase();
}

/**
 * The messages to send, plus the thoughts left out. Returns the input array
 * itself when there is nothing to remove, and never mutates a message.
 */
export function stripRepeatedThoughts<M>(messages: M[], rules: CleanupRules): { messages: M[]; removed: string[] } {
  const seen = new Set<string>();
  const removed: string[] = [];
  const out = messages.map((message) => {
    const m = message as { role?: string; content?: unknown };
    if (m.role !== "assistant" || !Array.isArray(m.content)) return message;
    const content = (m.content as Block[]).filter((block) => {
      if (block.type !== "thinking" || typeof block.thinking !== "string") return true;
      if (block.thinkingSignature && !PLAIN_SIGNATURES.has(block.thinkingSignature)) return true;
      const text = block.thinking.trim();
      if (!text || text.length > rules.maxChars) return true;
      const key = thoughtKey(text);
      const repeat = seen.has(key);
      seen.add(key);
      if (!repeat && !rules.drop.some((re) => re.test(text))) return true;
      removed.push(key);
      return false;
    });
    return content.length === (m.content as Block[]).length ? message : ({ ...m, content } as M);
  });
  return { messages: removed.length ? out : messages, removed };
}
