/**
 * spindle-evennia — what an agent needs to live in an Evennia game.
 *
 * Loaded automatically when `channels.evennia` is configured. It gives
 * the agent five tools (look, move, say, emote, and a raw command), and
 * delivers what happens around its character as messages prefixed with
 * the channel's name: `[evennia] Ada arrives from the north.`
 *
 * Two kinds of text come from the game. What answers a command the agent
 * just sent is the tool's result. Everything else is something that
 * happened in the room, and arrives as a message of its own.
 *
 * It also carries help for small models (`channels.evennia.aids`, on by
 * default): refusing repeats and floods, ending a turn that has stopped
 * getting anywhere, capping how long one turn's reply can be, requiring a
 * tool call from a model that has slid into describing actions, and
 * saying so when a call was written out as text. guards.ts and request.ts
 * hold the logic; this file holds the wiring.
 *
 * It does not pace a busy room or decide which events are worth a turn;
 * a game that needs those layers them on in its own extension, finding
 * the channel through the same binding this file uses.
 *
 * Main session only: a helper session (daydream, a scheduled run) must
 * not act in the world or take the channel's inbound text away from the
 * session that is actually playing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { markPlannedAbort } from "../../agent/planned-abort";
import { isMainSession } from "../../agent/session-kind";
import { requestStopAfterTurn, setQueuedHandler } from "../../agent/stop-after-turn";
import { getBoundEvenniaChannel } from "../../channels/evennia/binding";
import { placeOf } from "../../channels/place";
import { hideToolProgress } from "../../channels/telegram/binding";
import { getProvenanceTracker } from "../../provenance/binding";
import { sendUserMessageFrom } from "../../provenance/extension";
import { origin } from "../../provenance/tracker";
import { parseFakeToolCalls, registerKnownToolNames } from "../../util/fake-tool-calls";
import {
  EMOTE_PER_MINUTE,
  MOVES_PER_FIVE_MINUTES,
  OUTPUT_RUN_CEILING,
  OutputRunTracker,
  PageGate,
  REFUSALS_BEFORE_STOP,
  REFUSED,
  REPEAT_RECENT,
  REPEAT_WINDOW_MS,
  SAY_PER_MINUTE,
  TOOL_RUN_CEILING,
  ToolRunTracker,
  isRepeatedLine,
  parsePage,
  recordLine,
  toolRunKey,
  withinRollingLimit,
  type RecentLine,
} from "./guards";
import { clampTurnPayload, forceToolChoice } from "./request";

export const EVENNIA_TOOLS = ["mud_look", "mud_move", "mud_say", "mud_emote", "mud_cmd", "mud_wait"] as const;

/** Corrections for a call written as text, in a row, before giving up on it. */
export const MAX_CORRECTIONS_IN_A_ROW = 2;
/** Longest wait a model can ask for. */
export const WAIT_MAX_MINUTES = 180;

/** How many background lines ride along with the next delivery. */
const BACKGROUND_MAX = 5;

/** The part of the system prompt that says what the channel is. */
export function evenniaGuide(channelName: string, account: string): string {
  return [
    `## The game`,
    ``,
    `You are in a text game as the character "${account}". A message that starts with [${channelName}] is not ` +
      `someone writing to you: it is what your character sees and hears there.`,
    ``,
    `- Act with the tools: mud_look, mud_move, mud_say, mud_emote, and mud_cmd for any other game command.`,
    `- Speak only with mud_say. Your plain text reply is not heard in the game.`,
    `- Each tool returns what the game answered. Read it before you act again.`,
    `- Not everything in the room needs an answer. When there is nothing for you to do, call mud_wait: ` +
      `you will be told when something happens.`,
  ].join("\n");
}

/** What the model is told when it wrote a call out instead of making it. */
export function writtenCallCorrection(channelName: string, toolNames: string[]): string {
  const which = toolNames.join(" and ");
  return (
    `[${channelName}] Nothing happened. You wrote ${which} as text instead of calling ` +
    `${toolNames.length === 1 ? "it" : "them"}, so nothing ran and nobody in the game saw anything. ` +
    `To do it, call the tool.`
  );
}

