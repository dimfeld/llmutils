import { describe, expect, test } from 'vitest';

import { requireRunnerConfig, resolveRunnerConfig } from './config.js';

describe('resolveRunnerConfig', () => {
  const runner = {
    serverUrl: 'ws://server:8123',
    hostId: 'laptop',
    name: 'Laptop',
    token: 'timh_config',
  };

  test('returns the config section when no overrides are set', () => {
    expect(resolveRunnerConfig({ runner }, {})).toEqual(runner);
    expect(resolveRunnerConfig({}, {})).toEqual({});
  });

  test('applies the environment overrides', () => {
    expect(
      resolveRunnerConfig(
        { runner },
        { TIM_RUNNER_SERVER_URL: 'wss://other.example/tim-runner', TIM_RUNNER_TOKEN: 'timh_env' }
      )
    ).toEqual({ ...runner, serverUrl: 'wss://other.example/tim-runner', token: 'timh_env' });

    expect(
      resolveRunnerConfig({}, { TIM_RUNNER_SERVER_URL: 'ws://a:1', TIM_RUNNER_TOKEN: '' })
    ).toEqual({ serverUrl: 'ws://a:1' });
  });

  test('rejects an invalid server URL override', () => {
    expect(() =>
      resolveRunnerConfig({ runner }, { TIM_RUNNER_SERVER_URL: 'http://server:8123' })
    ).toThrow('Invalid runner configuration: serverUrl');
  });
});

describe('requireRunnerConfig', () => {
  test('returns a complete config', () => {
    const runner = { serverUrl: 'ws://s:1', hostId: 'h', token: 't' };
    expect(requireRunnerConfig(runner)).toEqual(runner);
  });

  test('names the missing values and the configure command', () => {
    expect(() => requireRunnerConfig({ hostId: 'h' })).toThrow(
      /Missing: runner\.serverUrl \(or TIM_RUNNER_SERVER_URL\), runner\.token \(or TIM_RUNNER_TOKEN\)\.[\s\S]*tim runner configure --server/
    );
  });
});
