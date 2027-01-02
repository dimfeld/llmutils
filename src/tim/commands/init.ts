// Command handler for 'tim init'
// Sets up a repository with a sample tim configuration file

import * as fs from 'node:fs/promises';
import * as path from 'path';
import { confirm, input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import yaml from 'yaml';
import { log } from '../../logging.js';
import { getCurrentBranchName, getGitRoot } from '../../common/git.js';
import { DEFAULT_EXECUTOR } from '../constants.js';
import type { TimConfigInput } from '../configSchema.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { getDatabase } from '../db/database.js';
import { recordWorkspace } from '../db/workspace.js';
import { getWorkspaceInfoByPath } from '../workspace/workspace_info.js';
import { generateAlphanumericId } from '../id_utils.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getPlanServer } from '../plan_server/mode.js';
import { ensureProjectForWorkspace } from '../plan_server/project.js';
import { getProjectAgentSettings } from '../project_agent/load.js';

interface InitOptions {
  force?: boolean;
  minimal?: boolean;
  yes?: boolean;
  /** False with `--no-project-agent`. */
  projectAgent?: boolean;
}

export async function handleInitCommand(options: InitOptions, _command: any) {
  try {
    // Get git root or use current directory
    const gitRoot = (await getGitRoot()) || process.cwd();
    const configDir = path.join(gitRoot, '.tim', 'config');
    const configPath = path.join(configDir, 'tim.yml');
    const legacyConfigPath = path.join(gitRoot, '.rmfilter', 'config', 'tim.yml');

    // Check if config already exists
    const existingConfigPath = await findExistingConfigPath([configPath, legacyConfigPath]);
    const configExists = existingConfigPath !== null;

    if (configExists && !options.force) {
      log(chalk.yellow('⚠ Configuration file already exists:'), existingConfigPath);
      const shouldOverwrite = options.yes
        ? true
        : await confirm({
            message: 'Do you want to overwrite it?',
            default: false,
          });

      if (!shouldOverwrite) {
        log(chalk.gray('Initialization cancelled.'));
        return;
      }
    }

    // Gather configuration preferences
    let config: TimConfigInput;

    if (options.minimal) {
      // Minimal configuration with just defaults
      config = {
        defaultExecutor: DEFAULT_EXECUTOR,
      };
      log(chalk.blue('Creating minimal configuration...'));
    } else if (options.yes) {
      // Use all defaults without prompting
      config = createDefaultConfig();
      log(chalk.blue('Creating default configuration...'));
    } else {
      // Interactive mode - ask user for preferences
      config = await promptForConfig(gitRoot);
    }

    // Create directory structure
    await fs.mkdir(configDir, { recursive: true });

    // Write configuration file
    const configContent = yaml.stringify(config, {
      lineWidth: 0, // Disable line wrapping
      defaultStringType: 'PLAIN',
    });

    // Add YAML language server comment at the top
    const configWithSchema =
      '# yaml-language-server: $schema=https://raw.githubusercontent.com/dimfeld/llmutils/main/schema/tim-config-schema.json\n\n' +
      configContent;

    await fs.writeFile(configPath, configWithSchema, 'utf-8');
    log(chalk.green('✓ Created configuration file:'), configPath);

    // Update .gitignore
    await updateGitignore(gitRoot);

    await registerPrimaryWorkspace(gitRoot, options.projectAgent);

    // Show success message with next steps
    log(chalk.green('\n✓ Initialization complete!'));
    log(chalk.gray('\nNext steps:'));
    log(chalk.gray('  1. Review and customize the configuration file:'));
    log(chalk.gray(`     ${configPath}`));
    log(chalk.gray('  2. Create your first plan:'));
    log(chalk.gray('     tim add "Your plan title"'));
    log(chalk.gray('  3. Learn more about tim commands:'));
    log(chalk.gray('     tim --help'));
  } catch (err) {
    log(chalk.red('✗ Initialization failed:'), (err as Error).message);
    throw err;
  }
}

async function registerPrimaryWorkspace(gitRoot: string, projectAgent?: boolean): Promise<void> {
  const identity = await getRepositoryIdentity({ cwd: gitRoot });
  // Read the workspace before the project write: for a repository without a remote, the project
  // write already records the primary workspace row.
  const existing = getWorkspaceInfoByPath(identity.gitRoot);

  // With a remote, this creates or promotes the remote-based project. Without a remote, it creates
  // a `local__<uuid>` project (kind `repository`) with the Git root as primary workspace.
  const db = getDatabase();
  const project = await ensureProjectForWorkspace(db, await loadEffectiveConfig(), identity, {
    projectAgent,
  });
  if (projectAgent === false) {
    if (getPlanServer(db)) {
      log(
        chalk.yellow(
          '--no-project-agent has no effect: the tim server holds the project settings. Change the project agent there.'
        )
      );
    } else if (getProjectAgentSettings(db, project.id).enabled) {
      log(
        chalk.yellow(
          '--no-project-agent has no effect on an existing project. Change the project agent in the project settings.'
        )
      );
    }
  }

  if (existing?.workspaceType === 'primary') {
    log(chalk.green('✓ Primary workspace already registered:'), identity.gitRoot);
    return;
  }

  recordWorkspace(db, {
    projectId: project.id,
    taskId: existing?.taskId ?? generateAlphanumericId(),
    workspacePath: identity.gitRoot,
    branch: await getCurrentBranchName(identity.gitRoot),
    workspaceType: 'primary',
  });
  log(chalk.green('✓ Registered primary workspace:'), identity.gitRoot);
}

async function findExistingConfigPath(paths: string[]): Promise<string | null> {
  for (const candidatePath of paths) {
    const exists = await fs
      .access(candidatePath)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      return candidatePath;
    }
  }

  return null;
}

