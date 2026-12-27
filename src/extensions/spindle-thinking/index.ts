/**
 * Leaves repeated thoughts out of what is sent to the model (see
 * src/thinking/repeats.ts), and says in the log which lines repeat, so a new
 * one gets noticed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getThinkingCleanup } from "../../thinking/binding";
import { stripRepeatedThoughts } from "../../thinking/repeats";

/** Log a line when its copies in one context reach each of these. */
const REPORT_AT = [3, 10, 30, 100, 300];

export default function spindleThinking(pi: ExtensionAPI): void {
  const rules = getThinkingCleanup();
  if (!rules) return;
  const reported = new Map<string, number>();

  pi.on("context", async (event) => {
    const { messages, removed } = stripRepeatedThoughts(event.messages, rules);
    if (!removed.length) return undefined;
    const counts = new Map<string, number>();
    for (const key of removed) counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const [key, count] of counts) {
      const step = REPORT_AT.filter((n) => count >= n).pop() ?? 0;
      if (step <= (reported.get(key) ?? 0)) continue;
      reported.set(key, step);
      console.log(`[spindle-thinking] repeated thought, ${count} copies left out: ${JSON.stringify(key)}`);
    }
    return { messages };
  });
}
