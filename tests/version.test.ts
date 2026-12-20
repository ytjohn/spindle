import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { apiSatisfies, PLUGIN_API_VERSION, SPINDLE_VERSION } from "../src/version";
import * as api from "../src/api";

describe("version", () => {
  it("SPINDLE_VERSION is package.json's version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
    expect(SPINDLE_VERSION).toBe(pkg.version);
  });

  it("the public API says which spindle and which plugin API it is", () => {
    expect(api.SPINDLE_VERSION).toBe(SPINDLE_VERSION);
    expect(api.PLUGIN_API_VERSION).toBe(PLUGIN_API_VERSION);
    expect(PLUGIN_API_VERSION).toMatch(/^\d+\.\d+$/);
  });

  it("an API serves a plugin with the same major and a minor no higher than its own", () => {
    expect(apiSatisfies("1.0", "1.0")).toBe(true);
    expect(apiSatisfies("1.0", "1.3")).toBe(true);
    expect(apiSatisfies("1.3", "1.3")).toBe(true);
    expect(apiSatisfies("1.4", "1.3")).toBe(false);
    expect(apiSatisfies("2.0", "1.3")).toBe(false);
    expect(apiSatisfies("1.0", "2.0")).toBe(false);
  });

  it("a requirement that is not major.minor never matches", () => {
    for (const bad of ["1", "1.0.0", "^1.0", "", "v1.0"]) expect(apiSatisfies(bad, "1.0")).toBe(false);
  });
});
