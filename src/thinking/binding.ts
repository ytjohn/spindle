/**
 * Process-wide slot for the thinking-cleanup rules: createAgentSession has the
 * config, and the spindle-thinking extension is loaded by pi (same pattern as
 * src/speech/binding.ts).
 */

import type { CleanupRules } from "./repeats";

const KEY = Symbol.for("@spindle/thinking-cleanup");
type Holder = { [KEY]?: CleanupRules | null };

export function bindThinkingCleanup(rules: CleanupRules | null): void {
  (globalThis as unknown as Holder)[KEY] = rules;
}

export function getThinkingCleanup(): CleanupRules | null {
  return (globalThis as unknown as Holder)[KEY] ?? null;
}
