import { describe, expect, test } from 'vitest';

import { resolveAgentSessionModel } from './agent_session_models.js';
import { parseCodexModel } from './executors/codex_cli/model.js';

describe('agent session models', () => {
  test.each([
    ['opus', 'claude-code', 'claude-opus-5-5:medium'],
    ['sonnet', 'claude-code', 'sonnet:medium'],
    ['luna', 'codex-cli', 'gpt-6-luna:high'],
    ['terra', 'codex-cli', 'gpt-6.1-terra:medium'],
    ['sol', 'codex-cli', 'gpt-6.2-sol:medium'],
    ['astra', 'codex-cli', 'gpt-6.3-astra:low'],
  ])('resolves %s to its executor and default effort', (name, executor, model) => {
    expect(resolveAgentSessionModel(name)).toEqual({ executor, model });
    for (const effort of ['low', 'medium', 'high']) {
      expect(resolveAgentSessionModel(`${name}:${effort}`)).toEqual({
        executor,
        model: `${model.split(':')[0]}:${effort}`,
      });
    }
  });

  test('passes the persistent effort for astra through the Codex parser', () => {
    const choice = resolveAgentSessionModel('astra:persistent');
    expect(choice).toEqual({ executor: 'codex-cli', model: 'gpt-6.3-astra:persistent' });
    expect(parseCodexModel(choice?.model)).toEqual({
      model: 'gpt-6.3-astra',
      reasoningLevel: 'persistent',
    });
    expect(() => parseCodexModel('gpt-6-luna:persistent')).toThrow();
  });

  test.each(['luna:persistent', 'astra:max', 'opus:', 'sol:high:low'])(
    'rejects an invalid effort in %s',
    (name) => expect(() => resolveAgentSessionModel(name)).toThrow('Invalid effort')
  );

  test('leaves other model names available', () => {
    expect(resolveAgentSessionModel('custom-model')).toBeNull();
    expect(resolveAgentSessionModel(undefined)).toBeNull();
  });

  test('also selects the executor from a full model name', () => {
    expect(resolveAgentSessionModel('gpt-6-luna:low')).toEqual({
      executor: 'codex-cli',
      model: 'gpt-6-luna:low',
    });
    expect(resolveAgentSessionModel('claude-opus-5-5')).toEqual({
      executor: 'claude-code',
      model: 'claude-opus-5-5:medium',
    });
  });
});
