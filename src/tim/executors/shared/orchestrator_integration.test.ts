import { test, expect } from 'vitest';
import {
  wrapWithOrchestration,
  wrapWithOrchestrationSimple,
  wrapWithOrchestrationTdd,
} from './orchestrator_prompt.ts';
import { wrapForExecutionMode } from './orchestration_wrapper.ts';

test('wrapWithOrchestration integrates whole-plan mode properly', () => {
  const contextContent = 'Test context content for implementation';
  const planId = 'test-plan-123';
  const planFilePath = '/path/to/test/plan.yml';

  // Test non-batch mode (default behavior)
  const nonBatchResult = wrapWithOrchestration(contextContent, planId);
  expect(nonBatchResult).toContain('multi-agent development workflow');
  expect(nonBatchResult).toContain(`tim subagent implementer`);
  expect(nonBatchResult).not.toContain('# Whole-Plan Execution');
  expect(nonBatchResult).not.toContain('tim mark-complete test-plan-123');
  expect(nonBatchResult).not.toContain('--task-index');
  expect(nonBatchResult).not.toContain('@/path/to/test/plan.yml');

  // Test batch mode enabled
  const batchResult = wrapWithOrchestration(contextContent, planId, {
    batchMode: true,
    planFilePath,
  });

  expect(batchResult).toContain('# Whole-Plan Execution');
  expect(batchResult).toContain('**Implement all of the plan**');
  expect(batchResult).toContain('There is no limit on the size of a chunk');
  expect(batchResult).toContain('**Address every open follow-up item**');
  expect(batchResult).toContain('@/path/to/test/plan.yml');
  expect(batchResult).not.toContain('Task Selection');
  expect(batchResult).not.toContain('logical subset');
  expect(batchResult).not.toContain('2-5');
  expect(batchResult).toContain('tim follow-up done');
  expect(batchResult).toContain('tim mark-complete test-plan-123');
  expect(batchResult).not.toContain('set-task-done');
  expect(batchResult).not.toContain('done: true');
  expect(batchResult).toContain(`tim subagent implementer`);
  expect(batchResult).toContain('Test context content for implementation');

  // Test batch mode disabled explicitly
  const explicitNonBatchResult = wrapWithOrchestration(contextContent, planId, {
    batchMode: false,
    planFilePath,
  });

  expect(explicitNonBatchResult).not.toContain('# Whole-Plan Execution');
  expect(explicitNonBatchResult).toContain('@/path/to/test/plan.yml');
  expect(explicitNonBatchResult).toContain(`tim subagent implementer`);
});

test('wrapWithOrchestration handles missing planFilePath gracefully', () => {
  const contextContent = 'Test context';
  const planId = 'test-plan';

  // Test batch mode with missing planFilePath
  const result = wrapWithOrchestration(contextContent, planId, {
    batchMode: true,
    // planFilePath is undefined
  });

  expect(result).toContain('# Whole-Plan Execution');
  expect(result).toContain('PLAN_FILE_PATH_NOT_PROVIDED');
});

test('wrapWithOrchestration includes whole-plan workflow instructions', () => {
  const contextContent = 'Test implementation task';
  const planId = 'workflow-test';
  const planFilePath = '/test/workflow.plan.yml';

  const result = wrapWithOrchestration(contextContent, planId, {
    batchMode: true,
    planFilePath,
  });

  // Phases start with implementation; there is no task selection phase.
  expect(result).toContain('1. **Implementation Phase**');
  expect(result).toContain('3. **Review Phase**');
  expect(result).not.toContain('Task Selection Phase');

  // Completion instructions
  expect(result).toContain('## Completing the Plan');
  expect(result).toContain('tim follow-up done workflow-test --title "<title>"');
  expect(result).toContain(
    'Run `tim mark-complete workflow-test` only after the final full-plan review loop has reached a Review Iteration Policy stopping condition'
  );
  expect(result).not.toContain('set-task-done');
  expect(result).not.toContain('Be selective');
  expect(result).not.toContain('We will handle that for you');
});

test.each([
  { provider: 'Claude', useAtPrefix: true },
  { provider: 'Codex', useAtPrefix: false },
])('$provider receives the same enabled collaborative workflow semantics', ({ useAtPrefix }) => {
  for (const mode of ['normal', 'simple', 'tdd'] as const) {
    const prompt = wrapForExecutionMode(mode, 'provider-neutral context', '421', {
      agentMessagingEnabled: true,
      batchMode: mode === 'tdd',
      simpleMode: mode === 'simple',
      subagentExecutor: 'dynamic',
      useAtPrefix,
    });

    expect(prompt).toContain('StartTimAgent');
    expect(prompt).toContain('ListTimAgents');
    expect(prompt).toContain('SendTimAgentMessage');
    expect(prompt).toContain('make a result-bearing `Tim` tool call');
    expect(prompt).toContain('put its final status in the FinishTimAgent message');
    expect(prompt).toContain('A plain assistant response without either tool call');
    expect(prompt).toContain('StopTimAgent');
    expect(prompt).toContain('FinishTimAgent is self-only');
    expect(prompt).toContain('claude-code');
    expect(prompt).toContain('codex-cli');
    expect(prompt).toContain('one working directory');
    expect(prompt).toContain('tim review 421 --print --output-file <output_path>');
    expect(prompt).not.toMatch(/tim subagent (implementer|tester|tdd-tests|reviewer)/);
  }
});

test('the Claude and Codex prompt compositions differ only in provider file-prefix semantics', () => {
  const commonOptions = {
    agentMessagingEnabled: true,
    batchMode: true,
    planFilePath: '/path/to/plan.md',
    subagentExecutor: 'claude-code' as const,
  };
  const claudePrompt = wrapForExecutionMode('normal', 'context', '421', {
    ...commonOptions,
    useAtPrefix: true,
  });
  const codexPrompt = wrapForExecutionMode('normal', 'context', '421', {
    ...commonOptions,
    useAtPrefix: false,
  });

  expect(claudePrompt.replaceAll('@/path/to/plan.md', '/path/to/plan.md')).toBe(codexPrompt);
});

test.each([
  ['normal', wrapWithOrchestration],
  ['simple', wrapWithOrchestrationSimple],
  ['tdd', wrapWithOrchestrationTdd],
] as const)('$s retains one-shot delegation when messaging is disabled', (mode, build) => {
  const prompt = build('provider-neutral context', '421', {
    agentMessagingEnabled: false,
    batchMode: mode === 'tdd',
  });

  expect(prompt).not.toContain('StartTimAgent');
  expect(prompt).not.toContain('ListTimAgents');
  expect(prompt).not.toContain('SendTimAgentMessage');
  expect(prompt).not.toContain('StopTimAgent');
  expect(prompt).not.toContain('FinishTimAgent');
  expect(prompt).toContain('tim subagent');
});
