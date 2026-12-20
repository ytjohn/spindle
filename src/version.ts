/**
 * Which spindle this is, and which plugin API it offers.
 *
 * SPINDLE_VERSION is package.json's version, read at load time so there is
 * one place to change it. A release is a git tag `v<version>` on a commit
 * whose package.json says that version.
 *
 * PLUGIN_API_VERSION is "major.minor" and moves on its own, only when
 * src/api.ts or the plugin contract (plugins/loader.ts) changes:
 *   - minor: something was added; a plugin written for an older minor
 *     still works.
 *   - major: something a plugin may use changed or went away.
 * A plugin names the API version it was written against
 * (SpindlePlugin.requiresApi) and is refused by a spindle that cannot
 * offer it. See apiSatisfies.
 */

import { readFileSync } from "node:fs";

export const SPINDLE_VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version: string }
).version;

export const PLUGIN_API_VERSION = "1.0";

function parse(v: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Whether an API at version `offered` can serve a plugin that requires
 * `required`: same major, and a minor at least as high. A `required` that
 * is not "major.minor" never matches, so a typo fails loudly at boot.
 */
export function apiSatisfies(required: string, offered: string = PLUGIN_API_VERSION): boolean {
  const r = parse(required);
  const o = parse(offered);
  if (!r || !o) return false;
  return r[0] === o[0] && o[1] >= r[1];
}
