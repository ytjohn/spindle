/**
 * `channels.evennia` in agent.yaml: connect the agent to an Evennia game
 * as one of its accounts, over the game's webclient WebSocket.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface EvenniaConfig {
  /** Account name to log in as. Required. */
  account: string;
  /** The game's webclient WebSocket. Default ws://127.0.0.1:4002. */
  url?: string;
  /**
   * Name of the environment variable holding the account's password.
   * Default EVENNIA_PASSWORD. The password is never read from agent.yaml.
   */
  password_env?: string;
  /**
   * A KEY=VALUE file to read that variable from when it is not in the
   * environment. Absolute, or relative to the agent directory.
   */
  env_file?: string;
  /**
   * What this channel is called: its name in logs and agent state, and
   * the prefix on what the agent hears from the game (`[evennia] ...`).
   * Default "evennia". Lowercase letters, digits, - and _.
   */
  name?: string;
  /**
   * How long a tool waits for the game's reply to its command before
   * returning what has arrived, in ms. Default 800.
   */
  capture_window_ms?: number;
  /** Minimum gap between commands sent to the game, in ms. Default 2000. */
  action_throttle_ms?: number;
  /** How many recent lines the status command remembers. Default 10. */
  recent_obs_limit?: number;
  /**
   * Room text arriving within this many ms is delivered to the agent as
   * one message. 0 delivers each line on its own. Default 800.
   */
  coalesce_window_ms?: number;
  /**
   * Values of a text message's `type` option that mark it as background:
   * recorded, never a reason for the agent to take a turn on its own, and
   * handed to it with the next thing that is. Stock Evennia sends no such
   * type; a game that tags its ambient messages lists the tag here.
   */
  background_types?: string[];
  /**
   * Ask the game where the agent's character is, with a `ping` input
   * function the GAME must provide (docs/evennia.md has one to copy).
   * Stock Evennia has none: it answers nothing and logs an error for each
   * call, so this is off by default. With it on, the channel knows the
   * character and room for certain, and reconnects when it finds itself
   * logged in with no character. With it off, the room is read from the
   * game's `look` output.
   */
  embodiment_ping?: boolean;
  /**
   * Help for small models, which get stuck in ways large ones do not.
   * All on by default; `aids: false` turns the lot off. See EvenniaAids.
   */
  aids?: boolean | EvenniaAids;
  /** Give up after this many failed reconnects. 0 means never. Default 0. */
  reconnect_max_retries?: number;
  /** First reconnect delay in ms; doubles each attempt. Default 1000. */
  reconnect_initial_delay_ms?: number;
  /** Longest reconnect delay in ms. Default 60000. */
  reconnect_max_delay_ms?: number;
}

export interface EvenniaAids {
  /**
   * Refuse a repeated line, pose or page, limit how much can be said,
   * done or walked in a short time, and end a turn that calls one tool
   * over and over or talks without anyone answering. Default true.
   */
  guards?: boolean;
  /**
   * Ceiling on output tokens for one game turn; a turn is a line or an
   * action, and a model that has lost the thread writes to the limit.
   * 0 leaves the model's own limit. Default 2048.
   */
  turn_max_tokens?: number;
  /**
   * After this many replies in a row with no tool call — or before the
   * first one — the next reply is required to be a tool call. 0 never
   * requires one. Default 3.
   */
  force_tool_after_text_turns?: number;
  /**
   * When the model writes a tool call out as text (`mud_say("hi")`)
   * instead of calling it, tell it nothing happened. Default true.
   */
  written_call_correction?: boolean;
}

export interface ResolvedEvenniaAids {
  guards: boolean;
  /** null: no cap. */
  turnMaxTokens: number | null;
  /** null: never force. */
  forceToolAfterTextTurns: number | null;
  writtenCallCorrection: boolean;
}

export interface ResolvedEvenniaConfig {
  name: string;
  account: string;
  /** Names the agent goes by in the game: the account, and the agent's display name. */
  displayNames: string[];
  wsUrl: string;
  password: string;
  passwordEnv: string;
  captureWindowMs: number;
  actionThrottleMs: number;
  recentObsLimit: number;
  coalesceWindowMs: number;
  backgroundTypes: string[];
  embodimentPing: boolean;
  aids: ResolvedEvenniaAids;
  reconnectMaxRetries: number;
  reconnectInitialDelayMs: number;
  reconnectMaxDelayMs: number;
}

function readEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  try {
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch (err) {
    console.error(`[evennia] failed reading ${path}:`, err);
  }
  return out;
}

const num = (value: unknown, fallback: number, key: string): number => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`[evennia] channels.evennia.${key} must be a non-negative number`);
  }
  return value;
};

const AIDS_OFF: ResolvedEvenniaAids = {
  guards: false,
  turnMaxTokens: null,
  forceToolAfterTextTurns: null,
  writtenCallCorrection: false,
};

function resolveAids(value: unknown): ResolvedEvenniaAids {
  if (value === false) return { ...AIDS_OFF };
  if (value !== undefined && value !== true && (typeof value !== "object" || value === null || Array.isArray(value))) {
    throw new Error("[evennia] channels.evennia.aids must be true, false, or a set of options");
  }
  const a = (typeof value === "object" && value !== null ? value : {}) as EvenniaAids;
  const whole = (v: unknown, fallback: number, key: string): number | null => {
    if (v === undefined) return fallback;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      throw new Error(`[evennia] channels.evennia.aids.${key} must be a whole number, 0 or more`);
    }
    return v === 0 ? null : v;
  };
  const flag = (v: unknown, key: string): boolean => {
    if (v === undefined) return true;
    if (typeof v !== "boolean") throw new Error(`[evennia] channels.evennia.aids.${key} must be true or false`);
    return v;
  };
  return {
    guards: flag(a.guards, "guards"),
    turnMaxTokens: whole(a.turn_max_tokens, 2048, "turn_max_tokens"),
    forceToolAfterTextTurns: whole(a.force_tool_after_text_turns, 3, "force_tool_after_text_turns"),
    writtenCallCorrection: flag(a.written_call_correction, "written_call_correction"),
  };
}

/**
 * Check `channels.evennia` and fill in defaults. Spindle's own schema does
 * not describe a channel's block, so the channel checks it. Throws on a
 * block it cannot use; a missing password is not checked here but at
 * start(), so a config can be loaded where the secret is not present.
 */
export function resolveEvenniaConfig(
  value: unknown,
  agentName?: string,
  agentDir = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): ResolvedEvenniaConfig {
  if (!value || typeof value !== "object") {
    throw new Error("[evennia] channels.evennia is missing");
  }
  const c = value as EvenniaConfig;
  if (typeof c.account !== "string" || c.account.trim() === "") {
    throw new Error("[evennia] channels.evennia.account is required");
  }
  const name = c.name ?? "evennia";
  if (typeof name !== "string" || !/^[a-z0-9_-]+$/.test(name)) {
    throw new Error("[evennia] channels.evennia.name must be lowercase letters, digits, - or _");
  }
  const types = c.background_types ?? [];
  if (!Array.isArray(types) || types.some((t) => typeof t !== "string")) {
    throw new Error("[evennia] channels.evennia.background_types must be a list of strings");
  }
  const passwordEnv = c.password_env ?? "EVENNIA_PASSWORD";
  const fromFile = c.env_file
    ? readEnvFile(isAbsolute(c.env_file) ? c.env_file : resolve(agentDir, c.env_file))
    : {};
  const account = c.account.trim();
  return {
    name,
    account,
    displayNames: [account, agentName].filter(
      (n, i, all): n is string => typeof n === "string" && n.trim() !== "" && all.indexOf(n) === i,
    ),
    wsUrl: c.url ?? "ws://127.0.0.1:4002",
    password: env[passwordEnv] ?? fromFile[passwordEnv] ?? "",
    passwordEnv,
    captureWindowMs: num(c.capture_window_ms, 800, "capture_window_ms"),
    actionThrottleMs: num(c.action_throttle_ms, 2000, "action_throttle_ms"),
    recentObsLimit: num(c.recent_obs_limit, 10, "recent_obs_limit"),
    coalesceWindowMs: num(c.coalesce_window_ms, 800, "coalesce_window_ms"),
    backgroundTypes: types,
    embodimentPing: c.embodiment_ping === true,
    aids: resolveAids(c.aids),
    reconnectMaxRetries: num(c.reconnect_max_retries, 0, "reconnect_max_retries"),
    reconnectInitialDelayMs: num(c.reconnect_initial_delay_ms, 1000, "reconnect_initial_delay_ms"),
    reconnectMaxDelayMs: num(c.reconnect_max_delay_ms, 60000, "reconnect_max_delay_ms"),
  };
}
