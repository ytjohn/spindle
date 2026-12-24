/**
 * EvenniaChannel — connects the agent to a running Evennia game over the
 * game's webclient WebSocket, logged in as one of its accounts.
 * Configured under `channels.evennia` (see ./config).
 *
 * Lifecycle mirrors TelegramChannel:
 *   1. Constructor (called BEFORE createSpindleSession) resolves the
 *      config and publishes this instance with `bindEvenniaChannel`
 *      (./binding) so the spindle-evennia extension can find it at
 *      register time.
 *   2. start() (called AFTER the session exists) opens the WebSocket and
 *      authenticates with `connect <account> <password>`. It throws if no
 *      password was found (`password_env`, `env_file`) and returns without
 *      waiting for the login. A dropped socket is reconnected with backoff
 *      until stop().
 *   3. stop() sends `quit` and closes the WebSocket.
 *
 * Inbound text routing, once logged in:
 *   - Text whose `type` is listed in `background_types` goes to the
 *     unsolicited handler flagged `background`. It is never captured and
 *     never counts as activity.
 *   - If a tool is currently awaiting a response (sendAndCapture), the
 *     text is captured and returned as the tool result. This is what
 *     lets the agent see the room description on a single mud_look call
 *     rather than chaining blind tool calls hoping for async updates.
 *   - Otherwise the text is unsolicited (someone else spoke, entered,
 *     etc.) and is forwarded to the unsolicited handler, which the
 *     spindle-evennia extension delivers to the agent as a message
 *     prefixed with the channel's name (`[evennia] ...` by default).
 *   - After each login the notice "You are now connected to <channel name>
 *     as <account>." is held for the game's own `look` and carries it.
 *
 * Where the character is: by default the room is read from the first line
 * of the game's `look` output. With `embodiment_ping` on, the channel also
 * asks the game through a `ping` input function the game must provide,
 * and reconnects when it finds itself logged in with no character.
 *
 * Auth uses the same text-style `connect <name> <pw>` a human types at
 * the login screen — no Evennia-side changes required.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../../types";
import type { Channel, SlashCommandInfo } from "../types";
import { bindEvenniaChannel } from "./binding";
import { resolveEvenniaConfig, type ResolvedEvenniaAids, type ResolvedEvenniaConfig } from "./config";
import { decode, encode, stripEvenniaColor } from "./protocol";

/** Extra facts about an unsolicited line. `background`: its Evennia text
 *  type is one of `background_types` — never a reason to wake. */
export interface UnsolicitedMeta {
  background?: boolean;
}

export interface EvenniaChannelOptions {
  agentDir: string;
  config?: AgentConfig;
}

interface PendingCapture {
  collected: string[];
  resolve: (text: string) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The window closed empty and the capture is waiting for a late reply. */
  late: boolean;
  /** Close the capture and resolve with what was collected. */
  finish: () => void;
}

export interface EvenniaStatus {
  account: string;
  wsUrl: string;
  connected: boolean;
  loggedIn: boolean;
  recentObservations: string[];
}

export class EvenniaChannel implements Channel {
  readonly name: string;

