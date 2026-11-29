import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "infra/test/**/*.test.ts"],
    environment: "node",
    // CDK synth inside tests bundles the Lambda with esbuild, which can take a few seconds.
    testTimeout: 60_000,
  },
});
