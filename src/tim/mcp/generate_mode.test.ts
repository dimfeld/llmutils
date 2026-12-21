import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { getDefaultConfig } from '../configSchema.js';
import { getMaterializedPlanPath } from '../plan_materialize.js';
import type { PlanSchema } from '../planSchema.js';
import { writePlanFile, writePlanToDb, readPlanFile } from '../plans.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadPlansFromDb } from '../plans_db.js';
import { clearAllTimCaches } from '../../testing.js';
import { closeDatabaseForTesting } from '../db/database.js';
import { resolvePlan } from '../plan_display.js';
import {
  generateTasksParameters,
  getPlanParameters,
  listReadyPlansParameters,
  managePlanTaskParameters,
  addPlanTaskParameters,
  removePlanTaskParameters,
  updatePlanDetailsParameters,
  createPlanParameters,
  registerGenerateMode,
  mcpManagePlanTask,
  loadGeneratePrompt,
  loadImplementPrompt,
  loadPlanPrompt,
  loadQuestionsPrompt,
  loadResearchPrompt,
  type GenerateModeRegistrationContext,
} from './generate_mode.js';
import { mcpGetPlan } from '../commands/show.js';
import { mcpUpdatePlanTasks } from './generate_mode.js';
import { mcpListReadyPlans } from '../commands/ready.js';

// Mock the modules at the top level
vi.mock('node:os', async (importOriginal) => {
  const realOs = await importOriginal<typeof import('node:os')>();
  return {
    ...realOs,
    homedir: vi.fn(),
  };
});

vi.mock('../../common/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/git.js')>()),
  getGitRoot: vi.fn(),
  clearAllGitCaches: vi.fn(),
}));

vi.mock('../id_utils.js', () => ({
  generateNumericPlanId: vi.fn(),
}));

vi.mock('../assignments/workspace_identifier.js', () => ({
  getRepositoryIdentity: vi.fn(async () => ({
    repositoryId: 'repo-1',
    remoteUrl: 'https://example.com/repo.git',
    gitRoot: '/tmp/mock-workspace',
  })),
}));

// Import the mocked modules
import { homedir } from 'node:os';
import { getGitRoot } from '../../common/git.js';
import { generateNumericPlanId } from '../id_utils.js';

const mockHomedir = vi.mocked(homedir);
const mockGetGitRoot = vi.mocked(getGitRoot);
const mockGetRepositoryIdentity = vi.mocked(getRepositoryIdentity);
const mockGenerateNumericPlanId = vi.mocked(generateNumericPlanId);

const basePlan: PlanSchema = {
  id: 99999,
  title: 'Test Plan',
  goal: 'Ship a high-quality feature',
  details: 'Initial details about the plan.',
  status: 'done' as const,
  priority: 'medium' as const,
  tasks: [],
};

async function loadPlansForRepo(searchDir: string) {
  const repository = await getRepositoryIdentity({ cwd: searchDir });
  return loadPlansFromDb(searchDir, repository.repositoryId);
}

