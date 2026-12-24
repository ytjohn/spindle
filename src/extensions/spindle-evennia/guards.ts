/**
 * Guards against the ways a small model gets stuck in a game.
 *
 * A capable model reads "you just said that" and stops. A small one, left
 * alone in a room with another small one, will say the same line every
 * few seconds, call the same tool twenty times waiting for a different
 * answer, or page someone until they log off. None of that is malice and
 * none of it stops on its own, so the extension refuses the repeat and
 * tells the model plainly what happened.
 *
 * Everything here is pure: state in, verdict out. The extension owns the
 * clocks and the wiring.
 */

/** Speech with case, punctuation and spacing removed, for comparing lines. */
export const normalizeLine = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();

export interface RecentLine {
  text: string;
  at: number;
}

/**
 * Is `text` one of the last `recentN` lines said within `windowMs`?
 *
 * Comparing against the last few rather than only the last one catches
 * the alternating pair — "Just here." / "Still good." / "Just here." —
 * which a last-line check passes forever. Drops entries older than the
 * window as it goes.
 */
export function isRepeatedLine(
  recent: RecentLine[],
  text: string,
  now: number,
  windowMs: number,
  recentN: number,
): boolean {
  const cutoff = now - windowMs;
  while (recent.length > 0 && recent[0].at < cutoff) recent.shift();
  const norm = normalizeLine(text);
  if (!norm) return false;
  return recent.slice(-recentN).some((e) => e.text === norm);
}

export function recordLine(recent: RecentLine[], text: string, now: number): void {
  recent.push({ text: normalizeLine(text), at: now });
}

/**
 * True while fewer than `max` calls were made in the last `windowMs`,
 * and counts this one. False, counting nothing, once the limit is hit.
 */
export function withinRollingLimit(times: number[], now: number, windowMs: number, max: number): boolean {
  const cutoff = now - windowMs;
  while (times.length > 0 && times[0] < cutoff) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}

export interface Page {
  /** Recipients, lowercased and sorted, or "(last)" for a reply with no name. */
  to: string;
  message: string;
}

/** A private message sent through a raw command: `page <who> = <text>`, `tell`, `pm`. */
export function parsePage(cmd: string): Page | null {
  const m = cmd.trim().match(/^(?:page|tell|pm)(?:\/\S+)?\s+(.+)$/i);
  if (!m) return null;
  const body = m[1]!;
  const eq = body.indexOf("=");
  if (eq < 0) return { to: "(last)", message: body.trim() };
  const to = body
    .slice(0, eq)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(",");
  return { to: to || "(last)", message: body.slice(eq + 1).trim() };
}

export const PAGE_DEDUP_WINDOW_MS = 10 * 60_000;
export const PAGE_DEDUP_RECENT = 5;
export const PAGE_RATE_WINDOW_MS = 60_000;
export const PAGE_PER_WINDOW = 3;

/**
 * Pages are judged per recipient. A page is private, so nobody else in
 * the room is there to break the rhythm, and two agents paging each other
 * can go on indefinitely; the window is longer than for speech for that
 * reason.
 */
export class PageGate {
  private recent = new Map<string, RecentLine[]>();
  private times = new Map<string, number[]>();

  check(page: Page, now: number): "ok" | "duplicate" | "rate" {
    const lines = this.recent.get(page.to) ?? [];
    this.recent.set(page.to, lines);
    if (isRepeatedLine(lines, page.message, now, PAGE_DEDUP_WINDOW_MS, PAGE_DEDUP_RECENT)) return "duplicate";
    const times = this.times.get(page.to) ?? [];
    this.times.set(page.to, times);
    if (!withinRollingLimit(times, now, PAGE_RATE_WINDOW_MS, PAGE_PER_WINDOW)) return "rate";
    recordLine(lines, page.message, now);
    return "ok";
  }
}

/** This many calls of one kind in a row, with nothing else between, ends the turn. */
export const TOOL_RUN_CEILING = 20;

/**
 * What "the same call" means for counting a run. A raw command is keyed
 * by its verb, so `look`, `look north`, `look sign` are one kind while
 * `get lamp` breaks the run.
 */
export function toolRunKey(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!toolName.startsWith("mud_")) return null;
  if (toolName === "mud_cmd") {
    const verb = String(args?.command ?? "").trim().split(/\s+/, 1)[0]!.toLowerCase();
    return `mud_cmd:${verb}`;
  }
  return toolName;
}

/** Counts consecutive calls of one kind. `note()` is true exactly once, at the ceiling. */
export class ToolRunTracker {
  key: string | null = null;
  count = 0;

  note(key: string): boolean {
    if (key === this.key) this.count += 1;
    else {
      this.key = key;
      this.count = 1;
    }
    return this.count === TOOL_RUN_CEILING;
  }

  reset(): void {
    this.key = null;
    this.count = 0;
  }
}

/** This many things said or done in one turn, with no reply arriving, ends the turn. */
export const OUTPUT_RUN_CEILING = 12;
const OUTPUT_VERBS = new Set(["page", "tell", "pm", "say", "pose", "emote", "whisper"]);

/** Is this call something other people see or hear? */
export function isOutputCall(toolName: string, args: Record<string, unknown> | undefined): boolean {
  if (toolName === "mud_say" || toolName === "mud_emote") return true;
  if (toolName !== "mud_cmd") return false;
  const verb = String(args?.command ?? "").trim().split(/\s+/, 1)[0]!.toLowerCase();
  return OUTPUT_VERBS.has(verb);
}

/**
 * Counts output across a whole turn, whatever is interleaved. Talking
 * without listening does not show up as a run of one tool — say, look,
 * pose, say — so it gets its own count.
 */
export class OutputRunTracker {
  count = 0;

  note(toolName: string, args: Record<string, unknown> | undefined): boolean {
    if (!isOutputCall(toolName, args)) return false;
    this.count += 1;
    return this.count === OUTPUT_RUN_CEILING;
  }

  reset(): void {
    this.count = 0;
  }
}

/**
 * What the model is told when something is refused. Each says that
 * nothing happened and what to do instead; a refusal that reads like a
 * result gets narrated as if it had worked.
 */
export const REFUSED = {
  say_rate: "(not said: you've said a lot in the last minute. Wait for a reply.)",
  say_duplicate: "(not said: you just said that. Wait for a reply.)",
  emote_rate: "(not done: you've done a lot in the last minute. Wait.)",
  emote_duplicate: "(not done: you just did that. Wait.)",
  move_rate: "(you stay where you are: you've walked a lot in the last few minutes.)",
  page_rate: "(not sent: you've paged them several times in the last minute. Wait for a reply.)",
  page_duplicate: "(not sent: you already sent them that. Wait for a reply.)",
} as const;

export const SAY_PER_MINUTE = 6;
export const EMOTE_PER_MINUTE = 10;
export const MOVES_PER_FIVE_MINUTES = 40;
export const REPEAT_WINDOW_MS = 60_000;
export const REPEAT_RECENT = 3;
/** Refusals in a row, with nothing accepted between, before the turn is ended. */
export const REFUSALS_BEFORE_STOP = 3;