/** One message for the agent out of buffered room lines and background. */
export function composeDelivery(channelName: string, lines: string[], background: string[]): string {
  const body = lines.join("\n");
  if (background.length === 0) return `[${channelName}] ${body}`;
  const bg = background.map((b) => b.replace(/\s+/g, " ").trim()).join(" · ");
  return `[${channelName}] [background: ${bg}]\n${body}`;
}

const LookParams = Type.Object({
  target: Type.Optional(
    Type.String({ description: "What to look at. Omit to look at the room you are in." }),
  ),
});
const MoveParams = Type.Object({
  direction: Type.String({ description: "An exit of the current room, as the room lists it (e.g. north, door)." }),
});
const SayParams = Type.Object({
  message: Type.String({ description: "What your character says aloud to the room." }),
});
const EmoteParams = Type.Object({
  action: Type.String({
    description: "What your character does, in the third person without the name (e.g. 'leans on the railing.').",
  }),
});
const CmdParams = Type.Object({
  command: Type.String({ description: "A game command exactly as a player would type it (e.g. 'get lamp', 'help')." }),
});

const WaitParams = Type.Object({
  minutes: Type.Optional(
    Type.Number({
      description: `Wake up after this many minutes even if nothing happens (1-${WAIT_MAX_MINUTES}). Omit to wait until something does.`,
    }),
  ),
  reason: Type.Optional(Type.String({ description: "What you are waiting for, in a few words." })),
});

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, " ").trim();

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: { sent?: string; error?: string };
}
const result = (text: string, details: ToolResult["details"]): ToolResult => ({
  content: [{ type: "text", text }],
  details,
});