/**
 * Updates or creates .gitignore with required tim entries
 */
async function updateGitignore(gitRoot: string): Promise<void> {
  const gitignorePath = path.join(gitRoot, '.gitignore');
  const requiredEntries = [
    '.tim/reviews',
    '.tim/config/tim.local.yml',
    '.tim/workspaces',
    '.rmfilter/reviews',
    '.rmfilter/config/tim.local.yml',
  ];

  let gitignoreContent = '';
  let exists = false;

  try {
    gitignoreContent = await fs.readFile(gitignorePath, 'utf-8');
    exists = true;
  } catch {
    // File doesn't exist, will create it
  }

  const lines = gitignoreContent.split('\n');
  const existingEntries = new Set(lines.map((line) => line.trim()));
  const entriesToAdd = requiredEntries.filter((entry) => !existingEntries.has(entry));

  if (entriesToAdd.length === 0 && exists) {
    log(chalk.green('✓ .gitignore already contains required entries'));
    return;
  }

  // Add entries with a comment
  const newContent = gitignoreContent ? gitignoreContent.trimEnd() + '\n\n' : '';
  const updatedContent =
    newContent +
    '# tim generated files\n' +
    entriesToAdd.join('\n') +
    (entriesToAdd.length > 0 ? '\n' : '');

  await fs.writeFile(gitignorePath, updatedContent, 'utf-8');

  if (exists) {
    log(chalk.green('✓ Updated .gitignore with tim entries'));
  } else {
    log(chalk.green('✓ Created .gitignore with tim entries'));
  }
}

/**
 * Creates a default configuration object with common settings
 */
function createDefaultConfig(): TimConfigInput {
  return {
    defaultExecutor: DEFAULT_EXECUTOR,
    postApplyCommands: [
      {
        title: 'Format code',
        command: 'bun run format',
        allowFailure: true,
        hideOutputOnSuccess: true,
      },
    ],
    prCreation: {
      draft: true,
    },
    updateDocs: {
      mode: 'after-iteration',
    },
    executors: {
      'claude-code': {
        permissionsMcp: {
          enabled: true,
          autoApproveCreatedFileDeletion: true,
        },
      },
    },
  };
}

/**
 * Prompts the user for configuration preferences interactively
 */