  private readonly cfg: ResolvedEvenniaConfig;
  private ws: WebSocket | null = null;
  private loggedIn = false;
  private lastActionAt = 0;
  private pending: PendingCapture | null = null;
  private readonly recentObservations: string[] = [];
  private unsolicitedHandler: ((text: string, meta?: UnsolicitedMeta) => void) | null = null;
  private lastActivityAt = 0;
  private waitState: { since: number; until: number; timed: boolean; reason: string } | null = null;
  // Echoes from the MUD that we want to silently drop, registered
  // either passively (text we captured via sendAndCapture) or
  // proactively (predicted echo registered with suppressEcho just
  // before sending a `pose` or `say`). Each entry has a TTL because
  // the MUD occasionally re-emits a line after the capture window
  // closes (room broadcast lagging behind the player echo).
  //
  // Two match modes:
  //   - `mode: "exact"`  — drop iff inbound === pattern (passive case)
  //   - `mode: "substr"` — drop iff inbound contains pattern (proactive;
  //     tolerant of account/display-name prefix differences and trailing
  //     color/punctuation chars Evennia adds around the action text)
  private echoSuppress: Array<{
    pattern: string;
    mode: "exact" | "substr";
    expiresAt: number;
  }> = [];
  private static readonly ECHO_DEDUP_MS = 2500;
  /**
   * How much longer a capture waits when its window closed with nothing
   * collected. `page` writes a Msg row before Evennia answers; under
   * load its "You paged X with: ..." landed ~820ms after the send, just
   * past an 800ms window, so the tool reported no reply and agents
   * re-sent the page. In ~1300 logged mud_cmd calls page was the only
   * command that ever came back empty, so this costs nothing to commands
   * that answer in time.
   */
  private static readonly CAPTURE_GRACE_MS = 2000;
  /** Once a late reply starts, how long to wait for the rest of it. */
  private static readonly CAPTURE_SETTLE_MS = 250;
  /** True when stop() has been called — suppresses reconnect. */
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private loginTimer: ReturnType<typeof setTimeout> | null = null;

  // --- Embodiment probe (only when `embodiment_ping` is on) ---------
  //
  // The socket being open and the account being authenticated do not mean
  // the agent can act. Agents have sat authenticated with no character
  // attached for over an hour, every command returning "not available",
  // while connected and logged_in were both true and every other health
  // signal said they were fine.
  //
  // Only the server can answer "do I have a character", so ask it. The
  // `ping` inputfunc is not part of stock Evennia: the game has to
  // provide it, which is why the probe is off by default. It returns
  // puppet/room separately from logged_in and is out-of-band: an
  // inputfunc call never reaches a cmdset and is not broadcast to a room,
  // so pinging costs nothing in-world.
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPingNonce: string | null = null;
  private lastPingAt: number | null = null;
  private pingPuppet: string | null = null;
  private pingRoom: string | null = null;
  private pingRoomId: number | null = null;
  /** Room name read from the last typed `look` text; used when there is no ping. */
  private lookRoom: string | null = null;
  /** onLivenessChange listeners. */
  private readonly livenessListeners = new Set<() => void>();
  /** Consecutive pings seen as logged-in-but-unpuppeted. */
  private disembodiedStreak = 0;
  /** Guards against a reconnect storm when re-puppeting keeps failing. */
  private lastHealAt = 0;

  /** How often to ask the server whether we are still embodied. */
  private static readonly PING_INTERVAL_MS = 60_000;
  /** Consecutive bad pings before self-healing. One can race a reconnect. */
  private static readonly DISEMBODIED_THRESHOLD = 2;
  /** Minimum gap between self-heal attempts. */
  private static readonly HEAL_COOLDOWN_MS = 5 * 60_000;
  /** Seconds to wait for logged_in after sending connect before retrying. */
  private static readonly LOGIN_TIMEOUT_MS = 5000;

  // --- Login look -----------------------------------------------------
  //
  // When a character is puppeted the game normally sends the new session
  // a look of its own, tagged {"type": "look"}. Forcing a second one right
  // after logged_in would put the room description in front of the agent
  // twice on every reconnect. So the login notice waits for the server's
  // look and carries it, and "look" is sent only if none arrives in
  // LOGIN_LOOK_WAIT_MS. Carrying it in the notice also makes it the turn's
  // own room context: one message, with the look's line breaks intact,
  // instead of a notice and a separate room event in whatever order they
  // happen to land.
  private loginLook: { timer: ReturnType<typeof setTimeout> } | null = null;
  /** How long to wait for the server's own login look before sending one. */
  private static readonly LOGIN_LOOK_WAIT_MS = 1500;
  /** After a fallback look, how long to wait for its reply before giving up. */
  private static readonly LOGIN_LOOK_FORCED_WAIT_MS = 2000;

