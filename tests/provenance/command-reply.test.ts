import { describe, expect, it } from "vitest";
import {
  registerCommandReply,
  replyThroughDefaultUi,
  replyToCommand,
} from "../../src/provenance/command-reply";
import { ProvenanceTracker, origin } from "../../src/provenance/tracker";

/** A session whose prompt() runs `command` the way pi runs an extension command. */
function trackerRunning(command: () => unknown): ProvenanceTracker {
  return new ProvenanceTracker({
    isStreaming: false,
    subscribe: () => () => {},
    prompt: async () => {
      await command();
    },
  } as any);
}

describe("command replies", () => {
  it("go to the channel the command came from", async () => {
    const got: string[] = [];
    const off = registerCommandReply("den", (message, type) => got.push(`${type} ${message}`));
    const claimed: boolean[] = [];
    await trackerRunning(async () => {
      await Promise.resolve();
      claimed.push(replyToCommand("sandbox on"));
    }).dispatch("/sandbox", origin("den", { kind: "human" }));
    off();
    expect(claimed).toEqual([true]);
    expect(got).toEqual(["info sandbox on"]);
  });

  it("are left to the caller outside a command, for another channel, and after the handler returns", async () => {
    const got: string[] = [];
    const off = registerCommandReply("den", (message) => got.push(message));
    expect(replyToCommand("at boot")).toBe(false);

    const claimed: boolean[] = [];
    await trackerRunning(() => claimed.push(replyToCommand("x"))).dispatch("/s", origin("telegram", { kind: "human" }));
    await trackerRunning(() => claimed.push(replyToCommand("x"))).dispatch("not a command", origin("den", { kind: "human" }));
    let later: Promise<boolean> | undefined;
    await trackerRunning(() => {
      later = new Promise((resolve) => setTimeout(() => resolve(replyToCommand("late")), 5));
    }).dispatch("/s", origin("den", { kind: "human" }));
    off();
    expect(claimed).toEqual([false, false]);
    expect(await later).toBe(false);
    expect(got).toEqual([]);
  });

  it("reach the channel on an agent with no UI context, without claiming to have one", async () => {
    const ui = { notify: (_message: string) => {} };
    const runner = { hasUI: () => false, getUIContext: () => ui };
    replyThroughDefaultUi({ extensionRunner: runner });
    const got: string[] = [];
    const off = registerCommandReply("den", (message) => got.push(message));
    await trackerRunning(() => runner.getUIContext().notify("status")).dispatch("/s", origin("den", { kind: "human" }));
    off();
    expect(got).toEqual(["status"]);
    expect(runner.getUIContext()).toBe(ui);
  });
});
