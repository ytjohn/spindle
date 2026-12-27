#!/usr/bin/env bun
/**
 * Which lines does an agent keep thinking?
 *
 *   bun scripts/repeated-thoughts.ts <session.jsonl | dir>... [--since 2026-01-31] [--min 5] [--top 20]
 *
 * Counts each line of each thought, so a stock line inside a longer thought
 * shows up too. Use it to find patterns for `thinking_cleanup.drop`.
 */

import { createReadStream, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { thoughtKey } from "../src/thinking/repeats";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args.splice(i, 2)[1];
};
const since = option("since", "");
const min = Number(option("min", "5"));
const top = Number(option("top", "20"));
if (!args.length) {
  console.error("usage: repeated-thoughts.ts <session.jsonl | dir>... [--since DATE] [--min N] [--top N]");
  process.exit(2);
}

const files = args.flatMap((path) =>
  statSync(path).isDirectory()
    ? readdirSync(path).filter((f) => f.endsWith(".jsonl")).map((f) => join(path, f))
    : [path]
);

const lines = new Map<string, { count: number; first: string; last: string; models: Set<string> }>();
let thoughts = 0;

for (const file of files) {
  // Line by line: a long-lived session runs to hundreds of megabytes.
  for await (const raw of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!raw.includes('"thinking"')) continue;
    let entry: any;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    const at = String(entry.timestamp ?? "").slice(0, 10);
    if (entry.message?.role !== "assistant" || at < since) continue;
    for (const block of entry.message.content ?? []) {
      if (block.type !== "thinking" || !block.thinking?.trim()) continue;
      thoughts++;
      for (const key of new Set<string>(block.thinking.split("\n").map(thoughtKey))) {
        if (key.length < 12) continue;
        const seen = lines.get(key) ?? { count: 0, first: at, last: at, models: new Set<string>() };
        seen.count++;
        if (at < seen.first) seen.first = at;
        if (at > seen.last) seen.last = at;
        seen.models.add(entry.message.model ?? "?");
        lines.set(key, seen);
      }
    }
  }
}

console.log(`${thoughts} thoughts in ${files.length} file(s); lines seen ${min}+ times:`);
for (const [key, l] of [...lines].filter(([, l]) => l.count >= min).sort((a, b) => b[1].count - a[1].count).slice(0, top)) {
  console.log(`${String(l.count).padStart(6)}  ${l.first}..${l.last}  [${[...l.models].join(",")}]  ${key.slice(0, 120)}`);
}
