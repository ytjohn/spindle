/**
 * The channel against a real Evennia server. Skipped unless
 * EVENNIA_TEST_URL is set, because it needs a game to talk to:
 *
 *   EVENNIA_TEST_URL=ws://127.0.0.1:4002 \
 *   EVENNIA_TEST_ACCOUNT=somebot EVENNIA_TEST_PASSWORD=... \
 *     bun --bun run vitest run tests/channels/evennia/live.test.ts
 *
 * The account must already exist and puppet a character on login (stock
 * Evennia's default). The test looks, speaks and poses in whatever room
 * that character is in, so point it at a game where that is harmless.
 * docs/evennia.md describes setting up a throwaway one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EvenniaChannel } from "../../../src/channels/evennia/channel";
import { bindEvenniaChannel } from "../../../src/channels/evennia/binding";

const url = process.env.EVENNIA_TEST_URL;
const account = process.env.EVENNIA_TEST_ACCOUNT ?? "";
const password = process.env.EVENNIA_TEST_PASSWORD ?? "";

describe.skipIf(!url)("evennia channel, live", () => {
  let ch: EvenniaChannel;
  const heard: string[] = [];
  const until = async (ok: () => boolean, ms = 8_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    return ok();
  };

  beforeAll(async () => {
    process.env.EVENNIA_LIVE_TEST_PW = password;
    ch = new EvenniaChannel({
      agentDir: process.cwd(),
      config: {
        agent: { id: "live" },
        channels: { evennia: { account, url, password_env: "EVENNIA_LIVE_TEST_PW", action_throttle_ms: 100 } },
      } as never,
    });
    ch.setUnsolicitedHandler((text) => heard.push(text));
    await ch.start({} as never, {} as never);
  });
  afterAll(async () => {
    await ch?.stop();
    bindEvenniaChannel(null);
    delete process.env.EVENNIA_LIVE_TEST_PW;
  });

  it("logs in and is told where it is, in one message", async () => {
    expect(await until(() => ch.getLiveness().logged_in)).toBe(true);
    expect(await until(() => heard.length > 0)).toBe(true);
    expect(heard).toHaveLength(1);
    expect(heard[0].startsWith(`You are now connected to evennia as ${account}. Your surroundings:\n`)).toBe(true);
    expect(heard[0]).not.toMatch(/You become/);
    // The room is known from that look alone; no custom ping was needed.
    const room = ch.getLiveness().room;
    expect(typeof room).toBe("string");
    expect(heard[0]).toContain(room!);
  });

  it("a command's reply is the tool's result, not a room event", async () => {
    const before = heard.length;
    const look = await ch.sendAndCapture("look");
    expect(look.split("\n")[0]).toBe(ch.getLiveness().room);
    expect(await ch.sendAndCapture("say testing, one two")).toBe('You say, "testing, one two"');
    expect(await ch.sendAndCapture("pose checks the time.")).toMatch(/checks the time\.$/);
    await new Promise((r) => setTimeout(r, 500));
    expect(heard.length).toBe(before);
  });

  it("an unknown command comes back as the game's own refusal", async () => {
    expect(await ch.sendAndCapture("frobnicate the widget")).toMatch(/not available/i);
  });
});
