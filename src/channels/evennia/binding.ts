/**
 * The process's Evennia channel, where the spindle-evennia pi extension
 * (and any extension layered on it) can find it.
 *
 * On globalThis rather than in a module variable: pi loads extensions
 * through its own module loader, and loads them again for every helper
 * session, so a module-level variable here would not be the one they see.
 */

import type { EvenniaChannel } from "./channel";

const KEY = Symbol.for("@spindle/evennia-binding");

function slot(): { channel: EvenniaChannel | null } {
  const g = globalThis as unknown as { [KEY]?: { channel: EvenniaChannel | null } };
  return (g[KEY] ??= { channel: null });
}

export function bindEvenniaChannel(channel: EvenniaChannel | null): void {
  slot().channel = channel;
}

export function getBoundEvenniaChannel(): EvenniaChannel | null {
  return slot().channel;
}
