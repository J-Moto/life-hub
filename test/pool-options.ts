// What the Workers test pool is given (vitest.config.ts passes this object to cloudflareTest).
// There is no `wrangler` and no `config` option on purpose: with either one the pool also loads
// .dev.vars into the test Worker. test/config-drift.test.ts fails when this file and
// wrangler.jsonc drift apart.

// The vars wrangler.jsonc sets, by the same names.
export const mirroredVars = {
  TIME_ZONE: "America/Indiana/Indianapolis",
  USE_FAKES: "true", // "false" in wrangler.jsonc; tests run on fake data
};

export const poolOptions = {
  main: "./src/index.ts",
  miniflare: {
    compatibilityDate: "2026-11-01",
    compatibilityFlags: [] as string[],
    kvNamespaces: ["TOKENS"],
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
    bindings: {
      ...mirroredVars,
      // Test-only values. Not real secrets.
      ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com",
      ACCESS_AUD: "test-aud",
      ALLOWED_EMAIL: "me@example.com",
      // The login settings (step 2). The key is 32 bytes of "A": valid, and plainly not a real one.
      TOKEN_ENC_KEY: "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=",
      GOOGLE_CLIENT_ID: "test-google-client-id",
      GOOGLE_CLIENT_SECRET: "test-google-client-secret",
      HUB_ORIGIN: "https://hub.example.com",
    },
  },
};
