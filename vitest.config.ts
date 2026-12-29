import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
// @ts-expect-error plain JS build script without type declarations
import { generateAssets } from "./scripts/gen-assets.mjs";

generateAssets();

export const TEST_KEK = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="; // bytes 0..31, tests only

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          // An App Data shard for tests (production and staging bind theirs in wrangler.toml).
          d1Databases: { APPDATA_0: "appdata-0-test" },
          // App Files' bucket for tests (staging and production bind theirs once the buckets exist).
          r2Buckets: { FILES: "appfiles-test" },
          bindings: {
            TEST_MIGRATIONS: migrations,
            DOMAIN: "example.com",
            APP_DOMAIN: "example.app",
            ENVIRONMENT: "test",
            SECRETS_KEK: TEST_KEK,
            ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
            ACCESS_AUD: "test-aud",
            OWNER_EMAIL: "owner@example.com",
            GOOGLE_CLIENT_ID: "gclient.apps.googleusercontent.com",
            GOOGLE_CLIENT_SECRET: "gsecret",
            GMAIL_CLIENT_ID: "gmail-client.apps.googleusercontent.com",
            GMAIL_CLIENT_SECRET: "gmail-secret",
            GMAIL_ALLOWED_DOMAINS: "joinax.com",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      // Long mailbox tests take up to 7 seconds when every file runs at once, past the 5 second default.
      testTimeout: 30_000,
    },
  };
});
