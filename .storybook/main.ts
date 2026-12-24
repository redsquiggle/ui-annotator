import type { StorybookConfig } from "@storybook/react-vite";
import stylex from "@stylexjs/unplugin/vite";

const config: StorybookConfig = {
  stories: ["../src/**/*.stories.tsx"],
  framework: "@storybook/react-vite",
  core: { disableTelemetry: true },
  typescript: { reactDocgen: false },
  viteFinal: (vite) => ({
    ...vite,
    // Storybook's own React chunks import `react` directly; without this Vite serves it as raw CommonJS.
    optimizeDeps: { ...vite.optimizeDeps, include: [...(vite.optimizeDeps?.include ?? []), "react", "react-dom"] },
    plugins: [stylex({ dev: true, runtimeInjection: true }), ...(vite.plugins ?? [])],
  }),
};

// oxlint-disable-next-line import/no-default-export -- Storybook loads its configuration through a default export.
export default config;
