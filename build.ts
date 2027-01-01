#!/usr/bin/env bun
import type { BuildConfig } from 'bun';
import {
  bunBuildSettings,
  CLI_OUTPUT,
  cliBuildConfigs,
  getSourceRevision,
} from './src/common/cli_build.ts';

const sourceRoot = import.meta.dirname;
const revision = await getSourceRevision(sourceRoot);
if (!revision) {
  throw new Error(`${sourceRoot} is not a git checkout, so the build has no source revision`);
}
const buildInfo = { revision, buildTime: new Date().toISOString() };

async function buildOne(options: BuildConfig) {
  try {
    return await Bun.build(options);
  } catch (e) {
    console.error(`Building ${options.entrypoints.join(', ')} failed`);
    console.error(e);
    return null;
  }
}

function buildServer(name: string) {
  return buildOne({
    ...bunBuildSettings(buildInfo),
    outdir: `dist/${name}`,
    entrypoints: [`./src/${name}/server.ts`],
    compile: true,
    // bytecode: true,
  });
}

const output = await Promise.all([
  ...cliBuildConfigs({ ...buildInfo, sourceRoot, outDir: 'dist' }).map(buildOne),
  buildServer('webhooks'),
  buildServer('media-host'),
]);

console.log(output.map((o) => o?.outputs.flatMap((o) => o.path)).join('\n'));

if (output.some((o) => !o)) {
  process.exit(1);
}

// macOS keeps the file access approvals of a binary across rebuilds only when each build has the
// same signing identity and identifier.
const signingIdentity = process.env.TIM_CODESIGN_IDENTITY;
if (process.platform === 'darwin' && signingIdentity) {
  const codesign = Bun.spawn(
    [
      'codesign',
      '--force',
      '--sign',
      signingIdentity,
      '--identifier',
      'com.dimfeld.tim',
      `dist/${CLI_OUTPUT}`,
    ],
    { stdout: 'inherit', stderr: 'inherit' }
  );
  if ((await codesign.exited) !== 0) {
    console.error(`Signing dist/${CLI_OUTPUT} failed`);
    process.exit(1);
  }
}
