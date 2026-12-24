import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugins, publishApi, resolvePluginModule } from "../../src/plugins/loader";
import * as api from "../../src/api";
import { PLUGIN_API_VERSION } from "../../src/version";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "spindle-plugins-"));
  mkdirSync(join(root, "agent"));
  mkdirSync(join(root, "elsewhere"));
  // No import of spindle anywhere in these: the API is handed in.
  writeFileSync(
    join(root, "elsewhere", "fn-plugin.ts"),
    `export default (api: any) => ({
       name: "fn",
       channels: [{ key: "fn", create: () => ({ name: "fn:" + typeof api.sendUserMessageFrom, start: async () => {}, stop: async () => {} }) }],
     });`,
  );
  writeFileSync(join(root, "agent", "object-plugin.ts"), `export default { channels: [{ key: "obj", create: () => [] }] };`);
  writeFileSync(join(root, "agent", "no-default.ts"), `export const plugin = {};`);
  writeFileSync(join(root, "agent", "throws.ts"), `export default () => { throw new Error("bad setup"); };`);
  writeFileSync(join(root, "agent", "bad-channels.ts"), `export default { channels: "nope" };`);
  writeFileSync(join(root, "agent", "wants-1-0.ts"), `export default { name: "ok", requiresApi: "1.0" };`);
  writeFileSync(join(root, "agent", "wants-1-99.ts"), `export default { name: "newer", requiresApi: "1.99" };`);
  writeFileSync(join(root, "agent", "wants-2-0.ts"), `export default { name: "major", requiresApi: "2.0" };`);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("plugin loader", () => {
  it("resolves ./ and ../ against the agent directory and leaves the rest to the module resolver", () => {
    expect(resolvePluginModule("/a/agent", "./p.ts")).toBe("/a/agent/p.ts");
    expect(resolvePluginModule("/a/agent", "../other/p.ts")).toBe("/a/other/p.ts");
    expect(resolvePluginModule("/a/agent", "/abs/p.ts")).toBe("/abs/p.ts");
    expect(resolvePluginModule("/a/agent", "some-package/plugin")).toBe("some-package/plugin");
  });

  it("loads a plugin outside the repo that never imports spindle: the API is its argument", async () => {
    const agentDir = join(root, "agent");
    const plugins = await loadPlugins(
      agentDir,
      [{ module: "../elsewhere/fn-plugin.ts" }, { module: "./object-plugin.ts" }],
      api,
    );
    expect(plugins.map((p) => p.name)).toEqual(["fn", "./object-plugin.ts"]);
    expect(plugins.map((p) => p.channels!.map((c) => c.key))).toEqual([["fn"], ["obj"]]);
    const made = (await plugins[0].channels![0].create({}, {} as never)) as { name: string };
    expect(made.name).toBe("fn:function");
  });

  it("a plugin that cannot be loaded fails the boot, and says which one", async () => {
    const agentDir = join(root, "agent");
    await expect(loadPlugins(agentDir, [{ module: "./missing.ts" }], api)).rejects.toThrow(
      /Failed to load plugin "\.\/missing\.ts"/,
    );
    await expect(loadPlugins(agentDir, [{ module: "./no-default.ts" }], api)).rejects.toThrow(
      /no default export\. Found exports: plugin/,
    );
    await expect(loadPlugins(agentDir, [{ module: "./throws.ts" }], api)).rejects.toThrow(
      /threw while setting up: bad setup/,
    );
    await expect(loadPlugins(agentDir, [{ module: "./bad-channels.ts" }], api)).rejects.toThrow(
      /channels must be an array/,
    );
  });

  it("checks the plugin API version a plugin asks for, and warns when it asks for none", async () => {
    const agentDir = join(root, "agent");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [ok] = await loadPlugins(agentDir, [{ module: "./wants-1-0.ts" }], api);
    expect(ok.requiresApi).toBe("1.0");
    expect(warn).not.toHaveBeenCalled();
    await expect(loadPlugins(agentDir, [{ module: "./wants-1-99.ts" }], api)).rejects.toThrow(
      new RegExp(`requires plugin API 1\\.99; this spindle offers ${PLUGIN_API_VERSION.replace(".", "\\.")}`),
    );
    await expect(loadPlugins(agentDir, [{ module: "./wants-2-0.ts" }], api)).rejects.toThrow(/requires plugin API 2\.0/);
    await loadPlugins(agentDir, [{ module: "./object-plugin.ts" }], api);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/does not say which plugin API it needs/));
  });

  it("publishes the API where a pi extension with no import path can find it", () => {
    publishApi(api);
    const found = (globalThis as Record<symbol, unknown>)[Symbol.for("@spindle/api")] as typeof api;
    expect(found.deliver).toBe(api.deliver);
    expect(typeof found.getSessionKind).toBe("function");
  });
});
