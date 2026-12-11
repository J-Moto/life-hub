import { configDefaults, defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { poolOptions } from "./test/pool-options.ts";

export default defineConfig({
  // The Worker's settings come from test/pool-options.ts, not from wrangler.jsonc: with the
  // `wrangler` option the pool would also load .dev.vars. So tests run inside the sandbox.
  plugins: [cloudflareTest(poolOptions)],
  // Vite opens no .env files either.
  envDir: false,
  test: {
    // The guard hook's tests use node:test, not Vitest: `node --test .claude/hooks/`.
    exclude: [...configDefaults.exclude, ".claude/**"],
  },
});