describe('tim MCP generate mode helpers', () => {
  let tmpDir: string;
  let originalXdgConfigHome: string | undefined;
  let planPath: string;
  let context: GenerateModeRegistrationContext;

  beforeEach(async () => {
    closeDatabaseForTesting();
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tim-mcp-'));
    await Bun.$`git init`.cwd(tmpDir).quiet();
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, '.config');
    clearAllTimCaches();
    mockGetGitRoot.mockResolvedValue(tmpDir);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: `repo-${path.basename(tmpDir)}`,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: tmpDir,
    });
    planPath = getMaterializedPlanPath(tmpDir, basePlan.id);
    await mkdir(path.dirname(planPath), { recursive: true });
    await writePlanFile(planPath, basePlan);
    mockGenerateNumericPlanId.mockImplementation(async () => {
      const materializedDir = path.join(tmpDir, '.tim', 'plans');
      let entries: string[] = [];
      try {
        entries = await readdir(materializedDir);
      } catch {
        // directory may not exist yet
      }
      let maxId = 0;
      for (const entry of entries) {
        const match = entry.match(/^(\d+)[^/]*\.plan\.md$/);
        if (match) {
          maxId = Math.max(maxId, Number(match[1]));
        }
      }
      return maxId + 1;
    });

    const config = getDefaultConfig();
    config.paths = { tasks: tmpDir };

    context = {
      config,
      configPath: undefined,
      gitRoot: tmpDir,
    };
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    await rm(tmpDir, { recursive: true, force: true });
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
  });

  test('registerGenerateMode skips tools when disabled', () => {
    const prompts: unknown[] = [];
    const tools: unknown[] = [];
    const resources: unknown[] = [];
    const resourceTemplates: unknown[] = [];

    const server = {
      addPrompt: (prompt: unknown) => {
        prompts.push(prompt);
      },
      addTool: (tool: unknown) => {
        tools.push(tool);
      },
      addResource: (resource: unknown) => {
        resources.push(resource);
      },
      addResourceTemplate: (template: unknown) => {
        resourceTemplates.push(template);
      },
    } as any;

    registerGenerateMode(server, context, { registerTools: false });

    expect(tools).toHaveLength(0);
    expect(prompts.length).toBeGreaterThan(0);
    expect(resources.length).toBeGreaterThan(0);
    expect(resourceTemplates.length).toBeGreaterThan(0);
  });

  test('planning loaders apply hobby quality and preserve production prompts', async () => {
    for (const loader of [
      loadResearchPrompt,
      loadGeneratePrompt,
      loadQuestionsPrompt,
      loadPlanPrompt,
      loadImplementPrompt,
    ]) {
      delete context.config.quality;
      const original = await loader({ plan: basePlan.id }, context);
      context.config.quality = 'production';
      expect(await loader({ plan: basePlan.id }, context)).toEqual(original);
      context.config.quality = 'hobby';
      const hobby = await loader({ plan: basePlan.id }, context);
      expect(hobby.messages[0]?.content.text).toContain('## Quality: hobby');
    }
  });

  test('loadResearchPrompt returns plan context with research template', async () => {
    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const message = prompt.messages[0]?.content;
    expect(message?.text).toContain('Test Plan');
    expect(message?.text).toContain('Analyze the project description and the codebase');
    expect(message?.text).toContain(
      'Before you finalize this plan, evaluate whether the work should be split'
    );
    expect(message?.text).toContain('## Acceptance Scenarios');
  });

  test('loadResearchPrompt lists workflow steps in order with matching checklist', async () => {
    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    const stepTitles = [
      'Research',
      'Implementation Guide',
      'Questions',
      'Implementation Summary Approval',
      'Plan Split',
      'Finalize the Plan',
      'Consistency Check',
    ];
    let previousIndex = messageText.indexOf('# Workflow');
    expect(previousIndex).toBeGreaterThan(messageText.indexOf('# Project Description'));
    for (const [index, title] of stepTitles.entries()) {
      expect(messageText).toContain(`- [ ] Step ${index + 1}: ${title} - `);
      const headingIndex = messageText.indexOf(`## Step ${index + 1}: ${title}\n`);
      expect(headingIndex).toBeGreaterThan(previousIndex);
      previousIndex = headingIndex;
    }
    expect(messageText).not.toContain('For now, please');
    expect(messageText).not.toContain('prepare to synthesize');
    expect(messageText).not.toContain('do not repeat previous instructions');
  });

  test('loadResearchPrompt requires an approved implementation summary before plan split', async () => {
    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    const summaryIndex = messageText.indexOf('## Step 4: Implementation Summary Approval');
    expect(summaryIndex).toBeGreaterThan(messageText.indexOf('## Step 3: Questions'));
    expect(messageText.indexOf('## Step 5: Plan Split')).toBeGreaterThan(summaryIndex);
    expect(messageText).toContain(
      'Write a few paragraphs that describe in your own words what is going to be implemented'
    );
    expect(messageText).toContain('Continue this cycle until the user approves.');
    expect(messageText).toContain(
      'ask more clarifying questions if the requested changes are unclear'
    );
    expect(messageText).toContain(
      'update the plan file so that its details, research, implementation guide, and acceptance scenarios all agree'
    );
    expect(messageText).toContain(
      'Do not continue to the next step until the user explicitly approves the summary.'
    );
  });

  test('loadResearchPrompt omits the plan split step when multiple plans are disabled', async () => {
    const prompt = await loadResearchPrompt(
      { plan: basePlan.id, allowMultiplePlans: false },
      context
    );
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).not.toContain('Plan Split');
    expect(messageText).toContain('## Step 5: Finalize the Plan');
    expect(messageText).toContain('## Step 6: Consistency Check');
  });

  test('loadResearchPrompt puts implementation step rules in the Finalize the Plan step', async () => {
    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    const finalizeIndex = messageText.indexOf('## Step 6: Finalize the Plan');
    const manualVerificationIndex = messageText.indexOf(
      'Do not include steps for manual verification.'
    );
    expect(finalizeIndex).toBeGreaterThan(-1);
    expect(manualVerificationIndex).toBeGreaterThan(finalizeIndex);
    expect(messageText.lastIndexOf('Do not include steps for manual verification.')).toBe(
      manualVerificationIndex
    );
    expect(messageText.indexOf('own "## Acceptance Scenarios" section')).toBeGreaterThan(
      messageText.indexOf('## Step 5: Plan Split')
    );
    expect(messageText).toContain('with its own scenario IDs that start at AS-1');
  });

  test('loadResearchPrompt keeps child plan creation with main agent and details with subagents', async () => {
    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain("the main agent should create each child plan using 'tim add'");
    expect(messageText).toContain('For child plans intended to ship as **stacked PRs**');
    expect(messageText).toContain('Each subagent must edit its assigned child plan file');
    expect(messageText).toContain('then run `tim set <child-id> --planned` for that child plan');
    expect(messageText).toContain('The subagent must not add structured tasks to the child plan.');
    expect(messageText).not.toContain('then call `tim tools update-plan-tasks`');
    expect(messageText).toContain('it should not merely return plan content');
  });

  describe.each([
    { name: 'loadResearchPrompt', load: loadResearchPrompt },
    { name: 'loadGeneratePrompt', load: loadGeneratePrompt },
  ])('$name — Finalize the Plan step', ({ load }) => {
    test('marks the plan planned with the real plan ID and does not ask for tasks', async () => {
      const prompt = await load({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      const step = messageText
        .split('## Step ')
        .find((section) => /^\d+: Finalize the Plan\n/.test(section));
      expect(step).toBeDefined();
      expect(step).toContain(`tim set ${basePlan.id} --planned`);
      expect(step).toContain('ordered list of steps');
      expect(step).toContain('acceptance criteria checklist');
      expect(step).toContain('Do not add structured tasks to the plan');
      expect(step).toContain('the child plan subagents already marked each child plan planned');

      expect(messageText).not.toContain('Add Tasks');
      expect(messageText).not.toContain("Use 'tim tools update-plan-tasks'");
      expect(messageText).not.toContain('then call `tim tools update-plan-tasks`');
      expect(messageText).not.toContain('After adding the structured tasks');
      expect(messageText).not.toContain('before you finalize tasks');
    });

    test('omits the split note when multiple plans are disabled', async () => {
      const prompt = await load({ plan: basePlan.id, allowMultiplePlans: false }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain(`tim set ${basePlan.id} --planned`);
      expect(messageText).not.toContain('child plan subagents already marked');
    });
  });

  describe('re-planning section', () => {
    test.each([
      { name: 'loadResearchPrompt', load: loadResearchPrompt },
      { name: 'loadGeneratePrompt', load: loadGeneratePrompt },
    ])('$name includes the planned time for a planned plan', async ({ load }) => {
      await writePlanFile(planPath, {
        ...basePlan,
        status: 'pending',
        planGeneratedAt: '2026-01-02T03:04:05.000Z',
      });

      const prompt = await load({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText.split('# Re-planning\n')).toHaveLength(2);
      expect(messageText).toContain(
        'Initial planning for this plan was already done at 2026-01-02T03:04:05.000Z.'
      );
      expect(messageText).toContain('## Changes Made During Implementation');
      expect(messageText).toContain('Do not change the structured `tasks` list');
      expect(messageText.indexOf('# Re-planning')).toBeGreaterThan(
        messageText.indexOf('# Project Description')
      );
      expect(messageText.indexOf('# Re-planning')).toBeLessThan(messageText.indexOf('# Workflow'));
    });

    test('loadResearchPrompt puts the section before the plan file section', async () => {
      await writePlanFile(planPath, {
        ...basePlan,
        planGeneratedAt: '2026-01-02T03:04:05.000Z',
      });

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText.indexOf('# Re-planning')).toBeLessThan(messageText.indexOf('# Plan File'));
    });

    test.each([
      { name: 'loadResearchPrompt', load: loadResearchPrompt },
      { name: 'loadGeneratePrompt', load: loadGeneratePrompt },
    ])('$name says "earlier" for a legacy plan with tasks', async ({ load }) => {
      await writePlanFile(planPath, {
        ...basePlan,
        tasks: [{ title: 'Legacy task', description: 'Old work', done: false }],
      });

      const prompt = await load({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('# Re-planning');
      expect(messageText).toContain('Initial planning for this plan was already done earlier.');
    });

    test.each([
      { name: 'loadResearchPrompt', load: loadResearchPrompt },
      { name: 'loadGeneratePrompt', load: loadGeneratePrompt },
    ])('$name omits the section for a stub plan', async ({ load }) => {
      const prompt = await load({ plan: basePlan.id }, context);
      expect(prompt.messages[0]?.content?.text).not.toContain('# Re-planning');
    });

    test('a simple stub plan gets no section', async () => {
      await writePlanFile(planPath, { ...basePlan, simple: true });

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      expect(prompt.messages[0]?.content?.text).not.toContain('# Re-planning');
    });

    test('a simple planned plan gets the section exactly once through the research loader', async () => {
      await writePlanFile(planPath, {
        ...basePlan,
        simple: true,
        planGeneratedAt: '2026-01-02T03:04:05.000Z',
      });

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('## Step 1: Analyze the Codebase');
      expect(messageText.split('# Re-planning\n')).toHaveLength(2);
    });
  });

  test('loadResearchPrompt includes planning instructions from config', async () => {
    const instructionFile = path.join(tmpDir, 'planning.md');
    await writeFile(instructionFile, 'Use phased rollouts and keep scope small.');
    context.config.planning = {
      instructions: path.basename(instructionFile),
    };

    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('# Planning Instructions');
    expect(messageText).toContain('Use phased rollouts and keep scope small.');
    expect(messageText.indexOf('# Planning Instructions')).toBeLessThan(
      messageText.indexOf('# Workflow')
    );
  });

  test('loadResearchPrompt includes Linear child issue guidance for Linear-linked plans', async () => {
    await writePlanFile(planPath, {
      ...basePlan,
      issue: ['https://linear.app/acme/issue/df-3445/split-linked-child-issues'],
    });

    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('linked to Linear issue DF-3445');
    expect(messageText).toContain('linear issue view DF-3445');
    expect(messageText).toContain(
      'linear issue create --no-interactive --assignee self --state Todo --parent DF-3445 --project "<project name>"'
    );
    expect(messageText).toContain('tim set <child-plan-id> --issue "<new-issue-url>"');
    expect(messageText).toContain('### Linear milestones');
    expect(messageText).toContain('linear milestone list --project "<project name>"');
    expect(messageText).toContain(
      'linear milestone create --project "<project name>" --name "<milestone name>"'
    );
    expect(messageText).toContain('pass `--milestone "<assigned milestone name>"`');
    expect(messageText.indexOf('### Linear milestones')).toBeLessThan(
      messageText.indexOf('### Applying an approved split')
    );
  });

  test('loadResearchPrompt includes the configured Linear child issue label', async () => {
    context.config.generate = { linearChildIssueLabel: 'subplan' };
    await writePlanFile(planPath, {
      ...basePlan,
      issue: ['https://linear.app/acme/issue/DF-3445/split-linked-child-issues'],
    });

    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain(
      'linear issue create --no-interactive --assignee self --state Todo --parent DF-3445 --project "<project name>" --label "subplan"'
    );
  });

  test('loadQuestionsPrompt encourages iterative questioning', async () => {
    const prompt = await loadQuestionsPrompt({ plan: basePlan.id }, context);
    const message = prompt.messages[0]?.content;
    expect(message?.text).toContain('ask a batch of about four or five questions at a time');
    expect(message?.text).toContain('number each question clearly');
    expect(message?.text).toContain('one continuous, monotonically increasing sequence');
    expect(message?.text).toContain('first batch 1–5 and the next batch 6–10');
    expect(message?.text).toContain('Do not use AskUserQuestion');
    expect(message?.text).toContain('Initial details about the plan.');
  });

  test('loadGeneratePrompt returns plan context with generation instructions', async () => {
    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const message = prompt.messages[0]?.content;
    expect(message?.text).toContain('Test Plan');
    expect(message?.text).toContain('generate a detailed implementation plan');
    expect(message?.text).toContain('- [ ] Step 4: Finalize the Plan - ');
    expect(message?.text).toContain(
      'Plan files are temporary materialized files under .tim/plans and are not tracked by version control.'
    );
    expect(message?.text).toContain(
      'Do not create a VCS commit for plan-only work because there is nothing to commit.'
    );
    expect(message?.text).toContain(
      'Before you finalize this plan, evaluate whether the work should be split'
    );
    expect(message?.text).toContain('Break the project into phases');
    expect(message?.text).not.toContain('### Linear milestones');
    expect(message?.text).not.toContain('Once again, the project being implemented is');
    expect(message?.text).not.toContain('Generate the complete plan now.');
  });

  test('loadGeneratePrompt lists workflow steps in order with matching checklist', async () => {
    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    const stepTitles = [
      'Analyze the Codebase',
      'Plan Details',
      'Plan Split',
      'Finalize the Plan',
      'Consistency Check',
    ];
    let previousIndex = messageText.indexOf('# Workflow');
    expect(previousIndex).toBeGreaterThan(messageText.indexOf('# Project Description'));
    for (const [index, title] of stepTitles.entries()) {
      expect(messageText).toContain(`- [ ] Step ${index + 1}: ${title} - `);
      const headingIndex = messageText.indexOf(`## Step ${index + 1}: ${title}\n`);
      expect(headingIndex).toBeGreaterThan(previousIndex);
      previousIndex = headingIndex;
    }
  });

  test('loadGeneratePrompt includes planning instructions from config', async () => {
    const instructionPath = path.join(tmpDir, 'planning.md');
    await writeFile(instructionPath, 'Prefer small, composable steps.');
    context.config.planning = {
      instructions: instructionPath,
    };

    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('# Planning Instructions');
    expect(messageText).toContain('Prefer small, composable steps.');
  });

  test('loadGeneratePrompt includes Linear child issue guidance for Linear-linked plans', async () => {
    await writePlanFile(planPath, {
      ...basePlan,
      issue: ['https://linear.app/acme/issue/DF-3445/split-linked-child-issues'],
    });

    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('linked to Linear issue DF-3445');
    expect(messageText).toContain('linear issue view DF-3445');
    expect(messageText).toContain(
      'linear issue create --no-interactive --assignee self --state Todo --parent DF-3445 --project "<project name>"'
    );
    expect(messageText).toContain('tim set <child-plan-id> --issue "<new-issue-url>"');
    expect(messageText).toContain('### Linear milestones');
    expect(messageText).toContain('linear milestone list --project "<project name>"');
    expect(messageText).toContain(
      'linear milestone create --project "<project name>" --name "<milestone name>"'
    );
    expect(messageText).toContain('pass `--milestone "<assigned milestone name>"`');
    expect(messageText.indexOf('### Linear milestones')).toBeLessThan(
      messageText.indexOf('### Applying an approved split')
    );
  });

  test('loadGeneratePrompt includes the configured Linear child issue label', async () => {
    context.config.generate = { linearChildIssueLabel: 'subplan' };
    await writePlanFile(planPath, {
      ...basePlan,
      issue: ['https://linear.app/acme/issue/DF-3445/split-linked-child-issues'],
    });

    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain(
      'linear issue create --no-interactive --assignee self --state Todo --parent DF-3445 --project "<project name>" --label "subplan"'
    );
  });

  describe.each([
    { name: 'loadResearchPrompt', load: loadResearchPrompt, stepNumber: 8 },
    { name: 'loadGeneratePrompt', load: loadGeneratePrompt, stepNumber: 6 },
  ])('$name — Post Plan to Issue step', ({ load, stepNumber }) => {
    const stepTitle = 'Post Plan to Issue';

    test('is the last step and targets each linked issue with its tracker', async () => {
      await writePlanFile(planPath, {
        ...basePlan,
        issue: [
          'https://github.com/acme/app/issues/12',
          'https://linear.app/acme/issue/df-3445/some-title',
          'https://board.deviceflow.com/issues/BF-7',
          'https://tracker.example.com/tickets/5',
        ],
      });

      const prompt = await load({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';
      const step = messageText.split(`## Step ${stepNumber}: ${stepTitle}\n`)[1];

      expect(step).toBeDefined();
      expect(step).not.toContain(`## Step ${stepNumber + 1}:`);
      expect(step).toContain('gh issue comment "https://github.com/acme/app/issues/12"');
      expect(step).toContain('linear issue comment add DF-3445 ');
      expect(step).toContain('board thread reply BF-7 ');
      expect(step).toContain('- https://tracker.example.com/tickets/5: ');
      expect(step).toContain('the ordered implementation steps');
      expect(step).toContain('marked planned');
      expect(step).not.toContain('list of tasks');
    });

    test('is omitted when the plan has no linked issue', async () => {
      const prompt = await load({ plan: basePlan.id }, context);
      expect(prompt.messages[0]?.content?.text).not.toContain(stepTitle);
    });
  });

  describe('issueDocPaths — Linked Issue Documents section', () => {
    test('loadResearchPrompt includes linked issue documents section with file paths and transient warning', async () => {
      context.issueDocPaths = [
        '.tim/issue-docs/99999/architecture.md',
        '.tim/issue-docs/99999/api-spec.md',
      ];

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('## Linked Issue Documents');
      expect(messageText).toContain('.tim/issue-docs/99999/architecture.md');
      expect(messageText).toContain('.tim/issue-docs/99999/api-spec.md');
      // Transient/self-contained warning text
      expect(messageText).toContain('temporary');
      expect(messageText).toContain('deleted before this plan is implemented');
      expect(messageText).toContain('copy any information needed for implementation');
      expect(messageText).toContain('self-contained');
    });

    test('loadResearchPrompt omits linked issue documents section when issueDocPaths is absent', async () => {
      // context.issueDocPaths is undefined by default in beforeEach
      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Linked Issue Documents');
    });

    test('loadResearchPrompt omits linked issue documents section when issueDocPaths is empty', async () => {
      context.issueDocPaths = [];

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Linked Issue Documents');
    });

    test('loadGeneratePrompt includes linked issue documents section with file paths and transient warning', async () => {
      context.issueDocPaths = ['.tim/issue-docs/99999/design-doc.md'];

      const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('## Linked Issue Documents');
      expect(messageText).toContain('.tim/issue-docs/99999/design-doc.md');
      expect(messageText).toContain('temporary');
      expect(messageText).toContain('deleted before this plan is implemented');
      expect(messageText).toContain('copy any information needed for implementation');
      expect(messageText).toContain('self-contained');
    });

    test('loadGeneratePrompt omits linked issue documents section when issueDocPaths is absent', async () => {
      const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Linked Issue Documents');
    });
  });

  describe('referenceArtifactPaths — Reference Artifacts section', () => {
    test('loadResearchPrompt includes reference artifacts section with paths and persistence language', async () => {
      context.referenceArtifactPaths = [
        '.tim/reference-artifacts/99999/spec.md',
        '.tim/reference-artifacts/99999/schema.json',
      ];

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('## Reference Artifacts');
      expect(messageText).toContain('.tim/reference-artifacts/99999/spec.md');
      expect(messageText).toContain('.tim/reference-artifacts/99999/schema.json');
      // Persistence language — the opposite of the transient issue-docs section
      expect(messageText).toContain('present at the same paths during execution');
      expect(messageText).not.toContain('temporary');
      expect(messageText).not.toContain('deleted before this plan is implemented');
    });

    test('loadResearchPrompt omits reference artifacts section when referenceArtifactPaths is absent', async () => {
      // context.referenceArtifactPaths is undefined by default in beforeEach
      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Reference Artifacts');
    });

    test('loadResearchPrompt omits reference artifacts section when referenceArtifactPaths is empty', async () => {
      context.referenceArtifactPaths = [];

      const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Reference Artifacts');
    });

    test('loadGeneratePrompt includes reference artifacts section with paths and persistence language', async () => {
      context.referenceArtifactPaths = ['.tim/reference-artifacts/99999/design.md'];

      const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).toContain('## Reference Artifacts');
      expect(messageText).toContain('.tim/reference-artifacts/99999/design.md');
      expect(messageText).toContain('present at the same paths during execution');
    });

    test('loadGeneratePrompt omits reference artifacts section when referenceArtifactPaths is absent', async () => {
      const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
      const messageText = prompt.messages[0]?.content?.text ?? '';

      expect(messageText).not.toContain('## Reference Artifacts');
    });
  });

  test('loadResearchPrompt includes parent plan context when plan has a parent', async () => {
    const parentPath = getMaterializedPlanPath(tmpDir, 99998);
    const doneSiblingPath = getMaterializedPlanPath(tmpDir, 99997);
    const pendingSiblingPath = getMaterializedPlanPath(tmpDir, 99996);
    await mkdir(path.dirname(parentPath), { recursive: true });
    await writePlanFile(parentPath, {
      ...basePlan,
      id: 99998,
      title: 'Parent Plan',
      goal: 'Coordinate the broader feature',
      details: 'Parent-level context that should be visible while generating tasks.',
    });
    await writePlanFile(doneSiblingPath, {
      ...basePlan,
      id: 99997,
      title: 'Done Sibling',
      status: 'done',
      parent: 99998,
    });
    await writePlanFile(pendingSiblingPath, {
      ...basePlan,
      id: 99996,
      title: 'Pending Sibling',
      status: 'pending',
      parent: 99998,
    });
    await writePlanFile(planPath, {
      ...basePlan,
      parent: 99998,
    });

    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('# Parent Plan Context');
    expect(messageText).toContain('Title: Parent Plan');
    expect(messageText).toContain('Goal:\nCoordinate the broader feature');
    expect(messageText).toContain(
      'Details:\nParent-level context that should be visible while generating tasks.'
    );
    expect(messageText).toContain('# Current Plan Context');
    expect(messageText).toContain('Title: Test Plan');
    expect(messageText).toContain('# Sibling Plans');
    expect(messageText).toContain(
      '- Pending Sibling (status: pending, path: .tim/plans/99996.plan.md)'
    );
    expect(messageText).toContain('- Done Sibling (status: done, path: .tim/plans/99997.plan.md)');
  });

  test('loadGeneratePrompt includes parent plan context when plan has a parent', async () => {
    const parentPath = getMaterializedPlanPath(tmpDir, 99998);
    const doneSiblingPath = getMaterializedPlanPath(tmpDir, 99997);
    const pendingSiblingPath = getMaterializedPlanPath(tmpDir, 99996);
    await mkdir(path.dirname(parentPath), { recursive: true });
    await writePlanFile(parentPath, {
      ...basePlan,
      id: 99998,
      title: 'Parent Plan',
      goal: 'Coordinate the broader feature',
      details: 'Parent-level context that should be visible while generating tasks.',
    });
    await writePlanFile(doneSiblingPath, {
      ...basePlan,
      id: 99997,
      title: 'Done Sibling',
      status: 'done',
      parent: 99998,
    });
    await writePlanFile(pendingSiblingPath, {
      ...basePlan,
      id: 99996,
      title: 'Pending Sibling',
      status: 'pending',
      parent: 99998,
    });
    await writePlanFile(planPath, {
      ...basePlan,
      parent: 99998,
    });

    const prompt = await loadGeneratePrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('# Parent Plan Context');
    expect(messageText).toContain('Title: Parent Plan');
    expect(messageText).toContain('# Current Plan Context');
    expect(messageText).toContain('Title: Test Plan');
    expect(messageText).toContain('# Sibling Plans');
    expect(messageText).toContain(
      '- Pending Sibling (status: pending, path: .tim/plans/99996.plan.md)'
    );
    expect(messageText).toContain('- Done Sibling (status: done, path: .tim/plans/99997.plan.md)');
  });

  test('loadResearchPrompt includes DB-only parent and sibling context', async () => {
    await writePlanToDb(
      {
        ...basePlan,
        id: 99998,
        title: 'Parent Plan',
        goal: 'Coordinate the broader feature',
        details: 'Parent-level context stored only in the DB.',
      },
      { cwdForIdentity: tmpDir }
    );
    await writePlanToDb(
      {
        ...basePlan,
        id: 99997,
        title: 'Done Sibling',
        status: 'done',
        parent: 99998,
      },
      { cwdForIdentity: tmpDir }
    );
    await writePlanToDb(
      {
        ...basePlan,
        id: 99996,
        title: 'Pending Sibling',
        status: 'pending',
        parent: 99998,
      },
      { cwdForIdentity: tmpDir }
    );
    await writePlanFile(planPath, {
      ...basePlan,
      parent: 99998,
    });

    const prompt = await loadResearchPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('# Parent Plan Context');
    expect(messageText).toContain('Title: Parent Plan');
    expect(messageText).toContain('Parent-level context stored only in the DB.');
    expect(messageText).toContain('# Sibling Plans');
    expect(messageText).toContain('- Pending Sibling (status: pending)');
    expect(messageText).toContain('- Done Sibling (status: done)');
    expect(messageText).not.toContain('path: 99996-pending-sibling.plan.md');
    expect(messageText).not.toContain('path: 99997-done-sibling.plan.md');
  });

  test('loadPlanPrompt returns plan details and wait instruction', async () => {
    const prompt = await loadPlanPrompt({ plan: basePlan.id }, context);
    const message = prompt.messages[0]?.content;
    expect(message?.text).toContain('Plan ID: 99999');
    expect(message?.text).toContain('Test Plan');
    expect(message?.text).toContain('Wait for your human collaborator');
  });

  test('loadImplementPrompt returns plan details and implementation instruction', async () => {
    const prompt = await loadImplementPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('Plan ID: 99999');
    expect(messageText).toContain('Test Plan');
    expect(messageText).toContain('Load the plan, implement it');
    expect(messageText).toContain('does not have structured tasks');
    expect(messageText).toContain('maps back to the plan markdown');
  });

  test('loadImplementPrompt instructs task-based execution when plan has tasks', async () => {
    await writePlanFile(planPath, {
      ...basePlan,
      tasks: [
        {
          title: 'Implement feature',
          description: 'Build the feature end to end',
          done: false,
        },
      ],
    });

    const prompt = await loadImplementPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain("Follow the plan's tasks and details");
    expect(messageText).toContain('which plan tasks you completed');
    expect(messageText).not.toContain('does not have structured tasks');
  });

  test('loadImplementPrompt uses plan details for a planned plan without tasks', async () => {
    await writePlanFile(planPath, {
      ...basePlan,
      details:
        '## Implementation Guide\n- Step one\n\n### Acceptance Criteria\n- Works\n\n## Acceptance Scenarios\n- User can use it',
      tasks: [],
      planGeneratedAt: '2026-01-01T00:00:00.000Z',
    });

    const prompt = await loadImplementPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('planned without structured tasks');
    expect(messageText).toContain(
      'implementation guide, acceptance criteria, and acceptance scenarios'
    );
    expect(messageText).toContain(
      'maps back to the implementation guide, acceptance criteria, and acceptance scenarios'
    );
  });

  test('loadImplementPrompt falls back to the title when plan has no tasks or details', async () => {
    await writePlanFile(planPath, {
      ...basePlan,
      title: 'Add export button',
      details: undefined,
      tasks: [],
      simple: true,
    });

    const prompt = await loadImplementPrompt({ plan: basePlan.id }, context);
    const messageText = prompt.messages[0]?.content?.text ?? '';

    expect(messageText).toContain('Title: Add export button');
    expect(messageText).toContain('does not have structured tasks or details');
    expect(messageText).toContain('Use the plan title as the primary direction');
    expect(messageText).toContain('satisfies the plan title');
  });

  test('mcpUpdatePlanTasks updates plan with structured data', async () => {
    const args = generateTasksParameters.parse({
      plan: basePlan.id,
      goal: 'Ship a high-quality feature',
      details: 'Updated details about the plan.',
      priority: 'high',
      tasks: [
        {
          title: 'Implement core functionality',
          description: 'Build the main feature',
        },
        {
          title: 'Add tests',
          description: 'Ensure coverage',
        },
      ],
    });
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };
    const result = await mcpUpdatePlanTasks(args, context, { log: stubLogger });
    expect(result).toContain('Successfully updated plan');
    expect(result).toContain('2 tasks');

    // Verify the plan was actually updated
    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(2);
    expect(updated.tasks[0]?.title).toBe('Implement core functionality');
    expect(updated.tasks[0]?.description).toBe('Build the main feature');
    expect(updated.tasks[1]?.title).toBe('Add tests');
    expect(updated.tasks[1]?.description).toBe('Ensure coverage');
    expect(updated.details).toContain('Updated details about the plan.');
    expect(updated.priority).toBe('high');
  });

  test('mcpGetPlan retrieves plan details', async () => {
    const args = getPlanParameters.parse({ plan: basePlan.id });
    const result = await mcpGetPlan(args, context);
    expect(result).toContain('Plan ID: 99999');
    expect(result).toContain('Test Plan');
    expect(result).toContain('Ship a high-quality feature');
    expect(result).toContain('Initial details about the plan.');
    expect(result).toContain('Status: done');
    expect(result).toContain('Priority: medium');
  });

  test('mcpUpdatePlanTasks adds delimiters on first update', async () => {
    const args = generateTasksParameters.parse({
      plan: basePlan.id,
      details: 'First generated details.',
      tasks: [
        {
          title: 'Task 1',
          description: 'Description',
        },
      ],
    });

    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpUpdatePlanTasks(args, context, { log: stubLogger });

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.details).toContain('<!-- tim-generated-start -->');
    expect(updated.details).toContain('<!-- tim-generated-end -->');
    expect(updated.details).toContain('First generated details.');
  });

  test('mcpUpdatePlanTasks replaces content between delimiters on subsequent update', async () => {
    // First update adds delimiters
    const firstArgs = generateTasksParameters.parse({
      plan: basePlan.id,
      details: 'First generated details.',
      tasks: [{ title: 'Task 1', description: 'Description' }],
    });

    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpUpdatePlanTasks(firstArgs, context, { log: stubLogger });

    // Second update replaces content between delimiters
    const secondArgs = generateTasksParameters.parse({
      plan: basePlan.id,
      details: 'Second generated details (updated).',
      tasks: [{ title: 'Task 2', description: 'New description' }],
    });

    await mcpUpdatePlanTasks(secondArgs, context, { log: stubLogger });

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.details).toContain('<!-- tim-generated-start -->');
    expect(updated.details).toContain('<!-- tim-generated-end -->');
    expect(updated.details).toContain('Second generated details (updated).');
    expect(updated.details).not.toContain('First generated details.');
  });

  test('mcpUpdatePlanTasks inserts delimiters before Research section', async () => {
    // Set up plan with research section but no delimiters
    const planWithResearch: PlanSchema = {
      ...basePlan,
      details: `Initial details about the plan.

## Research

### Key Findings
- Found relevant authentication module`,
    };
    await writePlanFile(planPath, planWithResearch);

    // Update with new generated details
    const args = generateTasksParameters.parse({
      plan: basePlan.id,
      details: 'New generated details.',
      tasks: [{ title: 'Task 1', description: 'Description' }],
    });

    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpUpdatePlanTasks(args, context, { log: stubLogger });

    // Verify delimiters were inserted before Research section
    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.details).toContain('<!-- tim-generated-start -->');
    expect(updated.details).toContain('<!-- tim-generated-end -->');
    expect(updated.details).toContain('New generated details.');
    expect(updated.details).toContain('## Research');
    expect(updated.details).toContain('Found relevant authentication module');

    // Verify order: generated content comes before research
    const generatedEndIndex = updated.details!.indexOf('<!-- tim-generated-end -->');
    const researchIndex = updated.details!.indexOf('## Research');
    expect(generatedEndIndex).toBeLessThan(researchIndex);
  });

  test('mcpUpdatePlanTasks preserves research section across multiple updates', async () => {
    // Set up plan with research section
    const planWithResearch: PlanSchema = {
      ...basePlan,
      details: `Initial details.

## Research

### Key Findings
- Important research data that should be preserved`,
    };
    await writePlanFile(planPath, planWithResearch);

    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    // First update
    await mcpUpdatePlanTasks(
      generateTasksParameters.parse({
        plan: basePlan.id,
        details: 'First update.',
        tasks: [{ title: 'Task 1', description: 'Desc' }],
      }),
      context,
      { log: stubLogger }
    );

    let updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.details).toContain('First update.');
    expect(updated.details).toContain('## Research');
    expect(updated.details).toContain('Important research data that should be preserved');

    // Second update - research should still be preserved
    await mcpUpdatePlanTasks(
      generateTasksParameters.parse({
        plan: basePlan.id,
        details: 'Second update.',
        tasks: [{ title: 'Task 2', description: 'Desc' }],
      }),
      context,
      { log: stubLogger }
    );

    updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.details).toContain('Second update.');
    expect(updated.details).not.toContain('First update.');
    expect(updated.details).toContain('## Research');
    expect(updated.details).toContain('Important research data that should be preserved');
  });

  // Tests for unified mcpManagePlanTask function
  test('mcpManagePlanTask with action=add creates task with metadata', async () => {
    const args = managePlanTaskParameters.parse({
      plan: basePlan.id,
      action: 'add',
      title: 'Investigate issue',
      description: 'Reproduce the bug and identify the failing component.',
      files: ['src/issues.ts'],
      docs: ['docs/triage.md'],
    });

    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    const result = await mcpManagePlanTask(args, context, { log: stubLogger });
    expect(result).toContain('Added task "Investigate issue"');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    const task = updated.tasks[0];
    expect(task?.title).toBe('Investigate issue');
    expect(task?.description).toContain('Reproduce the bug');
    expect(task?.done).toBeFalsy();
  });

  test('mcpManagePlanTask with action=remove deletes by title and reports shifts', async () => {
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'First Task',
        description: 'Initial task',
      }),
      context,
      { log: stubLogger }
    );
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Follow-up Task',
        description: 'Secondary task',
      }),
      context,
      { log: stubLogger }
    );

    const result = await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'remove',
        taskTitle: 'first',
      }),
      context,
      { log: stubLogger }
    );

    expect(result).toContain('Removed task "First Task"');
    expect(result).toContain('have shifted');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    expect(updated.tasks[0]?.title).toBe('Follow-up Task');
  });

  test('mcpManagePlanTask with action=remove errors on missing selectors', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Existing Task',
        description: 'Something to remove',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'remove',
        }),
        context
      )
    ).rejects.toThrow('Provide either taskTitle or taskIndex to remove a task.');
  });

  test('mcpManagePlanTask with action=update modifies task title by title selector', async () => {
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Original Task',
        description: 'Original description',
      }),
      context,
      { log: stubLogger }
    );

    const result = await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'update',
        taskTitle: 'original',
        title: 'Updated Task Title',
      }),
      context,
      { log: stubLogger }
    );

    expect(result).toContain('Updated task "Original Task"');
    expect(result).toContain('title to "Updated Task Title"');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    expect(updated.tasks[0]?.title).toBe('Updated Task Title');
    expect(updated.tasks[0]?.description).toBe('Original description');
  });

  test('mcpManagePlanTask with action=update modifies description by index', async () => {
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task Title',
        description: 'Original description',
      }),
      context,
      { log: stubLogger }
    );

    const result = await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'update',
        taskIndex: 1, // 1-based index
        description: 'Updated description with more details',
      }),
      context,
      { log: stubLogger }
    );

    expect(result).toContain('Updated task "Task Title"');
    expect(result).toContain('description');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    expect(updated.tasks[0]?.title).toBe('Task Title');
    expect(updated.tasks[0]?.description).toBe('Updated description with more details');
  });

  test('mcpManagePlanTask with action=update modifies done status', async () => {
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task to Complete',
        description: 'Task description',
      }),
      context,
      { log: stubLogger }
    );

    const result = await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'update',
        taskTitle: 'complete',
        done: true,
      }),
      context,
      { log: stubLogger }
    );

    expect(result).toContain('Updated task "Task to Complete"');
    expect(result).toContain('done status to true');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    expect(updated.tasks[0]?.done).toBeTruthy();
  });

  test('mcpManagePlanTask with action=update modifies multiple fields at once', async () => {
    const stubLogger = {
      debug() {},
      error() {},
      info() {},
      warn() {},
    };

    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Multi-update Task',
        description: 'Original description',
      }),
      context,
      { log: stubLogger }
    );

    const result = await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'update',
        taskIndex: 1, // 1-based index
        title: 'Updated Title',
        description: 'Updated description',
        done: true,
      }),
      context,
      { log: stubLogger }
    );

    expect(result).toContain('Updated task "Multi-update Task"');
    expect(result).toContain('title to "Updated Title"');
    expect(result).toContain('description');
    expect(result).toContain('done status to true');

    const updated = await readPlanFile(getMaterializedPlanPath(tmpDir, basePlan.id));
    expect(updated.tasks).toHaveLength(1);
    expect(updated.tasks[0]?.title).toBe('Updated Title');
    expect(updated.tasks[0]?.description).toBe('Updated description');
    expect(updated.tasks[0]?.done).toBeTruthy();
  });

  test('mcpManagePlanTask with action=update errors when no update fields provided', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          taskIndex: 1, // 1-based index
        }),
        context
      )
    ).rejects.toThrow(
      'At least one of newTitle, newDescription, or done must be provided to update a task.'
    );
  });

  test('mcpManagePlanTask with action=update errors when task title not found', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Existing Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          taskTitle: 'nonexistent',
          title: 'Updated',
        }),
        context
      )
    ).rejects.toThrow('No task found with title containing "nonexistent"');
  });

  test('mcpManagePlanTask with action=update errors when index out of bounds', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          taskIndex: 5,
          title: 'Updated',
        }),
        context
      )
    ).rejects.toThrow('Task index 5 is out of bounds');
  });

  test('mcpManagePlanTask with action=update errors on empty title', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          taskIndex: 1, // 1-based index
          title: '   ',
        }),
        context
      )
    ).rejects.toThrow('New task title cannot be empty');
  });

  test('mcpManagePlanTask with action=update errors on empty description', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          taskIndex: 1, // 1-based index
          description: '   ',
        }),
        context
      )
    ).rejects.toThrow('New task description cannot be empty');
  });

  test('mcpManagePlanTask with action=update errors on missing selectors', async () => {
    await mcpManagePlanTask(
      managePlanTaskParameters.parse({
        plan: basePlan.id,
        action: 'add',
        title: 'Task',
        description: 'Description',
      }),
      context
    );

    await expect(
      mcpManagePlanTask(
        managePlanTaskParameters.parse({
          plan: basePlan.id,
          action: 'update',
          title: 'Updated',
        }),
        context
      )
    ).rejects.toThrow('Provide either taskTitle or taskIndex to update a task');
  });

  test('mcpManagePlanTask with action=add errors when title or description missing', async () => {
    const args = managePlanTaskParameters.parse({
      plan: basePlan.id,
      action: 'add',
      title: 'Only Title',
      // description is missing
    });

    await expect(mcpManagePlanTask(args, context)).rejects.toThrow(
      'title and description are required for add action'
    );
  });
});

