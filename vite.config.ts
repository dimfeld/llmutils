import tailwindcss from '@tailwindcss/vite';
import devtoolsJson from 'vite-plugin-devtools-json';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-node';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'path';
import { webBuildDefines } from './src/common/cli_build.ts';

function createPlaywrightTestEnv() {
  const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tim-playwright-test-'));
  const cleanup = () => {
    try {
      fs.rmSync(configRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures during process shutdown.
    }
  };

  process.once('exit', cleanup);

  return {
    PATH: `${path.join(import.meta.dirname, 'test', 'mocks')}:${process.env.PATH || ''}`,
    TIM_DATABASE_FILENAME: 'tim.playwright.test.db',
    TIM_NOTIFY_SUPPRESS: '1',
    TIM_NOTIFY_SUPPRESS_INNER: '1',
    TIM_LOAD_GLOBAL_CONFIG: '0',
    XDG_CONFIG_HOME: configRoot,
  };
}

const playwrightTestEnv = createPlaywrightTestEnv();

/** Puts the source revision and location into the web build, for the runner builds. */
function timBuildInfo(): Plugin {
  return {
    name: 'tim-build-info',
    apply: 'build',
    config: async () => ({ define: await webBuildDefines(import.meta.dirname) }),
  };
}

export default defineConfig({
  plugins: [
    timBuildInfo(),
    tailwindcss(),
    sveltekit({
      adapter: adapter(),
      experimental: {
        remoteFunctions: true,
      },
      alias: {
        $tim: './src/tim',
        $common: './src/common',
      },
      compilerOptions: {
        experimental: {
          async: true,
        },
      },
      dynamicCompileOptions: ({ filename }) =>
        filename.includes('node_modules') ? undefined : { runes: true },
    }),
    devtoolsJson(),
  ],
  resolve: {
    external: ['bun'],
  },
  build: {
    rolldownOptions: {
      external: ['bun'],
    },
  },
  server: {
    port: process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 8124,
    watch: {
      ignored: ['tasks/**', '.jj/**', '.svelte-kit/**', '**/*.test.ts'],
    },
  },
  test: {
    silent: 'passed-only',
    experimental: {
      fsModuleCache: true,
    },
    projects: [
      {
        extends: './vite.config.ts',
        test: {
          name: 'client',
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            ui: false,
            api: { port: 0 },
            // Don't write screenshot artifacts on failure — they get committed
            // incidentally and add noise without serving as real baselines.
            screenshotFailures: false,
            instances: [{ browser: 'chromium', headless: true }],
          },
          env: playwrightTestEnv,
          globalSetup: ['src/vitest-global-setup.ts'],
          include: ['src/**/*.svelte.e2e.{test,spec}.{js,ts}'],
          exclude: ['src/lib/server/**'],
        },
      },

      {
        extends: './vite.config.ts',
        test: {
          name: 'server',
          environment: 'node',
          globalSetup: ['src/vitest-global-setup.ts'],
          setupFiles: ['src/vitest-setup.ts'],
          env: {
            PATH: `${path.join(import.meta.dirname, 'test', 'mocks')}:${process.env.PATH || ''}`,
          },
          include: ['src/**/*.test.ts'],
          exclude: ['src/rmfilter/**/*.test.ts', 'src/**/*.svelte.e2e.{test,spec}.{js,ts}'],
        },
      },
    ],
  },
});