async function promptForConfig(gitRoot: string): Promise<TimConfigInput> {
  log(chalk.blue('Setting up tim configuration...\n'));

  // Ask for default executor
  const executor = await select({
    message: 'Which executor should be used by default?',
    choices: [
      {
        name: 'claude-code - Claude Code',
        value: 'claude-code',
        description: 'Recommended if you use Claude Code',
      },
      {
        name: 'codex-cli - OpenAI Codex',
        value: 'codex-cli',
        description: 'Recommended if you use OpenAI Codex',
      },
    ],
    default: DEFAULT_EXECUTOR,
  });

  // Ask about post-apply commands
  const includePostApply = await confirm({
    message: 'Add a code formatting command to run after changes?',
    default: true,
  });

  const config: TimConfigInput = {
    defaultExecutor: executor,
  };

  const queueWhenDone = await confirm({
    message: 'Queue plans for automatic execution after generation completes?',
    default: false,
  });
  config.generate = { queueWhenDone };

  config.planAutocompleteStatus = await select({
    message: 'What status should parent plans use when all child plans are complete?',
    choices: [
      {
        name: 'needs_review',
        value: 'needs_review',
        description: 'Mark the parent as complete and ready for review',
      },
      {
        name: 'done',
        value: 'done',
        description: 'Mark the parent as done',
      },
    ],
    default: 'needs_review',
  });

  config.quality = await select({
    message: 'What code quality level should agents use?',
    choices: [
      { name: 'production', value: 'production', description: 'Use the full agent workflow' },
      {
        name: 'hobby',
        value: 'hobby',
        description: 'Use an implementer with a light orchestrator review',
      },
    ],
    default: 'production',
  });

  const developmentWorkflow = await select({
    message: 'Which development workflow should agents use?',
    choices: [
      { name: 'pr-based', value: 'pr-based', description: 'Create pull requests' },
      { name: 'trunk-based', value: 'trunk-based', description: 'Use direct integration' },
      { name: 'squash-rebase', value: 'squash-rebase', description: 'Squash and push to main' },
    ],
    default: 'pr-based',
  });
  config.developmentWorkflow = developmentWorkflow;

  const installCommand = await input({
    message: 'What command installs project dependencies? Leave blank to skip.',
    default: await detectInstallCommand(gitRoot),
  });
  if (installCommand.trim()) {
    config.lifecycle = {
      commands: [{ title: 'Install dependencies', command: installCommand.trim() }],
    };
  }

  if (includePostApply) {
    const formatCommand = await input({
      message: 'What command should be used for formatting?',
      default: 'npm run format',
    });

    config.postApplyCommands = [
      {
        title: 'Format code',
        command: formatCommand,
        allowFailure: true,
        hideOutputOnSuccess: true,
      },
    ];
  }

  if (developmentWorkflow !== 'squash-rebase') {
    // Ask about PR creation settings only for workflows that create pull requests.
    const draftPRs = await confirm({
      message: 'Create pull requests as drafts by default?',
      default: true,
    });

    const autoCreatePr = await select({
      message: 'When should agent mode automatically create a pull request?',
      choices: [
        {
          name: 'never',
          value: 'never',
          description: 'Do not create PRs automatically',
        },
        {
          name: 'done',
          value: 'done',
          description: 'Create a PR only when the plan ends in done',
        },
        {
          name: 'needs_review',
          value: 'needs_review',
          description: 'Create a PR only when the plan ends in needs_review',
        },
        {
          name: 'always',
          value: 'always',
          description: 'Create a PR for either done or needs_review completion',
        },
      ],
      default: 'never',
    });

    config.prCreation = {
      draft: draftPRs,
      ...(autoCreatePr === 'never'
        ? {}
        : {
            autoCreatePr: autoCreatePr,
          }),
    };
  }

  return config;
}

async function detectInstallCommand(gitRoot: string): Promise<string> {
  try {
    const packageJson = JSON.parse(await fs.readFile(path.join(gitRoot, 'package.json'), 'utf-8'));
    const manager = packageJson.packageManager?.split('@')[0];
    if (['bun', 'pnpm', 'yarn', 'npm'].includes(manager)) {
      return `${manager} install`;
    }
  } catch {
    // A missing or invalid package.json has no package manager to suggest.
  }

  const lockfiles: [string, string][] = [
    ['bun.lock', 'bun install'],
    ['bun.lockb', 'bun install'],
    ['pnpm-lock.yaml', 'pnpm install'],
    ['yarn.lock', 'yarn install'],
    ['package-lock.json', 'npm install'],
    ['npm-shrinkwrap.json', 'npm install'],
  ];
  for (const [file, command] of lockfiles) {
    if (
      await fs
        .access(path.join(gitRoot, file))
        .then(() => true)
        .catch(() => false)
    ) {
      return command;
    }
  }

  return '';
}