describe('mcpListReadyPlans', () => {
  let tmpDir: string;
  let originalXdgConfigHome: string | undefined;
  let context: GenerateModeRegistrationContext;

  beforeEach(async () => {
    closeDatabaseForTesting();
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tim-mcp-ready-'));
    await Bun.$`git init`.cwd(tmpDir).quiet();
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, '.config');
    clearAllTimCaches();
    mockGetGitRoot.mockResolvedValue(tmpDir);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: `repo-${path.basename(tmpDir)}`,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: tmpDir,
    });

    const config = getDefaultConfig();
    config.paths = { tasks: tmpDir };

    context = {
      config,
      configPath: undefined,
      gitRoot: tmpDir,
    };
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    await rm(tmpDir, { recursive: true, force: true });
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
  });

  // Helper function to create a plan
  async function createPlan(plan: PlanSchema) {
    const planPath = path.join(tmpDir, `${plan.id}-test.plan.md`);
    await writePlanFile(planPath, plan);
  }

  function createdPlanId(result: string): number {
    const match = result.match(/Created plan (\d+)/);
    expect(match).toBeDefined();
    return Number(match![1]);
  }

  // Test 1: Returns all ready plans as JSON
  test('returns all ready plans as JSON', async () => {
    await createPlan({
      id: 1,
      title: 'Ready Plan 1',
      goal: 'Ship feature 1',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: '2025-01-15T10:00:00Z',
      updatedAt: '2025-01-20T10:00:00Z',
    });

    await createPlan({
      id: 2,
      title: 'Ready Plan 2',
      goal: 'Ship feature 2',
      status: 'in_progress',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: '2025-01-16T10:00:00Z',
      updatedAt: '2025-01-21T10:00:00Z',
    });

    const args = listReadyPlansParameters.parse({
      pendingOnly: false,
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(2);
    expect(parsed.plans).toHaveLength(2);

    // High priority should come before medium (descending order: higher priority first)
    expect(parsed.plans[0].id).toBe(1);
    expect(parsed.plans[0].title).toBe('Ready Plan 1');
    expect(parsed.plans[0].priority).toBe('high');
    expect(parsed.plans[0].status).toBe('pending');

    expect(parsed.plans[1].id).toBe(2);
    expect(parsed.plans[1].title).toBe('Ready Plan 2');
    expect(parsed.plans[1].priority).toBe('medium');
    expect(parsed.plans[1].status).toBe('in_progress');
  });

  // Test 2: Respects priority filter
  test('respects priority filter', async () => {
    await createPlan({
      id: 1,
      title: 'High Priority Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      title: 'Low Priority Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 3,
      title: 'Medium Priority Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({
      priority: 'high',
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0].id).toBe(1);
    expect(parsed.plans[0].priority).toBe('high');
  });

  // Test 3: Respects limit parameter
  test('respects limit parameter', async () => {
    // Create 5 ready plans
    for (let i = 1; i <= 5; i++) {
      await createPlan({
        id: i,
        title: `Plan ${i}`,
        goal: 'Ship feature',
        status: 'pending',
        priority: 'medium',
        tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
        dependencies: [],
        createdAt: new Date().toISOString(),
      });
    }

    const args = listReadyPlansParameters.parse({
      limit: 3,
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(3);
    expect(parsed.plans).toHaveLength(3);
  });

  test('applies limit after tag filtering', async () => {
    await createPlan({
      id: 1,
      title: 'UI polish',
      status: 'pending',
      priority: 'urgent',
      tags: ['frontend'],
      tasks: [],
      dependencies: [],
    });

    await createPlan({
      id: 2,
      title: 'Docs refresh',
      status: 'pending',
      priority: 'high',
      tags: ['docs'],
      tasks: [],
      dependencies: [],
    });

    await createPlan({
      id: 3,
      title: 'API hardening',
      status: 'pending',
      priority: 'medium',
      tags: ['backend'],
      tasks: [],
      dependencies: [],
    });

    const args = listReadyPlansParameters.parse({
      limit: 1,
      tags: ['backend'],
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0].id).toBe(3);
    expect(parsed.plans[0].tags).toEqual(['backend']);
  });

  // Test 4: Respects pendingOnly flag
  test('respects pendingOnly flag', async () => {
    await createPlan({
      id: 1,
      title: 'Pending Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      title: 'In Progress Plan',
      goal: 'Ship feature',
      status: 'in_progress',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({
      pendingOnly: true,
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    expect(parsed.plans).toHaveLength(1);
    expect(parsed.plans[0].id).toBe(1);
    expect(parsed.plans[0].status).toBe('pending');
  });

  // Test 5: Returns empty result when no ready plans
  test('returns empty result when no ready plans', async () => {
    // Create only done/cancelled plans
    await createPlan({
      id: 1,
      title: 'Done Plan',
      goal: 'Ship feature',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      title: 'Cancelled Plan',
      goal: 'Ship feature',
      status: 'cancelled',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(0);
    expect(parsed.plans).toHaveLength(0);
  });

  // Test 6: Sorts by priority correctly
  test('sorts by priority correctly', async () => {
    await createPlan({
      id: 1,
      title: 'Low Priority',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'low',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      title: 'Urgent Priority',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'urgent',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 3,
      title: 'High Priority',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 4,
      title: 'Medium Priority',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({
      sortBy: 'priority',
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(4);

    // Verify order: urgent > high > medium > low (descending order: higher priority first)
    expect(parsed.plans[0].id).toBe(2); // urgent
    expect(parsed.plans[1].id).toBe(3); // high
    expect(parsed.plans[2].id).toBe(4); // medium
    expect(parsed.plans[3].id).toBe(1); // low
  });

  // Test 7: Includes all required fields
  test('includes all required fields', async () => {
    await createPlan({
      id: 99,
      title: 'Dependency',
      goal: 'Foundation',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task', description: 'Done', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 1,
      title: 'Test Plan',
      goal: 'Ship a high-quality feature',
      status: 'pending',
      priority: 'high',
      tasks: [
        { title: 'Task 1', description: 'Do task', done: false },
        { title: 'Task 2', description: 'Do task', done: true },
      ],
      dependencies: [99],
      assignedTo: 'alice',
      createdAt: '2025-01-15T10:30:00Z',
      updatedAt: '2025-01-20T14:22:00Z',
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    const plan = parsed.plans[0];

    // Verify all required fields are present
    expect(plan.id).toBe(1);
    expect(plan.title).toBe('Test Plan');
    expect(plan.goal).toBe('Ship a high-quality feature');
    expect(plan.priority).toBe('high');
    expect(plan.status).toBe('pending');
    expect(plan.taskCount).toBe(2);
    expect(plan.completedTasks).toBe(1);
    expect(plan.dependencies).toEqual([99]);
    expect(plan.assignedTo).toBe('alice');
    expect(plan.filename).toBeDefined();
    expect(plan.createdAt).toBe('2025-01-15T10:30:00Z');
    // updatedAt is automatically set by writePlanFile, so just check it exists
    expect(plan.updatedAt).toBeDefined();
  });

  // Test 8: Calculates task counts correctly
  test('calculates task counts correctly', async () => {
    await createPlan({
      id: 1,
      title: 'Test Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'medium',
      tasks: [
        { title: 'Task 1', description: 'Do task', done: false },
        { title: 'Task 2', description: 'Do task', done: true },
        { title: 'Task 3', description: 'Do task', done: false },
        { title: 'Task 4', description: 'Do task', done: true },
        { title: 'Task 5', description: 'Do task', done: true },
      ],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    const plan = parsed.plans[0];

    expect(plan.taskCount).toBe(5);
    expect(plan.completedTasks).toBe(3);
  });

  // Test 9: Handles missing optional fields
  test('handles missing optional fields', async () => {
    await createPlan({
      id: 1,
      goal: 'Test Plan', // No title
      status: 'pending',
      // No priority
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [],
      // No assignedTo
      createdAt: new Date().toISOString(),
      // No updatedAt
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    const plan = parsed.plans[0];

    // Verify optional fields are handled gracefully
    expect(plan.id).toBe(1);
    expect(plan.title).toBe('Test Plan'); // Falls back to goal
    expect(plan.goal).toBe('Test Plan');
    expect(plan.priority).toBeUndefined();
    expect(plan.assignedTo).toBeUndefined();
    // updatedAt is automatically set by writePlanFile even if not provided
    expect(plan.updatedAt).toBeDefined();
    expect(plan.createdAt).toBeDefined();
  });

  // Additional test: Excludes plans with incomplete dependencies
  test('excludes plans with incomplete dependencies', async () => {
    // Create a pending dependency
    await createPlan({
      id: 1,
      title: 'Dependency',
      goal: 'Foundation',
      status: 'pending',
      priority: 'medium',
      tasks: [{ title: 'Task', description: 'Not done', done: false }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create a plan that depends on it
    await createPlan({
      id: 2,
      title: 'Blocked Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    // Only the dependency (plan 1) should be ready, not plan 2
    expect(parsed.count).toBe(1);
    expect(parsed.plans[0].id).toBe(1);
  });

  // Additional test: Shows plans when dependencies are done
  test('shows plans when dependencies are done', async () => {
    // Create done dependencies
    await createPlan({
      id: 1,
      title: 'Dependency 1',
      goal: 'Foundation',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task', description: 'Done', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    await createPlan({
      id: 2,
      title: 'Dependency 2',
      goal: 'Foundation',
      status: 'done',
      priority: 'medium',
      tasks: [{ title: 'Task', description: 'Done', done: true }],
      dependencies: [],
      createdAt: new Date().toISOString(),
    });

    // Create a plan that depends on them
    await createPlan({
      id: 3,
      title: 'Ready Plan',
      goal: 'Ship feature',
      status: 'pending',
      priority: 'high',
      tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
      dependencies: [1, 2],
      createdAt: new Date().toISOString(),
    });

    const args = listReadyPlansParameters.parse({});

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    // Plan 3 should be ready because all dependencies are done
    expect(parsed.count).toBe(1);
    expect(parsed.plans[0].id).toBe(3);
    expect(parsed.plans[0].title).toBe('Ready Plan');
    expect(
      [...(parsed.plans[0].dependencies ?? [])].toSorted((a: number, b: number) => a - b)
    ).toEqual([1, 2]);
  });

  test('filters ready plans by tags using OR logic', async () => {
    await createPlan({
      id: 1,
      title: 'Frontend Work',
      status: 'pending',
      tags: ['frontend'],
      tasks: [],
      dependencies: [],
    });

    await createPlan({
      id: 2,
      title: 'Backend Work',
      status: 'pending',
      tags: ['backend'],
      tasks: [],
      dependencies: [],
    });

    await createPlan({
      id: 3,
      title: 'Ops Work',
      status: 'pending',
      tags: ['ops'],
      tasks: [],
      dependencies: [],
    });

    const args = listReadyPlansParameters.parse({
      tags: ['Frontend', 'ops'],
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(2);
    const ids = parsed.plans.map((plan: { id: number }) => plan.id).toSorted();
    expect(ids).toEqual([1, 3]);
  });

  test('filters ready plans by epic id', async () => {
    await createPlan({
      id: 10,
      title: 'Epic Plan',
      status: 'pending',
      epic: true,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 11,
      title: 'Child Plan',
      status: 'pending',
      parent: 10,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 12,
      title: 'Grandchild Plan',
      status: 'pending',
      parent: 11,
      tasks: [],
      dependencies: [],
    });
    await createPlan({
      id: 13,
      title: 'Unrelated Plan',
      status: 'pending',
      tasks: [],
      dependencies: [],
    });

    const args = listReadyPlansParameters.parse({
      epic: 10,
    });

    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    const ids = parsed.plans.map((plan: { id: number }) => plan.id).toSorted();
    // Auto-linking makes parent plans depend on their children, so only the leaf (12)
    // is ready. Plans 10 and 11 are blocked by their children.
    expect(ids).toEqual([12]);
  });

  test('reloads plan data without manual cache clearing', async () => {
    await createPlan({
      id: 1,
      title: 'Tagged Plan',
      status: 'pending',
      tags: ['frontend'],
      tasks: [],
      dependencies: [],
    });

    const initialArgs = listReadyPlansParameters.parse({ tags: ['frontend'] });
    const initialResult = await mcpListReadyPlans(initialArgs, context);
    const initialParsed = JSON.parse(initialResult);
    expect(initialParsed.count).toBe(1);
    expect(initialParsed.plans[0].tags).toEqual(['frontend']);

    const planPath = path.join(tmpDir, '1-test.plan.md');
    const planData = await readPlanFile(planPath);
    await writePlanFile(planPath, { ...planData, tags: ['ops'] });

    const updatedArgs = listReadyPlansParameters.parse({ tags: ['ops'] });
    const updatedResult = await mcpListReadyPlans(updatedArgs, context);
    const updatedParsed = JSON.parse(updatedResult);
    expect(updatedParsed.count).toBe(1);
    expect(updatedParsed.plans[0].tags).toEqual(['ops']);
  });

  test('includes normalized tags in JSON output', async () => {
    await createPlan({
      id: 1,
      title: 'Tagged Plan',
      status: 'pending',
      tags: ['Frontend', 'backend'],
      tasks: [],
      dependencies: [],
    });

    const args = listReadyPlansParameters.parse({});
    const result = await mcpListReadyPlans(args, context);
    const parsed = JSON.parse(result);

    expect(parsed.count).toBe(1);
    expect(parsed.plans[0].tags).toEqual(['backend', 'frontend']);
  });
});

describe('Helper Functions', () => {
  let tmpDir: string;
  let context: GenerateModeRegistrationContext;
  const originalEnv: Partial<Record<string, string>> = {};

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tim-helpers-'));
    await Bun.$`git init`.cwd(tmpDir).quiet();

    // Isolate config directory to avoid updating real shared storage
    const fakeConfigDir = path.join(tmpDir, 'config');
    await import('node:fs/promises').then((fs) => fs.mkdir(fakeConfigDir, { recursive: true }));

    originalEnv.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    originalEnv.APPDATA = process.env.APPDATA;
    process.env.XDG_CONFIG_HOME = fakeConfigDir;
    delete process.env.APPDATA;

    mockHomedir.mockReturnValue(path.join(tmpDir, 'home'));
    mockGetGitRoot.mockResolvedValue(tmpDir);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: `repo-${path.basename(tmpDir)}`,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: tmpDir,
    });
    mockGenerateNumericPlanId.mockImplementation(async () => {
      const entries = await readdir(tmpDir);
      let maxId = 0;
      for (const entry of entries) {
        const match = entry.match(/^(\d+)[^/]*\.plan\.md$/);
        if (match) {
          maxId = Math.max(maxId, Number(match[1]));
        }
      }
      return maxId + 1;
    });

    const config = getDefaultConfig();
    config.paths = { tasks: tmpDir };

    context = {
      config,
      configPath: undefined,
      gitRoot: tmpDir,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();

    if (originalEnv.XDG_CONFIG_HOME === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalEnv.XDG_CONFIG_HOME;
    }

    if (originalEnv.APPDATA === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalEnv.APPDATA;
    }

    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createPlan(plan: PlanSchema) {
    const planPath = path.join(tmpDir, `${plan.id}-test.plan.md`);
    await writePlanFile(planPath, plan);
  }

  describe('getNextPlanId', () => {
    test('returns a valid ID for empty directory', async () => {
      const { generateNumericPlanId } = await import('../id_utils.js');
      const nextId = await generateNumericPlanId(tmpDir);
      expect(nextId).toBeGreaterThan(0);
    });

    test('returns ID greater than max with existing plans', async () => {
      await createPlan({ id: 1, title: 'Plan 1', status: 'pending', tasks: [] });
      await createPlan({ id: 5, title: 'Plan 5', status: 'pending', tasks: [] });
      await createPlan({ id: 3, title: 'Plan 3', status: 'pending', tasks: [] });

      const { generateNumericPlanId } = await import('../id_utils.js');
      const nextId = await generateNumericPlanId(tmpDir);
      expect(nextId).toBeGreaterThan(5);
    });

    test('handles single plan correctly', async () => {
      await createPlan({ id: 42, title: 'Solo Plan', status: 'pending', tasks: [] });

      const { generateNumericPlanId } = await import('../id_utils.js');
      const nextId = await generateNumericPlanId(tmpDir);
      expect(nextId).toBeGreaterThan(42);
    });
  });
});

describe('mcpCreatePlan', () => {
  let tmpDir: string;
  let originalXdgConfigHome: string | undefined;
  let context: GenerateModeRegistrationContext;

  beforeEach(async () => {
    clearAllTimCaches();
    closeDatabaseForTesting();
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;

    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tim-create-'));
    await Bun.$`git init`.cwd(tmpDir).quiet();
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, '.config');
    clearAllTimCaches();
    mockGetGitRoot.mockResolvedValue(tmpDir);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: `repo-${path.basename(tmpDir)}`,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: tmpDir,
    });

    // Use only the local temp directory contents for plan IDs.
    mockGenerateNumericPlanId.mockImplementation(async () => {
      const entries = await readdir(tmpDir);
      let maxId = 0;
      for (const entry of entries) {
        const match = entry.match(/^(\d+)[^/]*\.plan\.md$/);
        if (match) {
          maxId = Math.max(maxId, Number(match[1]));
        }
      }
      return maxId + 1;
    });

    const config = getDefaultConfig();
    config.paths = { tasks: tmpDir };

    context = {
      config,
      configPath: undefined,
      gitRoot: tmpDir,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    closeDatabaseForTesting();
    await rm(tmpDir, { recursive: true, force: true });
    clearAllTimCaches();
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
  });

  async function createPlan(plan: PlanSchema) {
    const planPath = path.join(tmpDir, `${plan.id}-test.plan.md`);
    await writePlanFile(planPath, plan);
  }

  function createdPlanId(result: string): number {
    const match = result.match(/Created plan (\d+)/);
    expect(match).toBeDefined();
    return Number(match![1]);
  }

  test('creates valid plan file with minimal args', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({
      title: 'Test Plan',
    });

    const result = await mcpCreatePlan(args, context);

    expect(result).toContain('Created plan');
    const planId = createdPlanId(result);
    const { plan } = await resolvePlan(planId, context);

    expect(plan.id).toBe(planId);
    expect(plan.title).toBe('Test Plan');
    expect(plan.status).toBe('pending');
    expect(plan.tasks).toEqual([]);
    expect(plan.dependencies).toEqual([]);
    expect(plan.epic).toBeUndefined();
    expect(plan.temp).toBeUndefined();
    expect(plan.createdAt).toBeDefined();
    expect(plan.updatedAt).toBeDefined();
  });

  test('sets all optional properties correctly', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    await createPlan({ id: 5, title: 'Source Plan', status: 'pending', tasks: [] });
    await createPlan({ id: 10, title: 'Dependency A', status: 'pending', tasks: [] });
    await createPlan({ id: 20, title: 'Dependency B', status: 'pending', tasks: [] });

    const args = createPlanParameters.parse({
      title: 'Feature Plan',
      goal: 'Implement new feature',
      details: '## Overview\nThis is a test plan.',
      priority: 'high',
      dependsOn: [10, 20],
      discoveredFrom: 5,
      assignedTo: 'alice',
      issue: ['https://github.com/org/repo/issues/123'],
      docs: ['docs/feature.md'],
      epic: true,
      temp: false,
    });

    const result = await mcpCreatePlan(args, context);

    expect(result).toContain('Created plan');
    const planId = createdPlanId(result);
    const { plan } = await resolvePlan(planId, context);

    expect(plan.id).toBe(planId);
    expect(plan.title).toBe('Feature Plan');
    expect(plan.goal).toBe('Implement new feature');
    expect(plan.details).toBe('## Overview\nThis is a test plan.');
    expect(plan.priority).toBe('high');
    expect([...(plan.dependencies ?? [])].toSorted((a, b) => a - b)).toEqual([10, 20]);
    expect(plan.discoveredFrom).toBe(5);
    expect(plan.assignedTo).toBe('alice');
    expect(plan.issue).toEqual(['https://github.com/org/repo/issues/123']);
    expect(plan.docs).toEqual(['docs/feature.md']);
    expect(plan.epic).toBe(true);
    expect(plan.temp).toBeUndefined();
  });

  test('maps deprecated container flag to epic', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({
      title: 'Legacy Container Plan',
      container: true,
    });

    const result = await mcpCreatePlan(args, context);

    expect(result).toContain('Created plan');
    const { plan } = await resolvePlan(String(createdPlanId(result)), context);

    expect(plan.title).toBe('Legacy Container Plan');
    expect(plan.epic).toBe(true);
  });

  test('does not override explicit epic when container is true', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({
      title: 'Explicit Epic Plan',
      epic: false,
      container: true,
    });

    const result = await mcpCreatePlan(args, context);

    expect(result).toContain('Created plan');
    const { plan } = await resolvePlan(String(createdPlanId(result)), context);

    expect(plan.title).toBe('Explicit Epic Plan');
    expect(plan.epic).toBeUndefined();
  });

  test('rejects non-boolean container values', async () => {
    const { createPlanParameters } = await import('./generate_mode.js');

    expect(() =>
      createPlanParameters.parse({
        title: 'Invalid Container Plan',
        container: 'false',
      })
    ).toThrow();
  });

  test('accepts tags parameter and normalizes input', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({
      title: 'Tagged Plan',
      tags: ['Frontend', 'backend', ' FRONTEND '],
    });

    const result = await mcpCreatePlan(args, context);
    const { plan } = await resolvePlan(String(createdPlanId(result)), context);
    expect(plan.tags).toEqual(['backend', 'frontend']);
  });

  test('rejects tags that are not in the allowlist', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    context.config.tags = { allowed: ['frontend'] };

    const args = createPlanParameters.parse({
      title: 'Invalid Tags',
      tags: ['backend'],
    });

    await expect(mcpCreatePlan(args, context)).rejects.toThrow('Invalid tag');
  });

  test('updates parent plan when parent specified', async () => {
    await createPlan({
      id: 10,
      title: 'Parent Plan',
      status: 'pending',
      dependencies: [],
      tasks: [],
    });

    // Clear cache to ensure getNextPlanId gets correct value

    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({
      title: 'Child Plan',
      parent: 10,
    });

    const result = await mcpCreatePlan(args, context);
    const planId = createdPlanId(result);

    expect(planId).toBe(11);

    // Parent plan should be modified to maintain bidirectional relationship
    const { plan: parentPlan } = await resolvePlan('10', context);
    expect(parentPlan.dependencies).toContain(11);

    const { plan: childPlan } = await resolvePlan(planId, context);
    expect(childPlan.parent).toBe(10);
  });

  test('generates unique plan IDs for multiple plans', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args1 = createPlanParameters.parse({ title: 'Plan 1' });
    const result1 = await mcpCreatePlan(args1, context);
    expect(createdPlanId(result1)).toBe(1);

    const args2 = createPlanParameters.parse({ title: 'Plan 2' });
    const result2 = await mcpCreatePlan(args2, context);
    expect(createdPlanId(result2)).toBe(2);

    const args3 = createPlanParameters.parse({ title: 'Plan 3' });
    const result3 = await mcpCreatePlan(args3, context);
    expect(createdPlanId(result3)).toBe(3);

    const { plan: plan1 } = await resolvePlan('1', context);
    const { plan: plan2 } = await resolvePlan('2', context);
    const { plan: plan3 } = await resolvePlan('3', context);

    expect(plan1.id).toBe(1);
    expect(plan2.id).toBe(2);
    expect(plan3.id).toBe(3);
  });

  test('returns correct path in response', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: 'My Test Plan' });
    const result = await mcpCreatePlan(args, context);

    expect(result).toBe('Created plan 1');
  });

  test('handles special characters in title for filename', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: 'Fix: Auth & Sessions!' });
    const result = await mcpCreatePlan(args, context);

    expect(createdPlanId(result)).toBe(1);
    const { plan } = await resolvePlan('1', context);
    expect(plan.title).toBe('Fix: Auth & Sessions!');
  });

  test('calls execution logger when provided', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    let loggedInfo = false;
    const stubLogger = {
      debug() {},
      error() {},
      info() {
        loggedInfo = true;
      },
      warn() {},
    };

    const args = createPlanParameters.parse({ title: 'Logged Plan' });
    await mcpCreatePlan(args, context, { log: stubLogger });

    expect(loggedInfo).toBe(true);
  });

  test('sets default values for arrays and booleans', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: 'Minimal Plan' });
    await mcpCreatePlan(args, context);
    const { plan } = await resolvePlan('1', context);

    expect(plan.issue).toEqual([]);
    expect(plan.docs).toEqual([]);
    expect(plan.dependencies).toEqual([]);
    expect(plan.epic).toBeUndefined();
    expect(plan.temp).toBeUndefined();
  });

  test('increments from existing highest ID', async () => {
    await createPlan({
      id: 5,
      title: 'Existing Plan',
      status: 'pending',
      tasks: [],
    });

    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: 'New Plan' });
    const result = await mcpCreatePlan(args, context);

    expect(createdPlanId(result)).toBe(6);
    const { plan } = await resolvePlan('6', context);
    expect(plan.id).toBe(6);
  });

  test('rejects empty title', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: '' });
    await expect(mcpCreatePlan(args, context)).rejects.toThrow('Plan title cannot be empty');
  });

  test('rejects whitespace-only title', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: '   ' });
    await expect(mcpCreatePlan(args, context)).rejects.toThrow('Plan title cannot be empty');
  });

  test('trims whitespace from title', async () => {
    const { mcpCreatePlan, createPlanParameters } = await import('./generate_mode.js');

    const args = createPlanParameters.parse({ title: '  Trimmed Plan  ' });
    const result = await mcpCreatePlan(args, context);

    expect(createdPlanId(result)).toBe(1);
    const { plan } = await resolvePlan('1', context);
    expect(plan.title).toBe('Trimmed Plan');
  });
});

