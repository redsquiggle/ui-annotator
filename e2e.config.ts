import { typeSafeAi } from "@ai-sdk/typesafe-ai";
import { decisionExecutor } from "@e2e-dev/decision";
import { web } from "@e2e-dev/web";
import type { E2EConfig } from "e2e";

// Task-specific UAT against Storybook's stubbed services; run on demand with `bun run e2e run`.
export default {
  tests: "tests/**/*.e2e.ts",
  targets: [
    {
      engine: web(),
      app: {
        url: "http://localhost:6007",
        command: { executable: "bun", args: ["run", "storybook", "--ci"], log: ".e2e/logs/storybook.log" },
      },
    },
  ],
  agents: {
    default: {
      executor: decisionExecutor({ model: typeSafeAi.decisionModel("jev-latest") }),
      context: "UI Annotator is a Chrome extension side panel, shown here as a Storybook story with stubbed storage.",
    },
  },
} satisfies E2EConfig;
