import { describe, it, expect, vi } from 'vitest';
import {
  getImplementerPrompt,
  getTddTestsPrompt,
  getTesterPrompt,
  getReviewerPrompt,
  getPrDescriptionPrompt,
  buildReviewerSimplificationGuidance,
  buildReviewerCriticalIssuesGuidance,
  FAILED_PROTOCOL_INSTRUCTIONS,
} from './agent_prompts.ts';
import {
  REVIEW_DUPLICATION_GUIDANCE,
  REVIEW_HYPOTHETICAL_RISK_GUIDANCE,
  REVIEW_SEVERITY_GUIDANCE,
} from '../../review_severity.js';

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('agent_prompts failure protocol integration', () => {
  const context = 'Context and Task...';

  it('describes a whole-plan assignment scope instead of multiple tasks', () => {
    const prompts = [
      getImplementerPrompt(context).prompt,
      getTesterPrompt(context).prompt,
      getReviewerPrompt(context).prompt,
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain('section contains the whole plan');
      expect(prompt).not.toContain('Handling Multiple Tasks');
      expect(prompt).not.toContain('Reviewing Multiple Tasks');
      expect(prompt).not.toContain('future batch');
      expect(prompt).not.toContain('Marking Tasks as Done');
      expect(prompt).not.toContain('may not be marked as done');
    }
  });

  it('includes FAILED protocol in implementer prompt', () => {
    const def = getImplementerPrompt(context);
    expect(def.prompt).toContain('FAILED:');
    expect(def.prompt).toContain('Failure Protocol');
    expect(def.prompt).toContain('It is okay to fix pre-existing errors');
    expect(def.prompt).toContain('not a failure condition by itself');
    expect(def.prompt).toContain('fix it, verify the fix, and continue');
    // Sanity check a snippet from the shared template
    expect(FAILED_PROTOCOL_INSTRUCTIONS).toContain('Possible solutions');
    expect(def.prompt).toContain('Possible solutions');
  });

  it('includes FAILED protocol in tester prompt', () => {
    const def = getTesterPrompt(context);
    expect(def.prompt).toContain('FAILED:');
    expect(def.prompt).toContain('Failure Protocol');
  });

  it('includes TDD-first guidance in tdd-tests prompt', () => {
    const def = getTddTestsPrompt(context);
    expect(def.prompt).toContain('TDD test-writing agent');
    expect(def.prompt).toContain('tests should initially FAIL');
    expect(def.prompt).toContain('verify they fail for the correct reasons');
    expect(def.prompt).toContain('Progress Reporting');
  });

  it('includes commit scope guidance in committing subagent prompts', () => {
    const expectedText = 'always include any unexpected modified files in the commit';
    expect(getImplementerPrompt(context).prompt).toContain(expectedText);
    expect(getTesterPrompt(context).prompt).toContain(expectedText);
    expect(getTddTestsPrompt(context).prompt).toContain(expectedText);
  });

  it('omits jj version-control guidance when useJj is not set', () => {
    expect(getImplementerPrompt(context).prompt).not.toContain('Use Jujutsu (jj), not git');
    expect(getTesterPrompt(context).prompt).not.toContain('Use Jujutsu (jj), not git');
    expect(getTesterPrompt(context).prompt).not.toContain('`jj status`');
  });

  it('adds jj version-control guidance to committing subagents when useJj is true', () => {
    const jjMarker = 'Use Jujutsu (jj), not git';
    expect(
      getImplementerPrompt(context, undefined, undefined, undefined, { useJj: true }).prompt
    ).toContain(jjMarker);
    expect(
      getTesterPrompt(context, undefined, undefined, undefined, { useJj: true }).prompt
    ).toContain(jjMarker);
    expect(
      getTddTestsPrompt(context, undefined, undefined, undefined, { useJj: true }).prompt
    ).toContain(jjMarker);

    const tester = getTesterPrompt(context, undefined, undefined, undefined, {
      useJj: true,
    }).prompt;
    expect(tester).toContain(jjMarker);
    expect(tester).toContain('Do NOT run `git` commands');
  });

  it('includes FAILED protocol in reviewer prompt', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain('FAILED:');
    expect(def.prompt).toContain('Failure Protocol');
  });

  it('keeps requirements mismatches blocking while calibrating them by impact', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain(
      'Functionality that is implemented but does not meet requirements is always blocking, even if it appears to work.'
    );
    expect(def.prompt).toContain(
      'Label such a mismatch `critical` when the change is broken or dangerous as-is, and `major` otherwise. Never label a requirements mismatch `minor` or `info`.'
    );
    expect(def.prompt).not.toContain(
      'implemented but does not meet requirements is a CRITICAL issue'
    );
  });

  it('includes the severity rubric and repeated-defect reporting guidance', () => {
    const def = getReviewerPrompt(context);

    expect(def.prompt).toContain(
      '- `critical` — the change is broken or dangerous as-is: data loss, a security vulnerability, a crash, or silently wrong results on mainline paths. This is blocking.'
    );
    expect(def.prompt).toContain(
      '- `major` — a real correctness, regression, or missing-coverage problem that must be fixed before the work is done; a reviewer would block a merge on it. This is blocking.'
    );
    expect(def.prompt).toContain(
      '- `minor` — a genuine improvement that does not block: naming, small refactors, non-mainline edge polish, or better error messages. This is non-blocking.'
    );
    expect(def.prompt).toContain(
      '- `info` — observations, style, wording, and anything pre-existing. This is non-blocking.'
    );
    expect(def.prompt).toContain('Do not inflate style or preference findings to `major`.');
    expect(def.prompt).toContain(
      'Do not downgrade correctness problems to `minor` because the fix is small.'
    );
    expect(def.prompt).toContain('Fix effort is not part of severity; only impact is.');
    expect(def.prompt).toContain(
      'When the same defect class appears at multiple locations, report it as ONE finding rather than N separate findings.'
    );
    expect(def.prompt).toContain('this pattern appears at: <file:line list>');
    expect(def.prompt).toContain('State the shared root cause');
    expect(def.prompt).toContain(
      'Set `file` and `line` to the primary instance; the other locations belong in the issue `content`.'
    );
  });

  it('buildReviewerCriticalIssuesGuidance includes the rubric and duplication guidance by default', () => {
    const guidance = buildReviewerCriticalIssuesGuidance();

    expect(guidance).toContain(REVIEW_SEVERITY_GUIDANCE);
    expect(guidance).toContain(REVIEW_DUPLICATION_GUIDANCE);
    expect(guidance).toContain('## Critical Issues to Flag:');
  });

  it('buildReviewerCriticalIssuesGuidance always owns the rubric and duplication guidance', () => {
    const guidance = buildReviewerCriticalIssuesGuidance();

    expect(countOccurrences(guidance, REVIEW_SEVERITY_GUIDANCE)).toBe(1);
    expect(countOccurrences(guidance, REVIEW_DUPLICATION_GUIDANCE)).toBe(1);
    expect(guidance).toContain('## Critical Issues to Flag:');
  });

  it('buildReviewerCriticalIssuesGuidance includes the hypothetical risk guidance once', () => {
    const guidance = buildReviewerCriticalIssuesGuidance();

    expect(countOccurrences(guidance, REVIEW_HYPOTHETICAL_RISK_GUIDANCE)).toBe(1);
    expect(guidance).toContain('## Hypothetical Race Conditions and Edge Cases');
    expect(guidance).toContain('If the two scores multiplied give less than 5');
  });

  it('keeps reviewer-owned guidance independent of contextContent', () => {
    const contextWithRubric = `${context}\n\n${REVIEW_SEVERITY_GUIDANCE}\n\n${REVIEW_DUPLICATION_GUIDANCE}`;
    const def = getReviewerPrompt(contextWithRubric);

    expect(countOccurrences(def.prompt, REVIEW_SEVERITY_GUIDANCE)).toBe(2);
    expect(countOccurrences(def.prompt, REVIEW_DUPLICATION_GUIDANCE)).toBe(2);
  });

  it('getReviewerPrompt includes the rubric exactly once when contextContent lacks it', () => {
    const def = getReviewerPrompt(context);

    expect(countOccurrences(def.prompt, REVIEW_SEVERITY_GUIDANCE)).toBe(1);
    expect(countOccurrences(def.prompt, REVIEW_DUPLICATION_GUIDANCE)).toBe(1);
  });

  it('keeps legacy free-text severity examples aligned with the rubric', () => {
    const def = getReviewerPrompt(context);

    expect(def.prompt).toContain(
      'CRITICAL: [The change is broken or dangerous as-is: data loss, a security vulnerability, a crash, or silently wrong results on mainline paths]'
    );
    expect(def.prompt).toContain(
      'MAJOR: [A real correctness, regression, or missing-coverage problem that must be fixed before the work is done; a reviewer would block a merge on it]'
    );
    expect(def.prompt).toContain(
      'MINOR: [A genuine improvement that does not block: naming, small refactors, non-mainline edge polish, or better error messages]'
    );
  });

  it('requires project-root-relative file paths in reviewer findings', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain(
      'When you reference files in your findings, use file paths relative to the project root. Do not use absolute paths.'
    );
  });

  it('tells reviewers not to mutate the shared workspace while testing', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain('Other reviewers may be examining the same workspace in parallel');
    expect(def.prompt).toContain(
      'Do not mutate code in the current workspace to test a hypothesis'
    );
  });

  it('includes dead code guidance in reviewer prompt', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain(
      'Newly dead code or unreachable code paths that should be removed'
    );
  });

  it('does not include structural simplification guidance in the normal reviewer prompt', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).not.toContain('Simplification Review');
    expect(def.prompt).not.toContain('No artificial finding cap');
    expect(def.prompt).not.toContain('Report every high-conviction structural issue');
  });

  it('defines structural maintainability guidance for standalone simplification reviews', () => {
    const guidance = buildReviewerSimplificationGuidance();
    expect(guidance).toContain('Simplification Review');
    expect(guidance).toContain(
      'preserve behavior while making the implementation dramatically simpler'
    );
    expect(guidance).toContain('push a file from under 1,000 lines');
    expect(guidance).toContain(
      '"Consider refactoring" or "this could be cleaner" is NOT a suggestion'
    );
    expect(guidance).toContain(
      'Every suggested restructure must improve code clarity and make the implementation easier to understand'
    );
    expect(guidance).toContain('No artificial finding cap');
    expect(guidance).toContain('Report every high-conviction structural issue');
    expect(guidance).not.toContain('Aim for at most 8-10 findings');
  });

  it('tells reviewers not to over-abstract test code', () => {
    const guidance = buildReviewerSimplificationGuidance();
    expect(guidance).toContain('Test code is different');
    expect(guidance).toContain('Repetition in tests is usually fine');
    expect(guidance).toContain('Do NOT flag near-identical tests merely because they repeat setup');
  });

  it('does not encourage reviewer prompts to stop after a small sample of findings', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).toContain('Report every high-confidence actionable issue');
    expect(def.prompt).toContain('Do not stop after a small sample of findings');
  });

  it('can include PR review scope guidance in reviewer prompt when requested', () => {
    const def = getReviewerPrompt(context, { includePrReviewScopeGuidance: true });
    expect(def.prompt).toContain('For PR reviews, also check for outdated documentation');
    expect(def.prompt).toContain('Do not run tests, type checking, linting, formatting');
  });

  it('omits PR review scope guidance by default', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).not.toContain('For PR reviews, also check for outdated documentation');
  });

  it('directs implementer to report progress to orchestrator', () => {
    const def = getImplementerPrompt(context, '42');
    expect(def.prompt).toContain('Progress Reporting');
    expect(def.prompt).toContain('Do NOT update the plan file directly');
    expect(def.prompt).not.toContain('Progress Updates (Plan File)');
  });

  it('uses progress section update guidance when requested', () => {
    const def = getTesterPrompt(context, '152', undefined, undefined, {
      mode: 'update',
      planFilePath: '/plans/152.plan.md',
    });
    expect(def.prompt).toContain('Progress Updates (Plan File)');
    expect(def.prompt).toContain('@/plans/152.plan.md');
    expect(def.prompt).not.toContain('Progress Reporting');
  });

  it('supports progress update guidance without @ prefix', () => {
    const def = getTesterPrompt(context, '152', undefined, undefined, {
      mode: 'update',
      planFilePath: '/plans/152.plan.md',
      useAtPrefix: false,
    });
    expect(def.prompt).toContain('Progress Updates (Plan File)');
    expect(def.prompt).toContain('Update the plan file at: /plans/152.plan.md');
    expect(def.prompt).not.toContain('@/plans/152.plan.md');
  });

  it('adds subagent directive to reviewer prompt when enabled', () => {
    const def = getReviewerPrompt(context, { useSubagents: true });
    expect(def.prompt).toContain('Use the available sub-agents');
    expect(def.prompt).toContain('wait for all of them to finish and collect their results');
    expect(def.prompt).toContain('before you emit final structured output');
    expect(def.prompt).toContain('Do not end the turn with a status message or schedule a wakeup');
  });

  it('omits subagent directive from reviewer prompt when disabled', () => {
    const def = getReviewerPrompt(context);
    expect(def.prompt).not.toContain('Use the available sub-agents');
    expect(def.prompt).toContain('If you use subagents, wait for all of them to finish');
  });

  it('keeps runbooks and proof results out of PR descriptions', () => {
    const def = getPrDescriptionPrompt(`# Plan Context

## Manual Testing Runbooks

### Dashboard widget
1. Open the dashboard.
2. Confirm the widget renders.`);

    expect(def.prompt).not.toContain('### 7. Manual Testing Runbooks');
    expect(def.prompt).toContain(
      'Do not write a section for acceptance scenarios, manual testing runbooks, or proof results'
    );
    expect(def.prompt).toContain('Dashboard widget');
  });

  it('directs PR descriptions to summarize out-of-scope and sibling-plan work', () => {
    const def = getPrDescriptionPrompt(`# Sibling Plan Scope

**Sibling Plan ID:** 42
**Sibling Title:** Follow-up permissions`);

    expect(def.prompt).toContain('Include an "Out of scope" subsection');
    expect(def.prompt).toContain('any adjacent work assigned to sibling plans');
    expect(def.prompt).toContain('None identified.');
  });
});