  constructor(options: EvenniaChannelOptions) {
    this.cfg = resolveEvenniaConfig(
      options.config?.channels?.evennia,
      options.config?.agent?.name,
      options.agentDir,
    );
    this.name = this.cfg.name;
    // Publish before createSpindleSession runs so the spindle-evennia
    // extension finds this channel at register time. Mirrors telegram.
    bindEvenniaChannel(this);
  }

  // Channel interface ------------------------------------------------

  async start(
    _session: AgentSession,
    _config: AgentConfig,
    _getSlashCommands?: () => SlashCommandInfo[]
  ): Promise<void> {
    if (!this.cfg.password) {
      throw new Error(
        `[evennia] no password for account "${this.cfg.account}": set ${this.cfg.passwordEnv} ` +
          `in the environment, or point channels.evennia.env_file at a file that defines it`,
      );
    }
    this.stopped = false;
    this.reconnectAttempt = 0;
    return this.openConnection();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.loginTimer) {
      clearTimeout(this.loginTimer);
      this.loginTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.cancelLoginLook();
    if (this.ws) {
      try {
        if (this.loggedIn) this.sendText("quit");
      } catch {
        /* ignore */
      }
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
    this.ws = null;
    this.loggedIn = false;
  }

  // Public API used by the spindle-evennia extension ----------------

  setUnsolicitedHandler(fn: ((text: string, meta?: UnsolicitedMeta) => void) | null): void {
    this.unsolicitedHandler = fn;
  }

  /** Timestamp of the last inbound MUD activity (any websocket text). */
  getLastActivityAt(): number {
    return this.lastActivityAt;
  }

  /**
   * A wait the agent has declared, or null. The channel only stores it:
   * it is kept here because the channel is the one object every extension
   * in the process can already reach, so an extension that nudges an idle
   * agent can see the wait and hold the nudge.
   */
  getWait(): { since: number; until: number; timed: boolean; reason: string } | null {
    return this.waitState;
  }

  setWait(state: { since: number; until: number; timed: boolean; reason: string } | null): void {
    this.waitState = state;
  }

  /** True when a sendAndCapture is awaiting its response window. */
  isPending(): boolean {
    return this.pending !== null;
  }

  /**
   * Send a single MUD command and return any text the MUD pushes
   * within `capture_window_ms`. While the window is open, all text
   * events route to the capture instead of the unsolicited handler.
   */
  async sendAndCapture(line: string): Promise<string> {
    await this.throttle();
    // Close any orphaned previous capture defensively.
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.resolve(this.pending.collected.join("\n").trim());
      this.pending = null;
    }
    const result = new Promise<string>((resolve) => {
      const finish = (): void => {
        if (this.pending === capture) this.pending = null;
        // Remember the captured lines so a late re-arrival (e.g.
        // a room broadcast lagging behind the player echo) is
        // recognized and dropped instead of injected as a new
        // unsolicited event.
        const now = Date.now();
        const expiresAt = now + EvenniaChannel.ECHO_DEDUP_MS;
        for (const t of capture.collected) {
          if (t) {
            this.echoSuppress.push({
              pattern: t,
              mode: "exact",
              expiresAt,
            });
          }
        }
        resolve(capture.collected.join("\n").trim());
      };
      const capture: PendingCapture = {
        collected: [],
        resolve,
        late: false,
        finish,
        timer: setTimeout(() => {
          // Nothing back yet: the reply is late, not absent. Keep the
          // capture open (see CAPTURE_GRACE_MS); handleIncoming ends it
          // CAPTURE_SETTLE_MS after the first line arrives.
          if (capture.collected.length === 0 && this.pending === capture) {
            capture.late = true;
            capture.timer = setTimeout(finish, EvenniaChannel.CAPTURE_GRACE_MS);
            return;
          }
          finish();
        }, this.cfg.captureWindowMs),
      };
      this.pending = capture;
    });
    this.sendText(line);
    return result;
  }

  forceLook(): void {
    this.sendText("look");
  }

