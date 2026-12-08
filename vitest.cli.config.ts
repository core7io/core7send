import { defineConfig } from "vitest/config";

// The c7send CLI runs in Node, so its tests do too, against a fake SES and a fake Worker.
export default defineConfig({
  test: { include: ["test/cli/**/*.test.ts"], environment: "node" },
});
