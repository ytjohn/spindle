/**
 * Sending a slash command's reply back to where the command came from.
 *
 * An extension command answers with `ctx.ui.notify()`, and a session has
 * one UI context for that: the Telegram channel's, on an agent that has
 * Telegram, and pi's do-nothing one otherwise. So a command typed on any
 * other channel answered on the operator's phone, or not at all.
 *
 * `ProvenanceTracker.dispatch()` runs a command inside an async context
 * that carries its Origin; a channel registers how it shows a reply; the
 * notify path asks here first. A notify from outside a command (boot, a
 * timer, a run) is not claimed, and goes where it always did.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Origin } from "./types";

export type CommandReplyType = "info" | "warning" | "error";
export type CommandReplySink = (message: string, type: CommandReplyType, origin: Origin) => void;

interface Command {
  origin: Origin;
  /** False once the handler has returned: timers it started keep the context. */
  open: boolean;
}

interface Slot {
  running: AsyncLocalStorage<Command>;
  sinks: Map<string, CommandReplySink>;
}

const KEY = Symbol.for("@spindle/command-reply");

function slot(): Slot {
  const g = globalThis as unknown as { [KEY]?: Slot };
  if (!g[KEY]) g[KEY] = { running: new AsyncLocalStorage(), sinks: new Map() };
  return g[KEY];
}

/** Run a command's dispatch, so replies made during it are addressed to `origin`. */
export async function runAsCommand<T>(origin: Origin, fn: () => Promise<T>): Promise<T> {
  const command: Command = { origin, open: true };
  try {
    return await slot().running.run(command, fn);
  } finally {
    command.open = false;
  }
}

/** A channel says how it shows command replies. Returns the unregister function. */
export function registerCommandReply(channel: string, sink: CommandReplySink): () => void {
  slot().sinks.set(channel, sink);
  return () => {
    if (slot().sinks.get(channel) === sink) slot().sinks.delete(channel);
  };
}

/**
 * Hand a notify to the channel the running command came from. False when no
 * command is running, its channel registered nothing, or the sink threw; the
 * caller then does what it would have done anyway.
 */
export function replyToCommand(message: string, type: CommandReplyType = "info"): boolean {
  const command = slot().running.getStore();
  if (!command?.open) return false;
  const sink = slot().sinks.get(command.origin.channel);
  if (!sink) return false;
  try {
    sink(message, type, command.origin);
    return true;
  } catch (err) {
    console.error(`[command-reply] ${command.origin.channel} could not take a reply:`, err);
    return false;
  }
}

/**
 * For an agent with no channel that bound a UI context: pi's default one
 * drops every notify. Only `notify` is replaced, and on the same object, so
 * `hasUI()` stays false and no extension starts opening dialogs. Binding a
 * context through pi instead would also re-emit session_start.
 */
export function replyThroughDefaultUi(session: unknown): void {
  const runner = (session as {
    extensionRunner?: {
      hasUI?: () => boolean;
      getUIContext?: () => { notify?: (message: string, type?: CommandReplyType) => void };
    };
  }).extensionRunner;
  if (!runner?.getUIContext || !runner.hasUI || runner.hasUI()) return;
  const ui = runner.getUIContext();
  const original = ui.notify;
  ui.notify = (message, type) => {
    if (!replyToCommand(message, type)) original?.(message, type);
  };
}