  /**
   * Pre-register an expected echo pattern, for a caller about to send an
   * emote or say without capturing its reply, so we drop the inbound echo
   * of our own action instead of feeding it back to the agent as a fresh
   * prompt. The name Evennia prefixes to the echo is the character's
   * display name, which can differ from the account name, so the caller
   * passes the body of the action and we substring-match against it.
   *
   * `ttlMs` defaults to ECHO_DEDUP_MS. Falsy patterns are ignored.
   */
  suppressEcho(pattern: string, ttlMs?: number): void {
    if (!pattern) return;
    this.echoSuppress.push({
      pattern,
      mode: "substr",
      expiresAt: Date.now() + (ttlMs ?? EvenniaChannel.ECHO_DEDUP_MS),
    });
  }

  /**
   * Fire-and-forget send, for a caller that wants to push a command to
   * the MUD without capturing the response — the echo flows back
   * through the normal unsolicited path (see suppressEcho). Throttled
   * the same as sendAndCapture to keep flood protection consistent.
   */
  async send(line: string): Promise<void> {
    await this.throttle();
    this.sendText(line);
  }

  /** Which helps for small models are on (channels.evennia.aids). */
  getAids(): ResolvedEvenniaAids {
    return { ...this.cfg.aids };
  }

  getCoalesceWindowMs(): number {
    return this.cfg.coalesceWindowMs;
  }

  getDisplayNames(): string[] {
    return [...this.cfg.displayNames];
  }

  /**
   * Liveness for the agent's state file. `connected` is the socket;
   * `logged_in` is the account. The handshake can succeed and `logged_in`
   * never arrive, so the two are reported separately and a reader must
   * not infer one from the other. Neither says the character can act:
   * that is `puppet`, known only when `embodiment_ping` is on.
   */
  getLiveness(): {
    connected: boolean;
    logged_in: boolean;
    last_activity_at: string | null;
    puppet: string | null;
    room: string | null;
    room_id: number | null;
    last_ping_at: string | null;
  } {
    return {
      connected: this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      logged_in: this.loggedIn,
      last_activity_at: this.lastActivityAt
        ? new Date(this.lastActivityAt).toISOString()
        : null,
      // The character, straight from the server's pong. null puppet WITH a
      // last_ping_at is the failure; null with no last_ping_at just means
      // we have not asked yet, or never ask (`embodiment_ping` off).
      puppet: this.pingPuppet,
      // With the ping, the game's own word. Without it, the first line of
      // the last `look` the game sent.
      room: this.cfg.embodimentPing ? this.pingRoom : this.lookRoom,
      room_id: this.pingRoomId,
      last_ping_at: this.lastPingAt
        ? new Date(this.lastPingAt).toISOString()
        : null,
    };
  }

  /**
   * Called when puppet, room or the socket changes, so a listener that
   * shows where the character is can follow it the moment the game says
   * it moved. Not called on unchanged pongs. Without the ping, a `look`
   * that names a different room is what counts as a room change.
   */
  onLivenessChange(listener: () => void): () => void {
    this.livenessListeners.add(listener);
    return () => {
      this.livenessListeners.delete(listener);
    };
  }

  /**
   * Ask the server where the character is now instead of waiting up to
   * PING_INTERVAL_MS for the next ping. Called after a move (mud_move,
   * mud_cmd) so getLiveness().room — and through onLivenessChange any
   * listener — follows it. Does nothing unless `embodiment_ping` is on;
   * the room then comes from the next `look` instead. Out of band like
   * every ping: nothing in-world sees it. A ping already in flight is
   * superseded; its pong is dropped by the nonce check, which is right,
   * since it may describe the room the character just left.
   */
  refreshEmbodiment(): void {
    if (this.cfg.embodimentPing) this.sendPing();
  }

  private notifyLiveness(): void {
    for (const l of [...this.livenessListeners]) {
      try {
        l();
      } catch (err) {
        console.warn("[evennia] liveness listener threw:", err);
      }
    }
  }

  getStatus(): EvenniaStatus {
    return {
      account: this.cfg.account,
      wsUrl: this.cfg.wsUrl,
      connected: this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      loggedIn: this.loggedIn,
      recentObservations: [...this.recentObservations],
    };
  }

  // Internals --------------------------------------------------------

