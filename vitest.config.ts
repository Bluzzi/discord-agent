import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Mirror the `#/` source alias from tsconfig.json:
    alias: [{ find: /^#\//u, replacement: `${fileURLToPath(new URL("./src", import.meta.url))}/` }],
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
});
