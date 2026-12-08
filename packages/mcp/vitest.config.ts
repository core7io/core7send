import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The tests use the SDK client's TypeScript source, as the bundle does.
export default defineConfig({
  resolve: {
    alias: {
      "@core7send/client": fileURLToPath(new URL("../client/src/index.ts", import.meta.url)),
    },
  },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
