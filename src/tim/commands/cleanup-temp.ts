// Command handler for 'tim cleanup-temp'
// Deletes all plan files marked as temporary (temp: true)

import * as fs from 'node:fs/promises';
import chalk from 'chalk';
import { log, warn } from '../../logging.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getOrCreateProject } from '../db/project.js';
import { getLegacyAwareSearchDir, resolvePlanPathContext } from '../path_resolver.js';
import { getRepositoryIdentity } from '../assignments/workspace_identifier.js';
import { loadPlansFromDb } from '../plans_db.js';
import { findPlanFileOnDiskAsync } from '../plans/find_plan_file.js';
import { getProjectUuidForId, writePlanDelete } from '../sync/write_router.js';

export async function handleCleanupTempCommand(options: any, command: any) {
  const globalOpts = command.parent.opts();

  // Load the effective configuration
  const config = await loadEffectiveConfig(globalOpts.config);

  // Determine the target directory for plan files
  const pathContext = await resolvePlanPathContext(config);
  const identityCwd = pathContext.configBaseDir ?? pathContext.gitRoot ?? process.cwd();
  const repository = await getRepositoryIdentity({ cwd: identityCwd });
  const configBaseDir = pathContext.configBaseDir ?? repository.gitRoot;
  const gitRoot = pathContext.gitRoot ?? repository.gitRoot;
  const db = getDatabase();
  const project = getOrCreateProject(db, repository.repositoryId, {
    origin: 'discovered',
    remoteUrl: repository.remoteUrl,
    lastGitRoot: repository.gitRoot,
  });
  const projectUuid = getProjectUuidForId(db, project.id);

  const { plans: allPlans } = loadPlansFromDb(
    getLegacyAwareSearchDir(gitRoot, configBaseDir),
    repository.repositoryId
  );

  // Filter plans where temp === true
  const tempPlans = Array.from(allPlans.values()).filter((plan) => plan.temp === true);

  if (tempPlans.length === 0) {
    log(chalk.gray('No temporary plan files found.'));
    return;
  }

  log(chalk.yellow(`Found ${tempPlans.length} temporary plan(s) to delete:`));

  // Delete each temporary plan
  let deletedCount = 0;
  for (const plan of tempPlans) {
    let canRemoveFromDb = false;
    let deletedFile = false;
    const planFile =
      typeof plan.id === 'number' ? await findPlanFileOnDiskAsync(plan.id, gitRoot) : null;

    try {
      if (planFile) {
        await fs.unlink(planFile);
        deletedFile = true;
      }
      canRemoveFromDb = true;
    } catch (err) {
      log(
        chalk.red('  ✗'),
        `Failed to delete: ${planFile ?? `plan ${plan.id}`}`,
        chalk.gray(`- ${err as Error}`)
      );
    }

    if (!canRemoveFromDb) {
      continue;
    }

    try {
      if (!plan.uuid) {
        throw new Error('Plan is missing UUID');
      }
      await writePlanDelete(db, config, projectUuid, { planUuid: plan.uuid });
    } catch (error) {
      warn(
        `Failed to remove plan ${plan.id ?? plan.uuid ?? plan.title ?? 'unknown'} from SQLite: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      continue;
    }

    deletedCount++;
    if (deletedFile) {
      log(chalk.green('  ✓'), `Deleted: ${planFile} (ID: ${plan.id}, Title: "${plan.title}")`);
    } else {
      log(chalk.green('  ✓'), `Removed DB-only temp plan: ${plan.id} (Title: "${plan.title}")`);
    }
  }

  log(chalk.green(`\n✓ Cleanup complete. Deleted ${deletedCount} temporary plan(s).`));
}