describe('MCP Resources', () => {
  let tmpDir: string;
  let originalXdgConfigHome: string | undefined;
  let context: GenerateModeRegistrationContext;

  beforeEach(async () => {
    closeDatabaseForTesting();
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tim-resources-'));
    await Bun.$`git init`.cwd(tmpDir).quiet();
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, '.config');
    clearAllTimCaches();
    mockGetGitRoot.mockResolvedValue(tmpDir);
    mockGetRepositoryIdentity.mockResolvedValue({
      repositoryId: `repo-${path.basename(tmpDir)}`,
      remoteUrl: 'https://example.com/repo.git',
      gitRoot: tmpDir,
    });

    const config = getDefaultConfig();
    config.paths = { tasks: tmpDir };

    context = {
      config,
      configPath: undefined,
      gitRoot: tmpDir,
    };
  });

  afterEach(async () => {
    closeDatabaseForTesting();
    await rm(tmpDir, { recursive: true, force: true });
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
  });

  async function createPlan(plan: PlanSchema) {
    const planPath = path.join(tmpDir, `${plan.id}-test.plan.md`);
    await writePlanFile(planPath, plan);
  }

  function registerResources() {
    const resources: Array<{ uri: string; load: () => Promise<{ text: string }> }> = [];
    const resourceTemplates: Array<{
      uriTemplate: string;
      load: (args: Record<string, string>) => Promise<{ text: string }>;
    }> = [];

    registerGenerateMode(
      {
        addPrompt: () => {},
        addTool: () => {},
        addResource: (resource: any) => {
          resources.push(resource);
        },
        addResourceTemplate: (resourceTemplate: any) => {
          resourceTemplates.push(resourceTemplate);
        },
      } as any,
      context,
      { registerTools: false }
    );

    return { resources, resourceTemplates };
  }

  describe('tim://plans/list', () => {
    test('includes DB-only plans via the registered resource', async () => {
      await writePlanToDb(
        {
          id: 11,
          title: 'DB Only Plan',
          goal: 'Stored only in the database',
          status: 'pending',
          tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
          dependencies: [],
          filename: '11-db-only.plan.md',
        },
        { cwdForIdentity: tmpDir }
      );

      const { resources } = registerResources();
      const resource = resources.find((entry) => entry.uri === 'tim://plans/list');
      const payload = await resource!.load();
      const parsed = JSON.parse(payload.text);

      expect(parsed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 11,
            title: 'DB Only Plan',
            taskCount: 1,
          }),
        ])
      );
    });

    test('returns all plans with summaries', async () => {
      await createPlan({
        id: 5,
        title: 'Dependency Plan',
        status: 'done',
        tasks: [],
        dependencies: [],
      });

      await createPlan({
        id: 1,
        title: 'Plan 1',
        goal: 'Goal 1',
        status: 'pending',
        priority: 'high',
        tasks: [
          { title: 'Task 1', description: 'Do task', done: false },
          { title: 'Task 2', description: 'Do task', done: true },
        ],
        dependencies: [5],
        assignedTo: 'alice',
        createdAt: '2025-01-15T10:00:00Z',
        updatedAt: '2025-01-20T10:00:00Z',
      });

      await createPlan({
        id: 2,
        title: 'Plan 2',
        goal: 'Goal 2',
        status: 'done',
        priority: 'low',
        tasks: [],
        dependencies: [],
        createdAt: '2025-01-16T10:00:00Z',
        updatedAt: '2025-01-21T10:00:00Z',
      });

      const { plans } = await loadPlansForRepo(tmpDir);

      const planList = Array.from(plans.values()).map((plan) => ({
        id: plan.id,
        title: plan.title,
        goal: plan.goal,
        status: plan.status,
        priority: plan.priority,
        parent: plan.parent,
        dependencies: plan.dependencies,
        assignedTo: plan.assignedTo,
        taskCount: plan.tasks?.length || 0,
        completedTasks: plan.tasks?.filter((t) => t.done).length || 0,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
      }));

      expect(planList).toHaveLength(3);

      const plan1 = planList.find((p) => p.id === 1);
      expect(plan1).toBeDefined();
      expect(plan1?.title).toBe('Plan 1');
      expect(plan1?.goal).toBe('Goal 1');
      expect(plan1?.status).toBe('pending');
      expect(plan1?.priority).toBe('high');
      expect(plan1?.taskCount).toBe(2);
      expect(plan1?.completedTasks).toBe(1);
      expect(plan1?.dependencies).toEqual([5]);
      expect(plan1?.assignedTo).toBe('alice');

      const plan2 = planList.find((p) => p.id === 2);
      expect(plan2).toBeDefined();
      expect(plan2?.title).toBe('Plan 2');
      expect(plan2?.status).toBe('done');
      expect(plan2?.taskCount).toBe(0);
    });

    test('returns valid JSON', async () => {
      await createPlan({
        id: 1,
        title: 'Test Plan',
        status: 'pending',
        tasks: [],
        dependencies: [],
      });

      const { plans } = await loadPlansForRepo(tmpDir);

      const planList = Array.from(plans.values()).map((plan) => ({
        id: plan.id,
        title: plan.title,
        goal: plan.goal,
        status: plan.status,
        priority: plan.priority,
        parent: plan.parent,
        dependencies: plan.dependencies,
        assignedTo: plan.assignedTo,
        taskCount: plan.tasks?.length || 0,
        completedTasks: plan.tasks?.filter((t) => t.done).length || 0,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
      }));

      const jsonOutput = JSON.stringify(planList, null, 2);
      expect(() => JSON.parse(jsonOutput)).not.toThrow();

      const parsed = JSON.parse(jsonOutput);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed).toHaveLength(1);
    });

    test('returns empty array for no plans', async () => {
      const { plans } = await loadPlansForRepo(tmpDir);

      const planList = Array.from(plans.values());
      expect(planList).toHaveLength(0);

      const jsonOutput = JSON.stringify(planList, null, 2);
      const parsed = JSON.parse(jsonOutput);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed).toHaveLength(0);
    });

    test('includes all required fields', async () => {
      await createPlan({
        id: 5,
        title: 'Dependency 5',
        status: 'done',
        tasks: [],
        dependencies: [],
      });
      await createPlan({
        id: 7,
        title: 'Dependency 7',
        status: 'done',
        tasks: [],
        dependencies: [],
      });
      await createPlan({
        id: 10,
        title: 'Parent 10',
        status: 'pending',
        tasks: [],
        dependencies: [],
      });

      await createPlan({
        id: 1,
        title: 'Complete Plan',
        goal: 'Test Goal',
        status: 'in_progress',
        priority: 'urgent',
        parent: 10,
        tasks: [
          { title: 'Task 1', description: 'Do task', done: false },
          { title: 'Task 2', description: 'Do task', done: true },
        ],
        dependencies: [5, 7],
        assignedTo: 'bob',
        createdAt: '2025-01-15T10:00:00Z',
      });

      const { plans } = await loadPlansForRepo(tmpDir);

      const planList = Array.from(plans.values()).map((plan) => ({
        id: plan.id,
        title: plan.title,
        goal: plan.goal,
        status: plan.status,
        priority: plan.priority,
        parent: plan.parent,
        dependencies: plan.dependencies,
        assignedTo: plan.assignedTo,
        taskCount: plan.tasks?.length || 0,
        completedTasks: plan.tasks?.filter((t) => t.done).length || 0,
        createdAt: plan.createdAt,
        updatedAt: plan.updatedAt,
      }));

      const plan = planList[0];
      expect(plan).toBeDefined();
      expect(plan?.id).toBe(1);
      expect(plan?.title).toBe('Complete Plan');
      expect(plan?.goal).toBe('Test Goal');
      expect(plan?.status).toBe('in_progress');
      expect(plan?.priority).toBe('urgent');
      expect(plan?.parent).toBe(10);
      expect(plan?.dependencies).toEqual([5, 7]);
      expect(plan?.assignedTo).toBe('bob');
      expect(plan?.taskCount).toBe(2);
      expect(plan?.completedTasks).toBe(1);
      expect(plan?.createdAt).toBe('2025-01-15T10:00:00Z');
      expect(plan?.updatedAt).toBeDefined(); // updatedAt is automatically set by writePlanFile
    });
  });

  describe('tim://plans/{planId}', () => {
    test('returns specific plan by ID', async () => {
      await createPlan({
        id: 42,
        title: 'Specific Plan',
        goal: 'Specific Goal',
        details: 'Detailed information',
        status: 'pending',
        priority: 'medium',
        tasks: [{ title: 'Task 1', description: 'Do task', done: false }],
        dependencies: [],
        createdAt: '2025-01-15T10:00:00Z',
        updatedAt: '2025-01-20T10:00:00Z',
      });

      const { plan } = await resolvePlan('42', context);

      expect(plan.id).toBe(42);
      expect(plan.title).toBe('Specific Plan');
      expect(plan.goal).toBe('Specific Goal');
      expect(plan.details).toBe('Detailed information');
      expect(plan.status).toBe('pending');
      expect(plan.priority).toBe('medium');
      expect(plan.tasks).toHaveLength(1);
    });

    test('returns specific plan by file path', async () => {
      await createPlan({
        id: 10,
        title: 'Path Plan',
        status: 'pending',
        tasks: [],
      });

      const { plan } = await resolvePlan('10', context);

      expect(plan.id).toBe(10);
      expect(plan.title).toBe('Path Plan');
    });

    test('returns valid JSON', async () => {
      await createPlan({
        id: 1,
        title: 'JSON Plan',
        status: 'pending',
        tasks: [],
      });

      const { plan } = await resolvePlan('1', context);
      const jsonOutput = JSON.stringify(plan, null, 2);

      expect(() => JSON.parse(jsonOutput)).not.toThrow();

      const parsed = JSON.parse(jsonOutput);
      expect(parsed.id).toBe(1);
      expect(parsed.title).toBe('JSON Plan');
    });

    test('throws error for invalid plan ID', async () => {
      await expect(resolvePlan('999', context)).rejects.toThrow();
    });

    test('includes full plan details', async () => {
      await createPlan({ id: 3, title: 'Discovery Source', status: 'pending', tasks: [] });
      await createPlan({ id: 5, title: 'Parent Plan', status: 'pending', tasks: [] });
      await createPlan({ id: 10, title: 'Dependency A', status: 'pending', tasks: [] });
      await createPlan({ id: 20, title: 'Dependency B', status: 'pending', tasks: [] });

      await createPlan({
        id: 1,
        title: 'Detailed Plan',
        goal: 'Complete Goal',
        details: '## Overview\nThis is detailed.',
        status: 'in_progress',
        priority: 'high',
        parent: 5,
        tasks: [
          { title: 'Task 1', description: 'First task', done: true },
          { title: 'Task 2', description: 'Second task', done: false },
        ],
        dependencies: [10, 20],
        discoveredFrom: 3,
        assignedTo: 'charlie',
        issue: ['https://github.com/org/repo/issues/1'],
        docs: ['docs/plan.md'],
        epic: false,
        temp: true,
        createdAt: '2025-01-15T10:00:00Z',
        updatedAt: '2025-01-20T10:00:00Z',
      });

      const { plan } = await resolvePlan('1', context);

      expect(plan.id).toBe(1);
      expect(plan.title).toBe('Detailed Plan');
      expect(plan.goal).toBe('Complete Goal');
      expect(plan.details).toContain('## Overview');
      expect(plan.status).toBe('in_progress');
      expect(plan.priority).toBe('high');
      expect(plan.parent).toBe(5);
      expect(plan.tasks).toHaveLength(2);
      expect([...(plan.dependencies ?? [])].toSorted((a, b) => a - b)).toEqual([10, 20]);
      expect(plan.discoveredFrom).toBe(3);
      expect(plan.assignedTo).toBe('charlie');
      expect(plan.issue).toEqual(['https://github.com/org/repo/issues/1']);
      expect(plan.docs).toEqual(['docs/plan.md']);
      expect(plan.epic).toBeUndefined();
      expect(plan.temp).toBe(true);
    });
  });

  describe('tim://plans/ready', () => {
    test('includes DB-only ready plans via the registered resource', async () => {
      await writePlanToDb(
        {
          id: 1,
          title: 'Done Dependency',
          status: 'done',
          tasks: [],
          dependencies: [],
          filename: '1-done-dependency.plan.md',
        },
        { cwdForIdentity: tmpDir }
      );
      await writePlanToDb(
        {
          id: 2,
          title: 'DB Ready Plan',
          status: 'pending',
          priority: 'high',
          tasks: [{ title: 'Task', description: 'Do it', done: false }],
          dependencies: [1],
          filename: '2-db-ready.plan.md',
        },
        { cwdForIdentity: tmpDir }
      );

      const { resources } = registerResources();
      const resource = resources.find((entry) => entry.uri === 'tim://plans/ready');
      const payload = await resource!.load();
      const parsed = JSON.parse(payload.text);

      expect(parsed.count).toBe(1);
      expect(parsed.plans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 2,
            title: 'DB Ready Plan',
            filename: '',
          }),
        ])
      );
    });

    test('filters by dependencies and status', async () => {
      // Create done dependency
      await createPlan({
        id: 1,
        title: 'Done Dependency',
        status: 'done',
        tasks: [],
        dependencies: [],
      });

      // Create pending dependency (not done, has tasks)
      await createPlan({
        id: 2,
        title: 'Pending Dependency',
        status: 'pending',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [],
      });

      // Create ready plan (depends on done plan)
      await createPlan({
        id: 3,
        title: 'Ready Plan',
        status: 'pending',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [1],
      });

      // Create blocked plan (depends on pending plan)
      await createPlan({
        id: 4,
        title: 'Blocked Plan',
        status: 'pending',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [2],
      });

      // Create done plan (should not be ready)
      await createPlan({
        id: 5,
        title: 'Done Plan',
        status: 'done',
        tasks: [],
        dependencies: [],
      });

      const { filterAndSortReadyPlans } = await import('../ready_plans.js');
      const { plans } = await loadPlansForRepo(tmpDir);

      const readyPlans = filterAndSortReadyPlans(plans, {
        pendingOnly: false,
        sortBy: 'priority',
      });

      // Should include plans 2 and 3
      // Plan 2 has no dependencies and has tasks (ready)
      // Plan 3 depends on plan 1 which is done and has tasks (ready)
      // Plan 4 depends on plan 2 which is pending (blocked)
      const readyIds = readyPlans.map((p) => p.id);
      expect(readyIds).toContain(2);
      expect(readyIds).toContain(3);
      expect(readyIds).not.toContain(1); // done
      expect(readyIds).not.toContain(4); // blocked
      expect(readyIds).not.toContain(5); // done
    });

    test('returns valid JSON', async () => {
      await createPlan({
        id: 1,
        title: 'Ready Plan',
        status: 'pending',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [],
      });

      const { filterAndSortReadyPlans, formatReadyPlansAsJson } = await import('../ready_plans.js');
      const { plans } = await loadPlansForRepo(tmpDir);

      const readyPlans = filterAndSortReadyPlans(plans, {
        pendingOnly: false,
        sortBy: 'priority',
      });

      const enrichedPlans = readyPlans.map((plan) => {
        return {
          ...plan,
          filename: plans.get(plan.id)?.filename || '',
        };
      });

      const jsonOutput = formatReadyPlansAsJson(enrichedPlans, { gitRoot: context.gitRoot });

      expect(() => JSON.parse(jsonOutput)).not.toThrow();

      const parsed = JSON.parse(jsonOutput);
      expect(parsed.count).toBe(1);
      expect(parsed.plans).toHaveLength(1);
    });

    test('returns empty result when no ready plans', async () => {
      await createPlan({
        id: 1,
        title: 'Done Plan',
        status: 'done',
        tasks: [],
        dependencies: [],
      });

      await createPlan({
        id: 2,
        title: 'Cancelled Plan',
        status: 'cancelled',
        tasks: [],
        dependencies: [],
      });

      const { filterAndSortReadyPlans, formatReadyPlansAsJson } = await import('../ready_plans.js');
      const { plans } = await loadPlansForRepo(tmpDir);

      const readyPlans = filterAndSortReadyPlans(plans, {
        pendingOnly: false,
        sortBy: 'priority',
      });

      const jsonOutput = formatReadyPlansAsJson(readyPlans, { gitRoot: context.gitRoot });

      const parsed = JSON.parse(jsonOutput);
      expect(parsed.count).toBe(0);
      expect(parsed.plans).toHaveLength(0);
    });

    test('sorts by priority correctly', async () => {
      await createPlan({
        id: 1,
        title: 'Low Priority',
        status: 'pending',
        priority: 'low',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [],
      });

      await createPlan({
        id: 2,
        title: 'Urgent Priority',
        status: 'pending',
        priority: 'urgent',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [],
      });

      await createPlan({
        id: 3,
        title: 'High Priority',
        status: 'pending',
        priority: 'high',
        tasks: [{ title: 'Task', description: 'Do it', done: false }],
        dependencies: [],
      });

      const { filterAndSortReadyPlans } = await import('../ready_plans.js');
      const { plans } = await loadPlansForRepo(tmpDir);

      const readyPlans = filterAndSortReadyPlans(plans, {
        pendingOnly: false,
        sortBy: 'priority',
      });

      expect(readyPlans[0]?.id).toBe(2); // urgent
      expect(readyPlans[1]?.id).toBe(3); // high
      expect(readyPlans[2]?.id).toBe(1); // low
    });
  });
});

