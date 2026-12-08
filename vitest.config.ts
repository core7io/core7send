import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            DELIVERY_MODE: "capture",
            ADMIN_TOKEN: "test-admin-token",
            INGRESS_KEY: "test-ingress-key",
            AWS_ACCOUNT_ID: "123456789012",
            AWS_REGION: "us-east-1",
            // A synthetic key (bytes 0 to 31), for tests only.
            WEBHOOK_SECRET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      exclude: ["test/cli/**"],
      setupFiles: ["./test/setup.ts"],
    },
  };
});