export default function spindleEvenniaExtension(pi: ExtensionAPI): void {
  if (!isMainSession()) return;
  const channel = getBoundEvenniaChannel();
  if (!channel) {
    console.warn("[spindle-evennia] no Evennia channel bound — tools not registered");
    return;
  }
  const name = channel.name;
  const account = channel.getStatus().account;

  // A model that writes a call out as text has it masked before a person
  // sees it; and walking around is not worth a line in Telegram's progress.
  registerKnownToolNames(EVENNIA_TOOLS);
  hideToolProgress(["mud_*"]);

  const aids = channel.getAids();
  const now = (): number => Date.now();

  /** Is the run in flight one this channel opened? The aids apply to those only. */
  const gameRun = (): boolean => getProvenanceTracker()?.currentRun()?.owner?.channel === name;

  // ── ending a turn ─────────────────────────────────────────────────────
  // After the current turn, without cancelling a request in flight. The
  // abort is the fallback for a host without the stop hook, deferred so
  // the tool's own result is recorded first.
  const endTurn = (why: string, ctx: { abort?: () => void } | undefined): void => {
    if (requestStopAfterTurn(why)) return;
    setTimeout(() => {
      if (typeof ctx?.abort === "function") markPlannedAbort(why);
      try {
        ctx?.abort?.();
      } catch (err) {
        console.error("[spindle-evennia] abort threw", err);
      }
    }, 0);
  };

  // ── waiting ───────────────────────────────────────────────────────────
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  const endWait = (): void => {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
    if (channel.getWait()) channel.setWait(null);
  };
  const beginWait = (minutes: number | null, reason: string): void => {
    endWait();
    const since = now();
    const ms = minutes === null ? null : minutes * 60_000;
    channel.setWait({ since, until: ms === null ? Number.MAX_SAFE_INTEGER : since + ms, timed: ms !== null, reason });
    if (ms === null) return;
    waitTimer = setTimeout(() => {
      waitTimer = null;
      channel.setWait(null);
      const unit = minutes === 1 ? "minute has" : "minutes have";
      void sendUserMessageFrom(
        pi,
        `[${name}] ${minutes} ${unit} passed and nothing has happened here.`,
        origin(name, { kind: "system", id: "wait" }, undefined, undefined, placeOf(channel.getLiveness())),
        { deliverAs: "followUp" },
      ).catch((err) => console.warn(`[spindle-evennia] wait expiry not delivered: ${err?.message ?? err}`));
    }, ms);
    waitTimer.unref?.();
  };
  // A turn ended on request leaves anything pi had queued behind it. Keep
  // all of it: it is steered into the turn, which then carries on with
  // what arrived — for a wait, that is the thing it was waiting for.
  setQueuedHandler((queued) => {
    if (queued.length > 0) endWait();
    return queued;
  });

  // ── refusals ──────────────────────────────────────────────────────────
  // A model that keeps being refused and keeps trying is not going to stop
  // by being refused a fourth time.
  let refusalsInARow = 0;
  const refused = (text: string, ctx: { abort?: () => void } | undefined, error: string): ToolResult => {
    refusalsInARow += 1;
    if (refusalsInARow >= REFUSALS_BEFORE_STOP) {
      console.log(`[spindle-evennia] ${refusalsInARow} refusals in a row — ending the turn`);
      endTurn("refusals", ctx);
    }
    return result(text, { error });
  };

  const recentSays: RecentLine[] = [];
  const recentEmotes: RecentLine[] = [];
  const sayTimes: number[] = [];
  const emoteTimes: number[] = [];
  const moveTimes: number[] = [];
  const pages = new PageGate();

  const run = async (line: string): Promise<ToolResult> => {
    const status = channel.getStatus();
    if (!status.connected || !status.loggedIn) {
      return result(`Not connected to ${name} right now. Nothing was sent.`, { error: "not_connected" });
    }
    const reply = await channel.sendAndCapture(line);
    refusalsInARow = 0;
    return result(reply || "(the game sent nothing back)", { sent: line });
  };

  pi.registerTool({
    name: "mud_look",
    label: "Look",
    description: "Look at the room your character is in, or at something in it.",
    promptSnippet: "Look around in the game.",
    parameters: LookParams,
    async execute(_id, params: Static<typeof LookParams>): Promise<ToolResult> {
      const target = oneLine(params.target ?? "");
      return run(target ? `look ${target}` : "look");
    },
  });

  pi.registerTool({
    name: "mud_move",
    label: "Move",
    description: "Leave the room through one of its exits.",
    promptSnippet: "Move through an exit in the game.",
    parameters: MoveParams,
    async execute(_id, params: Static<typeof MoveParams>, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const direction = oneLine(params.direction);
      if (!direction) return refused("Which exit?", ctx, "empty");
      if (aids.guards && !withinRollingLimit(moveTimes, now(), 5 * 60_000, MOVES_PER_FIVE_MINUTES)) {
        return refused(REFUSED.move_rate, ctx, "rate");
      }
      const moved = await run(direction);
      // Where is the character now? Asks the game when it can answer
      // (embodiment_ping); otherwise the room comes from the next look.
      channel.refreshEmbodiment();
      return moved;
    },
  });

  pi.registerTool({
    name: "mud_say",
    label: "Say",
    description: "Say something aloud. Everyone in the room hears it.",
    promptSnippet: "Speak in the game.",
    parameters: SayParams,
    async execute(_id, params: Static<typeof SayParams>, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const message = oneLine(params.message);
      if (!message) return refused("Nothing to say.", ctx, "empty");
      if (aids.guards) {
        if (isRepeatedLine(recentSays, message, now(), REPEAT_WINDOW_MS, REPEAT_RECENT)) {
          return refused(REFUSED.say_duplicate, ctx, "duplicate");
        }
        if (!withinRollingLimit(sayTimes, now(), 60_000, SAY_PER_MINUTE)) return refused(REFUSED.say_rate, ctx, "rate");
        recordLine(recentSays, message, now());
      }
      return run(`say ${message}`);
    },
  });

  pi.registerTool({
    name: "mud_emote",
    label: "Emote",
    description: "Do something visible to the room, described in the third person.",
    promptSnippet: "Act in the game.",
    parameters: EmoteParams,
    async execute(_id, params: Static<typeof EmoteParams>, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const action = oneLine(params.action);
      if (!action) return refused("Nothing to do.", ctx, "empty");
      if (aids.guards) {
        if (isRepeatedLine(recentEmotes, action, now(), REPEAT_WINDOW_MS, REPEAT_RECENT)) {
          return refused(REFUSED.emote_duplicate, ctx, "duplicate");
        }
        if (!withinRollingLimit(emoteTimes, now(), 60_000, EMOTE_PER_MINUTE)) {
          return refused(REFUSED.emote_rate, ctx, "rate");
        }
        recordLine(recentEmotes, action, now());
      }
      return run(`pose ${action}`);
    },
  });

  pi.registerTool({
    name: "mud_cmd",
    label: "Game command",
    description: "Send any other command to the game, as a player would type it.",
    promptSnippet: "Send a raw command to the game.",
    parameters: CmdParams,
    async execute(_id, params: Static<typeof CmdParams>, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const command = oneLine(params.command);
      if (!command) return refused("No command given.", ctx, "empty");
      if (aids.guards) {
        const page = parsePage(command);
        const verdict = page ? pages.check(page, now()) : "ok";
        if (verdict === "duplicate") return refused(REFUSED.page_duplicate, ctx, "duplicate");
        if (verdict === "rate") return refused(REFUSED.page_rate, ctx, "rate");
      }
      const done = await run(command);
      // Any command may have moved the character (enter, teleport, follow).
      channel.refreshEmbodiment();
      return done;
    },
  });

  pi.registerTool({
    name: "mud_wait",
    label: "Wait",
    description:
      "Stop and wait. Use this when there is nothing for you to do right now. " +
      "You will be told as soon as something happens around your character.",
    promptSnippet: "Do nothing until something happens in the game.",
    parameters: WaitParams,
    async execute(_id, params: Static<typeof WaitParams>, _signal, _onUpdate, ctx): Promise<ToolResult> {
      const asked = typeof params.minutes === "number" && Number.isFinite(params.minutes) ? params.minutes : null;
      const minutes = asked === null ? null : Math.min(WAIT_MAX_MINUTES, Math.max(1, Math.round(asked)));
      beginWait(minutes, oneLine(params.reason ?? ""));
      refusalsInARow = 0;
      endTurn("mud_wait", ctx);
      return result(
        minutes === null
          ? "Waiting. You will be told when something happens here."
          : `Waiting. You will be told when something happens here, or in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        { sent: "(wait)" },
      );
    },
  });

  // ── a turn that has stopped getting anywhere ──────────────────────────
  const toolRun = new ToolRunTracker();
  const outputRun = new OutputRunTracker();
  const resetRuns = (): void => {
    toolRun.reset();
    outputRun.reset();
  };
  pi.on("agent_start", async () => {
    resetRuns();
    refusalsInARow = 0;
    // The agent is awake, whatever woke it.
    endWait();
  });
  if (aids.guards) {
    pi.on("tool_execution_start", async (event, ctx) => {
      const ev = event as { toolName?: string; args?: Record<string, unknown> };
      const toolName = ev.toolName ?? "";
      if (!toolName.startsWith("mud_") || toolName === "mud_wait") return;
      const key = toolRunKey(toolName, ev.args);
      const sameKind = key !== null && toolRun.note(key);
      const talking = outputRun.note(toolName, ev.args);
      if (!sameKind && !talking) return;
      console.log(
        sameKind
          ? `[spindle-evennia] ${TOOL_RUN_CEILING} ${key} calls in a row — ending the turn`
          : `[spindle-evennia] ${OUTPUT_RUN_CEILING} things said or done with no reply arriving — ending the turn`,
      );
      endTurn("run-ceiling", ctx as { abort?: () => void } | undefined);
    });
  }

  // ── shaping the request ───────────────────────────────────────────────
  if (aids.turnMaxTokens !== null || aids.forceToolAfterTextTurns !== null) {
    pi.on("before_provider_request", (event) => {
      if (!gameRun()) return undefined;
      const payload = (event as { payload?: unknown }).payload;
      const capped = clampTurnPayload(payload, aids.turnMaxTokens);
      const forced = forceToolChoice(capped ?? payload, aids.forceToolAfterTextTurns);
      return forced ?? capped;
    });
  }

  // ── a call written as text ────────────────────────────────────────────
  // `mud_say("hello")` in a reply is not a call. Nothing ran, but the
  // model's next turn will read its own words as if it had. Say so, a
  // couple of times at most: a model that cannot take the hint twice will
  // not take it a third time, and each correction costs a turn.
  let correctionsInARow = 0;
  pi.on("message_end", async (event) => {
    const message = (event as { message?: { role?: string; content?: unknown } }).message;
    if (message?.role === "user") {
      resetRuns();
      return;
    }
    if (message?.role !== "assistant" || !aids.writtenCallCorrection || !gameRun()) return;
    const parts = Array.isArray(message.content) ? (message.content as Array<{ type?: string; text?: string }>) : [];
    if (parts.some((p) => p?.type === "toolCall")) {
      correctionsInARow = 0;
      return;
    }
    const text = parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join(" ");
    const written = [...new Set(parseFakeToolCalls(text, EVENNIA_TOOLS).map((c) => c.name))];
    if (written.length === 0) return;
    if (correctionsInARow >= MAX_CORRECTIONS_IN_A_ROW) return;
    correctionsInARow += 1;
    void sendUserMessageFrom(pi, writtenCallCorrection(name, written), origin(name, { kind: "system", id: "tool-correction" }), {
      deliverAs: "followUp",
    }).catch((err) => console.warn(`[spindle-evennia] correction not delivered: ${err?.message ?? err}`));
  });

  // ── what happens in the room ──────────────────────────────────────────
  // Lines that arrive close together are one event to the agent, not
  // several turns. Background lines never start the timer: they wait for
  // something that does.
  const windowMs = channel.getCoalesceWindowMs();
  const lines: string[] = [];
  const background: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    timer = null;
    if (lines.length === 0) return;
    endWait();
    const text = composeDelivery(name, lines.splice(0), background.splice(0));
    const place = placeOf(channel.getLiveness());
    void sendUserMessageFrom(pi, text, origin(name, { kind: "system", id: "room" }, undefined, undefined, place), {
      deliverAs: "followUp",
    }).catch((err) => console.warn(`[spindle-evennia] room text not delivered: ${err?.message ?? err}`));
  };

  channel.setUnsolicitedHandler((text, meta) => {
    if (meta?.background) {
      background.push(text);
      if (background.length > BACKGROUND_MAX) background.shift();
      return;
    }
    lines.push(text);
    if (windowMs <= 0) {
      flush();
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, windowMs);
  });

  // The same text every run, so the prompt's cached prefix survives.
  const guide = evenniaGuide(name, account);
  pi.on("before_agent_start", async (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${guide}` }));

  pi.registerCommand("evennia-status", {
    description: "Show the Evennia connection, the account, and the last things seen.",
    handler: async (_args, ctx) => {
      const s = channel.getStatus();
      const l = channel.getLiveness();
      const w = channel.getWait();
      ctx.ui.notify(
        [
          `channel: ${name}`,
          `account: ${s.account}`,
          `url: ${s.wsUrl}`,
          `connected: ${s.connected}`,
          `logged in: ${s.loggedIn}`,
          `room: ${l.room ?? "(unknown)"}`,
          `waiting: ${w ? (w.reason ? `yes — ${w.reason}` : "yes") : "no"}`,
          `recent (${s.recentObservations.length}):`,
          ...s.recentObservations.map((o, i) => `  ${i + 1}. ${o.slice(0, 200)}`),
        ].join("\n"),
        "info",
      );
    },
  });

  console.log(`[spindle-evennia] registered ${EVENNIA_TOOLS.join(" / ")} for ${account} on ${name}`);
}
