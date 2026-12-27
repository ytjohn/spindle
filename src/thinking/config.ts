import type { AgentConfig } from "../types";
import type { CleanupRules } from "./repeats";

const DEFAULT_MAX_CHARS = 200;

/** Null when off. A bad pattern fails the boot, like any other bad config. */
export function resolveThinkingCleanup(config: AgentConfig): CleanupRules | null {
  const c = config.thinking_cleanup;
  if (!c?.enabled) return null;
  return {
    drop: (c.drop ?? []).map((source) => new RegExp(source, "i")),
    maxChars: c.max_chars ?? DEFAULT_MAX_CHARS,
  };
}