describe('MCP tool schema JSON Schema compatibility', () => {
  test('all tool parameter schemas can be converted to JSON Schema', () => {
    const schemas = {
      addPlanTaskParameters,
      removePlanTaskParameters,
      generateTasksParameters,
      getPlanParameters,
      updatePlanDetailsParameters,
      managePlanTaskParameters,
      listReadyPlansParameters,
      createPlanParameters,
    };

    for (const [name, schema] of Object.entries(schemas)) {
      expect(() => {
        const jsonSchema = z.toJSONSchema(schema, {
          target: 'draft-7',
          io: 'input',
        });
        // Ensure the conversion actually produced a schema object
        expect(jsonSchema).toBeDefined();
        expect(typeof jsonSchema).toBe('object');
        expect(jsonSchema).toHaveProperty('type');
      }).not.toThrow();
    }
  });

  test('each tool schema converts to valid JSON Schema structure', () => {
    const schemas = [
      { name: 'addPlanTaskParameters', schema: addPlanTaskParameters },
      { name: 'removePlanTaskParameters', schema: removePlanTaskParameters },
      { name: 'generateTasksParameters', schema: generateTasksParameters },
      { name: 'getPlanParameters', schema: getPlanParameters },
      { name: 'updatePlanDetailsParameters', schema: updatePlanDetailsParameters },
      { name: 'managePlanTaskParameters', schema: managePlanTaskParameters },
      { name: 'listReadyPlansParameters', schema: listReadyPlansParameters },
      { name: 'createPlanParameters', schema: createPlanParameters },
    ];

    for (const { name, schema } of schemas) {
      const jsonSchema = z.toJSONSchema(schema, {
        target: 'draft-7',
        io: 'input',
      });

      // All parameter schemas should be objects
      expect(jsonSchema.type).toBe('object');

      // Should have properties defined
      expect(jsonSchema).toHaveProperty('properties');
      expect(typeof jsonSchema.properties).toBe('object');

      // Should have a description
      expect(jsonSchema).toHaveProperty('description');
      expect(typeof jsonSchema.description).toBe('string');
    }
  });

  test('createPlanParameters properly handles container/epic fields without transform', () => {
    const jsonSchema = z.toJSONSchema(createPlanParameters, {
      target: 'draft-7',
      io: 'input',
    });

    // Both container and epic should be present in the schema
    expect(jsonSchema.properties).toHaveProperty('container');
    expect(jsonSchema.properties).toHaveProperty('epic');

    // Both should be optional booleans
    expect(jsonSchema.properties.container.type).toBe('boolean');
    expect(jsonSchema.properties.epic.type).toBe('boolean');
  });
});
