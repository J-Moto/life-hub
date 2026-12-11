// A file's text, loaded by Vite. test/config-drift.test.ts reads wrangler.jsonc this way.
declare module "*.jsonc?raw" {
  const text: string;
  export default text;
}

// Tell TypeScript which bindings tests can see through `env` from "cloudflare:workers".
declare namespace Cloudflare {
  interface Env {
    TOKENS: KVNamespace;
    ASSETS: Fetcher;
    // Test values from vitest.config.ts.
    TOKEN_ENC_KEY: string;
    GOOGLE_CLIENT_ID: string;
    GOOGLE_CLIENT_SECRET: string;
    HUB_ORIGIN: string;
  }
}