describe('persistent-agent role prompt communication guidance', () => {
  const context = 'Context and Task...';
  const persistentPromptContext = {
    mode: 'persistent-agent' as const,
    agentName: 'pin-retry-impl',
  };
  const forbiddenRootTools = ['StartTimAgent', 'StopTimAgent'];
  const sharedMarkers = [
    '## Team Communication',
    '## Your Identity',
    'ListTimAgents',
    'pin-retry-impl',
    'omits you',
    'SendTimAgentMessage',
    'trusted sender names',
    'shared live working directory',
    'separate from any built-in subagent messaging tools',
    'file ownership',
    'questions, decisions, blockers',
    'make a result-bearing `Tim` tool call',
    'put your final status in its message',
    'Do not only output an ordinary assistant response',
    'FinishTimAgent',
    'self-only',
  ];

  it.each([
    [
      'implementer',
      () =>
        getImplementerPrompt(
          context,
          undefined,
          undefined,
          undefined,
          undefined,
          persistentPromptContext
        ),
    ],
    [
      'tester',
      () =>
        getTesterPrompt(
          context,
          undefined,
          undefined,
          undefined,
          undefined,
          persistentPromptContext
        ),
    ],
    [
      'tdd-tests',
      () =>
        getTddTestsPrompt(
          context,
          undefined,
          undefined,
          undefined,
          undefined,
          persistentPromptContext
        ),
    ],
    ['reviewer', () => getReviewerPrompt(context, { promptContext: persistentPromptContext })],
  ] as const)('adds communication guidance only to the persistent %s prompt', (_role, build) => {
    const prompt = build().prompt;

    for (const marker of sharedMarkers) {
      expect(prompt).toContain(marker);
    }
    for (const forbiddenTool of forbiddenRootTools) {
      expect(prompt).not.toContain(forbiddenTool);
    }
  });

  it('adds role-specific scope and review rules', () => {
    expect(
      getImplementerPrompt(
        context,
        undefined,
        undefined,
        undefined,
        undefined,
        persistentPromptContext
      ).prompt
    ).toContain('Edit only the implementation files');
    expect(
      getTesterPrompt(context, undefined, undefined, undefined, undefined, persistentPromptContext)
        .prompt
    ).toContain('edit tests or fixtures');
    expect(
      getTddTestsPrompt(
        context,
        undefined,
        undefined,
        undefined,
        undefined,
        persistentPromptContext
      ).prompt
    ).toContain('expected failing tests');

    const reviewer = getReviewerPrompt(context, { promptContext: persistentPromptContext }).prompt;
    expect(reviewer).toContain('read-only, advisory reviewer');
    expect(reviewer).toContain('separate formal `tim review` gate');
    expect(reviewer).toContain('do not edit files or create commits');
    expect(reviewer).toContain('FAILED:');
    expect(reviewer).not.toContain('**VERDICT:**');
    expect(reviewer).not.toContain('## Response Format');
  });

  it('keeps persistent assignments open after progress or interim handoffs', () => {
    const prompt = getImplementerPrompt(
      context,
      undefined,
      undefined,
      undefined,
      undefined,
      persistentPromptContext
    ).prompt;

    expect(prompt).toContain('full work currently assigned to you');
    expect(prompt).toContain('including any expected review or verification follow-up');
    expect(prompt).toContain(
      'A progress message or interim handoff does not finish your persistent assignment'
    );
    expect(prompt).toContain(
      'Either send your final response to `orchestrator` with SendTimAgentMessage, or call FinishTimAgent'
    );
  });

  it('keeps persistent mutating agents inside their assigned commit scope', () => {
    for (const prompt of [
      getImplementerPrompt(
        context,
        undefined,
        undefined,
        undefined,
        undefined,
        persistentPromptContext
      ).prompt,
      getTesterPrompt(context, undefined, undefined, undefined, undefined, persistentPromptContext)
        .prompt,
      getTddTestsPrompt(
        context,
        undefined,
        undefined,
        undefined,
        undefined,
        persistentPromptContext
      ).prompt,
    ]) {
      expect(prompt).toContain('Commit only files in your assigned task and file scope');
      expect(prompt).toContain('Do not sweep unexpected or foreign modifications');
      expect(prompt).not.toContain('always include any unexpected modified files in the commit');
    }
  });

  it('keeps direct one-shot and formal reviewer prompts free of communication guidance', () => {
    const prompts = [
      getImplementerPrompt(context).prompt,
      getTesterPrompt(context).prompt,
      getTddTestsPrompt(context).prompt,
      getReviewerPrompt(context).prompt,
    ];

    for (const prompt of prompts) {
      expect(prompt).not.toContain('## Team Communication');
      expect(prompt).not.toContain('ListTimAgents');
      expect(prompt).not.toContain('SendTimAgentMessage');
      expect(prompt).not.toContain('FinishTimAgent');
      expect(prompt).not.toContain('StartTimAgent');
      expect(prompt).not.toContain('StopTimAgent');
    }
  });
});