  private async throttle(): Promise<void> {
    const now = Date.now();
    const wait = Math.max(0, this.cfg.actionThrottleMs - (now - this.lastActionAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastActionAt = Date.now();
  }

  /** Send an out-of-band inputfunc call. No-op if the socket is not open. */
  private sendOob(func: string, args: unknown[], kwargs: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encode(func, args, kwargs));
  }

  /**
   * Ask the server what it thinks we are. The reply is handled in
   * handleIncoming's "pong" branch. Callers check `embodiment_ping`.
   */
  private sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const nonce = `agent-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    this.pendingPingNonce = nonce;
    this.sendOob("ping", [], { nonce });
  }

  private startPinging(): void {
    if (!this.cfg.embodimentPing) return;
    if (this.pingTimer) return;
    this.pingTimer = setInterval(
      () => this.sendPing(),
      EvenniaChannel.PING_INTERVAL_MS,
    );
    // Ask once immediately so the first answer does not wait a full cycle.
    setTimeout(() => this.sendPing(), 2_000);
  }

  /**
   * Authenticated but disembodied. Drop the socket; the existing close
   * handler schedules a reconnect, and a fresh login re-runs Evennia's
   * auto-puppet. In practice, restarting an agent in this state restored
   * its character within 20-30s.
   *
   * Deliberately does NOT assume it worked. The next ping re-checks, and
   * a cooldown stops this becoming a reconnect storm if re-puppeting is
   * failing for a reason a reconnect cannot fix — which has happened
   * before ("12 logins, 0 puppets").
   */
  private healDisembodied(): void {
    const now = Date.now();
    if (now - this.lastHealAt < EvenniaChannel.HEAL_COOLDOWN_MS) {
      console.warn(
        "[evennia] still disembodied but within heal cooldown — not reconnecting again",
      );
      return;
    }
    this.lastHealAt = now;
    console.error(
      `[evennia] DISEMBODIED: logged in as ${this.cfg.account} with no character ` +
        `(${this.disembodiedStreak} consecutive pings) — reconnecting to re-puppet`,
    );
    try {
      this.ws?.close();
    } catch {
      /* close handler schedules the reconnect */
    }
  }

  private sendText(line: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn(`[evennia] dropping outbound (ws not open): ${line.slice(0, 80)}`);
      return;
    }
    this.ws.send(encode("text", [line]));
  }

  private openConnection(): Promise<void> {
    console.log(
      `[evennia] connecting to ${this.cfg.wsUrl} as ${this.cfg.account}` +
        (this.reconnectAttempt > 0
          ? ` (attempt ${this.reconnectAttempt})`
          : ""),
    );
    this.ws = new WebSocket(this.cfg.wsUrl);

    this.ws.addEventListener("open", () => {
      console.log("[evennia] ws open, sending connect");
      // Evennia's `connect` splits on spaces unless the name is quoted.
      const account = /\s/.test(this.cfg.account) ? `"${this.cfg.account}"` : this.cfg.account;
      this.sendText(`connect ${account} ${this.cfg.password}`);
      // If logged_in doesn't arrive within LOGIN_TIMEOUT_MS, Evennia
      // likely clamped us (too many simultaneous connects). Close and
      // let scheduleReconnect retry with backoff+jitter to spread out.
      this.loginTimer = setTimeout(() => {
        this.loginTimer = null;
        if (!this.loggedIn && this.ws) {
          console.warn("[evennia] login timeout — closing to retry");
          this.ws.close();
        }
      }, EvenniaChannel.LOGIN_TIMEOUT_MS);
    });

    this.ws.addEventListener("message", (ev: MessageEvent) => {
      this.handleIncoming(String(ev.data));
    });

    this.ws.addEventListener("close", () => {
      console.warn("[evennia] ws closed");
      this.loggedIn = false;
      // Stop asserting a character and room we can no longer observe.
      // Leaving the last known puppet here would report a character as
      // attached while the socket is down.
      this.pingPuppet = null;
      this.pingRoom = null;
      this.pingRoomId = null;
      this.lookRoom = null;
      this.pendingPingNonce = null;
      this.notifyLiveness();
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.loginTimer) {
        clearTimeout(this.loginTimer);
        this.loginTimer = null;
      }
      // No longer connected: a held login notice would now be false.
      this.cancelLoginLook();
      this.drainPending();
      this.scheduleReconnect();
    });

    this.ws.addEventListener("error", (err) => {
      console.error("[evennia] ws error:", err);
      // `error` is always followed by `close`, so reconnect happens there.
    });

    // Resolve immediately — channel.start should not block until login.
    // The login transition is observable via getStatus().loggedIn.
    return Promise.resolve();
  }

  /**
   * Drain any in-flight sendAndCapture promise so callers don't hang
   * forever when the connection drops mid-capture.
   */
  private drainPending(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    const text = this.pending.collected.join("\n").trim();
    this.pending.resolve(
      text || "[evennia] connection lost — response truncated",
    );
    this.pending = null;
  }

  /**
   * Schedule a reconnect with exponential backoff + random jitter.
   *
   * Jitter (±25%) prevents the thundering-herd problem when many agents
   * on one game restart simultaneously, or when Evennia restarts and
   * they all notice the close at the same instant.
   */
  private scheduleReconnect(): void {
    if (this.stopped) return;

    const max = this.cfg.reconnectMaxRetries;
    if (max > 0 && this.reconnectAttempt >= max) {
      console.error(
        `[evennia] giving up after ${this.reconnectAttempt} reconnect attempts`,
      );
      return;
    }

    this.reconnectAttempt++;
    const base = Math.min(
      this.cfg.reconnectInitialDelayMs * Math.pow(2, this.reconnectAttempt - 1),
      this.cfg.reconnectMaxDelayMs,
    );
    // ±25% jitter
    const jitter = base * (0.75 + Math.random() * 0.5);
    const delay = Math.round(jitter);

    console.log(
      `[evennia] reconnecting in ${delay}ms (attempt ${this.reconnectAttempt}` +
        `${max > 0 ? `/${max}` : ""})`,
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection();
    }, delay);
  }

  /**
   * Record what the server says we are. A `pong` only arrives when the
   * game has the `ping` inputfunc and `embodiment_ping` is on.
   *
   * The payload is a JSON *string* inside args[0]: Evennia's AMP bridge
   * mangles dicts, so the inputfunc encodes it.
   *
   * A nonce mismatch is treated as no answer at all. Accepting a stale
   * pong would mean reporting the character and room from some earlier
   * moment as if they were current — a cached verdict that lies, which is
   * the whole failure mode this probe exists to catch.
   */
  private handlePong(args: unknown[]): void {
    const raw = Array.isArray(args) ? args[0] : undefined;
    let payload: Record<string, unknown> | undefined;
    try {
      payload = typeof raw === "string" ? JSON.parse(raw) : undefined;
    } catch {
      payload = undefined;
    }
    if (!payload) return;
    if (this.pendingPingNonce && payload.nonce !== this.pendingPingNonce) {
      console.warn("[evennia] stale pong ignored (nonce mismatch)");
      return;
    }
    this.pendingPingNonce = null;
    this.lastPingAt = Date.now();

    const puppet = typeof payload.puppet === "string" ? payload.puppet : null;
    const before = [this.pingPuppet, this.pingRoom, this.pingRoomId];
    this.pingPuppet = puppet;
    this.pingRoom = typeof payload.room === "string" ? payload.room : null;
    this.pingRoomId =
      typeof payload.room_id === "number" ? payload.room_id : null;
    if (
      before[0] !== this.pingPuppet ||
      before[1] !== this.pingRoom ||
      before[2] !== this.pingRoomId
    ) {
      this.notifyLiveness();
    }

    // Trust the server's own view of the session over our local flag.
    const serverLoggedIn = payload.logged_in === true;

    if (serverLoggedIn && !puppet) {
      this.disembodiedStreak++;
      if (this.disembodiedStreak >= EvenniaChannel.DISEMBODIED_THRESHOLD) {
        this.healDisembodied();
      } else {
        console.warn(
          "[evennia] ping: logged in but no character — rechecking before acting",
        );
      }
      return;
    }

    if (this.disembodiedStreak > 0 && puppet) {
      console.log(
        `[evennia] embodiment restored: puppeting ${puppet}` +
          (this.pingRoom ? ` in ${this.pingRoom}` : ""),
      );
    }
    this.disembodiedStreak = 0;
  }

  private handleIncoming(raw: string): void {
    const env = decode(raw);
    if (!env) {
      console.warn(`[evennia] non-JSON frame: ${raw.slice(0, 200)}`);
      return;
    }
    const [cmd, args] = env;

    if (cmd === "logged_in") {
      this.loggedIn = true;
      this.reconnectAttempt = 0; // reset only on successful auth
      if (this.loginTimer) {
        clearTimeout(this.loginTimer);
        this.loginTimer = null;
      }
      console.log("[evennia] logged in");
      this.notifyLiveness();
      // The login notice waits for the server's login look and carries
      // it (see loginLook); "look" is sent only if none arrives.
      this.awaitLoginLook();
      // Does nothing unless `embodiment_ping` is on.
      this.startPinging();
      return;
    }

    if (cmd === "pong") {
      this.handlePong(args);
      return;
    }

    if (cmd === "prompt") {
      // Login prompt / paging — quiet by default.
      return;
    }

    if (cmd === "text") {
      const raw0 = String((args[0] ?? "")).trim();
      if (!raw0) return;
      const clean = stripEvenniaColor(raw0);
      const kind = (env[2] as Record<string, unknown> | undefined)?.type;
      if (!this.loggedIn) {
        // Pre-login MOTD / banner. Log for visibility but don't surface.
        console.log(`[evennia] (pre-login) ${clean.slice(0, 200)}`);
        return;
      }
      // Every look-typed text names the room; remember it (noteLookRoom).
      if (kind === "look") this.noteLookRoom(clean);
      // LOGIN LOOK: the first look-typed text after logged_in rides in the
      // login notice instead of arriving as an event of its own.
      // If a tool is capturing (a mud_look in flight across a reconnect), the
      // look is that tool's reply: the notice goes alone and the text takes
      // the normal path below.
      //
      // Evennia announces the puppet ("You become <name>.") between
      // logged_in and the login look. The notice already says who the
      // agent is connected as, so that line is dropped while waiting.
      if (this.loginLook && !this.pending && /^You become \S.*\.$/.test(clean.trim())) return;
      if (this.loginLook && kind === "look") {
        if (!this.pending) {
          this.lastActivityAt = Date.now();
          this.recordObservation(clean);
          this.finishLoginLook(clean);
          return;
        }
        this.finishLoginLook(null);
      }
      // BACKGROUND: text whose `type` is listed in `background_types` — a
      // game's scenery lines and world events, if the game tags them.
      // It is not activity: it must not reset the idle clock, must not be
      // read as a tool's reply, and the extension holds it for the
      // [background: …] part of the next delivery without waking anyone.
      // Treated as ordinary text, periodic scenery reads as varied room
      // activity and wakes every waiting agent each time it fires.
      if (typeof kind === "string" && this.cfg.backgroundTypes.includes(kind)) {
        this.recordObservation(clean);
        if (this.unsolicitedHandler) {
          try {
            this.unsolicitedHandler(clean, { background: true });
          } catch (err) {
            console.error("[evennia] unsolicited handler threw:", err);
          }
        }
        return;
      }
      // Any other MUD text counts as activity for idle purposes,
      // including the agent's own actions echoed back by the server.
      this.lastActivityAt = Date.now();
      this.recordObservation(clean);
      if (this.pending) {
        this.pending.collected.push(clean);
        if (this.pending.late) {
          // A late reply has started; take the rest of its burst, then end.
          clearTimeout(this.pending.timer);
          this.pending.timer = setTimeout(
            this.pending.finish,
            EvenniaChannel.CAPTURE_SETTLE_MS,
          );
        }
        return;
      }
      this.deliverUnsolicited(clean);
      return;
    }

    // Other OOB envelopes — log only.
    console.log(`[evennia] oob: ${cmd}`, args);
  }

  /**
   * A `look` begins with the room's name; that is the room. It is what
   * getLiveness() reports, and the only change worth notifying, when
   * `embodiment_ping` is off; with it on, the pong's room is used.
   */
  private noteLookRoom(look: string): void {
    const first = look.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? null;
    if (first === this.lookRoom) return;
    this.lookRoom = first;
    if (!this.cfg.embodimentPing) this.notifyLiveness();
  }

  private embodimentNotice(): string {
    return `You are now connected to ${this.name} as ${this.cfg.account}.`;
  }

  /** logged_in: hold the notice for the server's look; force one if late. */
  private awaitLoginLook(): void {
    this.cancelLoginLook();
    const state = {
      timer: setTimeout(() => {
        if (this.loginLook !== state) return;
        console.log(
          `[evennia] no login look within ${EvenniaChannel.LOGIN_LOOK_WAIT_MS}ms — sending look`,
        );
        this.sendText("look");
        state.timer = setTimeout(() => {
          if (this.loginLook === state) this.finishLoginLook(null);
        }, EvenniaChannel.LOGIN_LOOK_FORCED_WAIT_MS);
      }, EvenniaChannel.LOGIN_LOOK_WAIT_MS),
    };
    this.loginLook = state;
  }

  /**
   * Deliver the held login notice, with the login look when there is
   * one. One message, beginning "You are now connected to", sent as
   * ordinary unsolicited text (never flagged background), so it reaches
   * the agent as a turn and the look keeps its line breaks.
   */
  private finishLoginLook(look: string | null): void {
    if (!this.loginLook) return;
    clearTimeout(this.loginLook.timer);
    this.loginLook = null;
    // No look: we gave up waiting, or a tool took it. No promise of one —
    // a forced look still on its way arrives as an ordinary event.
    this.deliverUnsolicited(
      look
        ? `${this.embodimentNotice()} Your surroundings:\n${look}`
        : this.embodimentNotice(),
    );
  }

  /** Drop a held notice without delivering it (socket closed, stop()). */
  private cancelLoginLook(): void {
    if (!this.loginLook) return;
    clearTimeout(this.loginLook.timer);
    this.loginLook = null;
  }

  private deliverUnsolicited(text: string): void {
    // Drop echoes of our own actions so the agent doesn't get its own
    // emote/say back as a fresh room event and loop on it. Two sources
    // of suppress patterns:
    //   - passive: lines just captured by sendAndCapture (exact match,
    //     covers room-broadcast late re-arrivals)
    //   - proactive: patterns registered with suppressEcho before sending
    //     (substring match, tolerates account/display-name prefix
    //     variation and trailing color/punctuation)
    const now = Date.now();
    this.echoSuppress = this.echoSuppress.filter((r) => r.expiresAt > now);
    const matchIdx = this.echoSuppress.findIndex((r) =>
      r.mode === "exact" ? r.pattern === text : text.includes(r.pattern),
    );
    if (matchIdx !== -1) {
      const match = this.echoSuppress[matchIdx];
      // Consume the match so a *third* identical line still gets through
      // (rare; covers the case of two real, distinct events with the
      // same wording — at least the second one will land).
      this.echoSuppress.splice(matchIdx, 1);
      console.log(
        `[evennia] dropped own-echo (${match.mode}): ${text.slice(0, 80)}`,
      );
      return;
    }
    if (this.unsolicitedHandler) {
      try {
        this.unsolicitedHandler(text);
      } catch (err) {
        console.error("[evennia] unsolicited handler threw:", err);
      }
    } else {
      // Extension not yet attached or detached — log only.
      console.log(`[evennia] (no handler) ${text.slice(0, 200)}`);
    }
  }

  private recordObservation(text: string): void {
    this.recentObservations.push(text);
    while (this.recentObservations.length > this.cfg.recentObsLimit) {
      this.recentObservations.shift();
    }
  }

}

