import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import wranglerText from "../wrangler.jsonc?raw";
import { mirroredVars, poolOptions } from "./pool-options";

// The test pool does not read wrangler.jsonc: reading it would also load .dev.vars into the test
// Worker. test/pool-options.ts repeats the settings the tests need instead. These tests fail when
// the two drift apart, so the tests never run under settings the deployed Worker does not have.

type WranglerConfig = {
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  assets: { directory: string; binding: string; run_worker_first: boolean };
  kv_namespaces: { binding: string }[];
  vars: Record<string, string>;
};

// JSON with comments. Comment markers inside strings are kept. A trailing comma is not handled:
// it makes these tests fail loudly, which is better than guessing.
function parseJsonc(text: string): unknown {
  let json = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      json += text.slice(start, ++i);
    } else if (text.startsWith("//", i)) {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      json += text[i++];
    }
  }
  return JSON.parse(json);
}

const wrangler = parseJsonc(wranglerText) as WranglerConfig;
const pool = poolOptions.miniflare;
const sorted = (names: readonly string[]) => [...names].sort();

describe("the test pool's settings match wrangler.jsonc", () => {
  it("runs the same entry file", () => {
    expect(poolOptions.main.replace(/^\.\//, "")).toBe(wrangler.main.replace(/^\.\//, ""));
  });

  it("uses the same compatibility date", () => {
    expect(pool.compatibilityDate).toBe(wrangler.compatibility_date);
  });

  it("uses the same compatibility flags", () => {
    expect(sorted(pool.compatibilityFlags)).toEqual(sorted(wrangler.compatibility_flags ?? []));
  });

  it("binds the same KV namespaces", () => {
    expect(sorted(pool.kvNamespaces)).toEqual(sorted(wrangler.kv_namespaces.map((kv) => kv.binding)));
  });

  it("serves the same assets folder under the same binding, behind the Worker", () => {
    expect(pool.assets).toEqual(wrangler.assets);
  });

  it("sets the same vars by name", () => {
    // Names only: USE_FAKES is "true" in tests on purpose.
    expect(sorted(Object.keys(mirroredVars))).toEqual(sorted(Object.keys(wrangler.vars)));
  });

  it("gives the test Worker every binding wrangler.jsonc declares", () => {
    const seen = env as unknown as Record<string, unknown>;
    for (const name of Object.keys(wrangler.vars)) expect(typeof seen[name], name).toBe("string");
    for (const { binding } of wrangler.kv_namespaces) expect(typeof seen[binding], binding).toBe("object");
    expect(typeof seen[wrangler.assets.binding]).toBe("object");
  });
});

describe("the test pool loads no local secrets", () => {
  it("names no config file to load", () => {
    // With `wrangler` or `config` set, the pool also loads .dev.vars (or .env) into the Worker.
    expect(poolOptions).not.toHaveProperty("wrangler");
    expect(poolOptions).not.toHaveProperty("config");
  });

  it("has no value that only .dev.vars sets", () => {
    expect(env).not.toHaveProperty("DEV_SKIP_ACCESS");
  });
});
