import chalk from 'chalk';
import { table } from 'table';
import {
  constructGitHubRepositoryId,
  parseOwnerRepoFromRepositoryId,
} from '../../common/github/pull_requests.js';
import { getGitRepository } from '../../common/git.js';
import {
  buildDailyDigestSlackPayload,
  postSlackTestMessage,
  resolveDigestReviewGrouping,
  type DigestReviewGroupingOptions,
  type SlackHistorySender,
  type SlackPinSender,
  type SlackPostSender,
  type SlackUpdateSender,
} from '../../common/slack/slack_client.js';
import {
  parseSlackProjectSetting,
  SLACK_PROJECT_SETTING_KEY,
  type SlackProjectSetting,
} from '../../common/slack/slack_project_setting.js';
import { log } from '../../logging.js';
import {
  collectDailyDigestsForWorkspace,
  collectProjectDigest,
  getEligibleDailyDigestWorkspaces,
  getWorkspaceDigestDate,
  runAllDailyDigests,
  runDailyDigestForWorkspace,
  refreshProjectDigestPrs,
  type CollectedProjectDigest,
} from '../../lib/server/daily_digest.js';
import type { DigestEntry, PrDigest } from '../../lib/server/pr_digest.js';
import type { TimConfig } from '../configSchema.js';
import { loadEffectiveConfig } from '../configLoader.js';
import { getDatabase } from '../db/database.js';
import { getProject, type Project } from '../db/project.js';
import { getProjectSetting } from '../db/project_settings.js';
import {
  countClosedPrReviewRequestsPendingNotification,
  markClosedPrReviewRequestsNotified,
} from '../db/pr_review_request_notifications.js';
import {
  getLatestSlackDailyDigestMessageBeforeDate,
  getSameDaySlackDailyDigestMessage,
} from '../db/slack_daily_digest_message.js';
import {
  deleteUserMapping,
  listUserMappings,
  upsertUserMapping,
  type SlackUserMapRow,
} from '../db/slack_user_map.js';
import { writeProjectSettingSet } from '../sync/write_router.js';

interface RootCommandLike {
  parent?: RootCommandLike;
  opts?: () => {
    config?: string;
    dryRun?: boolean;
    pin?: boolean;
    refresh?: boolean;
    refreshConcurrency?: string;
  };
}

interface SlackEnableOptions {
  workspace?: string;
  channel?: string;
}

interface SlackTestOptions extends SlackEnableOptions {
  message?: string;
}

interface SlackMarkClosedNotifiedOptions {
  dryRun?: boolean;
}

interface SlackDigestRunOptions {
  dryRun?: boolean;
}

interface SlackDigestUpdateOptions {
  dryRun?: boolean;
  pin?: boolean;
  refresh?: boolean;
  refreshConcurrency?: string;
}

interface SlackWorkspaceOption {
  workspace?: string;
}

interface SlackMapOptions extends SlackWorkspaceOption {
  display?: string;
}

interface AwaitingReviewDryRunGroup {
  name: string;
  label: string | null;
  entries: DigestEntry[];
}

function getRootOptions(command: RootCommandLike | undefined): { config?: string } {
  let current = command;
  while (current?.parent) {
    current = current.parent;
  }

  return current?.opts?.() ?? {};
}

async function loadConfigForCommand(command: RootCommandLike | undefined): Promise<TimConfig> {
  const rootOptions = getRootOptions(command);
  return await loadEffectiveConfig(rootOptions.config, { cwd: process.cwd() });
}

function getWorkspaceNames(config: TimConfig): string[] {
  return Object.keys(config.slack?.workspaces ?? {}).sort();
}

function formatWorkspaceNames(config: TimConfig): string {
  const workspaceNames = getWorkspaceNames(config);
  return workspaceNames.length > 0 ? workspaceNames.join(', ') : 'none configured';
}

function validateWorkspaceExists(config: TimConfig, workspace: string): void {
  if (config.slack?.workspaces?.[workspace] !== undefined) {
    return;
  }

  throw new Error(
    `Slack workspace "${workspace}" is not configured. Configured Slack workspaces: ${formatWorkspaceNames(config)}.`
  );
}

function requireWorkspaceOption(options: SlackWorkspaceOption): string {
  const workspace = options.workspace?.trim();
  if (!workspace) {
    throw new Error('Missing required option: --workspace <name>');
  }

  return workspace;
}

function requireEnableOptions(options: SlackEnableOptions): { workspace: string; channel: string } {
  const workspace = options.workspace?.trim();
  if (!workspace) {
    throw new Error('Missing required option: --workspace <name>');
  }

  const channel = options.channel?.trim();
  if (!channel) {
    throw new Error('Missing required option: --channel <#channel>');
  }

  return { workspace, channel };
}

function requireTestOptions(options: SlackTestOptions): {
  workspace: string;
  channel: string;
  message: string;
} {
  const { workspace, channel } = requireEnableOptions(options);
  const message =
    options.message?.trim() || `tim Slack test message from ${process.env.USER ?? 'unknown user'}`;

  return { workspace, channel, message };
}

function hasDryRunOption(
  options: { dryRun?: boolean },
  command: RootCommandLike | undefined
): boolean {
  if (options.dryRun === true) {
    return true;
  }

  let current = command;
  while (current) {
    if (current.opts?.().dryRun === true) {
      return true;
    }
    current = current.parent;
  }

  return false;
}

function hasPinOption(options: { pin?: boolean }, command: RootCommandLike | undefined): boolean {
  if (options.pin === true) {
    return true;
  }

  let current = command;
  while (current) {
    if (current.opts?.().pin === true) {
      return true;
    }
    current = current.parent;
  }

  return false;
}

async function resolveCurrentProject(): Promise<Project> {
  const repository = await getGitRepository(process.cwd());
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    throw new Error(
      `Could not resolve the current GitHub repository from origin remote: "${repository}".`
    );
  }

  const db = getDatabase();
  const repositoryId = constructGitHubRepositoryId(owner, repo);
  const project = getProject(db, repositoryId);
  if (!project) {
    throw new Error(`Project not found for current repository: ${owner}/${repo}`);
  }

  return project;
}

/**
 * Like {@link resolveCurrentProject} but returns null instead of throwing when the current
 * directory is not a recognized GitHub repository/project. Used by the dry-run preview, which
 * should still print eligible projects even when run outside a tracked repository.
 */
async function resolveCurrentProjectOrNull(): Promise<Project | null> {
  try {
    return await resolveCurrentProject();
  } catch {
    return null;
  }
}

function formatProjectSetting(setting: SlackProjectSetting | null): string {
  if (!setting) {
    return 'not configured';
  }

  const enabled = setting.enabled === true ? 'enabled' : 'disabled';
  const digest = setting.dailyDigest === true ? 'enabled' : 'disabled';
  const workspace = setting.workspace ?? '(no workspace)';
  const channel = setting.channel ?? '(no channel)';
  return `${enabled}, workspace=${workspace}, channel=${channel}, dailyDigest=${digest}`;
}

function printMappings(mappings: SlackUserMapRow[]): void {
  if (mappings.length === 0) {
    log('No Slack user mappings found.');
    return;
  }

  log(
    table([
      ['Workspace', 'GitHub Login', 'Slack User ID', 'Display'],
      ...mappings.map((mapping) => [
        mapping.workspace,
        mapping.github_login,
        mapping.slack_user_id,
        mapping.slack_display ?? '',
      ]),
    ]).trimEnd()
  );
}

function isDigestEmpty(digest: PrDigest): boolean {
  return (
    digest.approvedUnmerged.length === 0 &&
    digest.staleAwaitingReview.length === 0 &&
    digest.awaitingReviewResponse.length === 0 &&
    digest.otherReadyForReview.length === 0
  );
}

function formatReviewStateVerb(state: string | undefined): string {
  switch (state) {
    case 'CHANGES_REQUESTED':
      return 'requested changes';
    case 'COMMENTED':
      return 'commented';
    case 'APPROVED':
      return 'approved';
    default:
      return 'reviewed';
  }
}

function formatAwaitingResponseLine(entry: DigestEntry): string {
  const reviewer = entry.reviewResponseReviewer ?? 'unknown';
  const verb = formatReviewStateVerb(entry.reviewResponseState);
  const ago = entry.reviewedLabel ? ` ${entry.reviewedLabel} ago` : '';
  return `${formatPrLine(entry)}; ${reviewer} ${verb}${ago}`;
}

/**
 * Renders a leading stacked marker (mirroring the Slack digest) so the dry-run preview flags PRs
 * stacked on another open PR. Empty for non-stacked PRs.
 */
function formatStackedDryRunPrefix(entry: DigestEntry): string {
  return entry.isStacked ? `[stacked] ` : '';
}

function formatDryRunChangeStats(entry: DigestEntry): string {
  if (typeof entry.additions === 'number' && typeof entry.deletions === 'number') {
    return `; changes: +${entry.additions}/-${entry.deletions}`;
  }
  return '';
}

function formatPrLine(entry: DigestEntry): string {
  const approved = entry.approvedLabel ? `; approved: ${entry.approvedLabel} ago` : '';
  const changes = formatDryRunChangeStats(entry);
  return `  - ${formatStackedDryRunPrefix(entry)}#${entry.prNumber} ${entry.title} (author: ${entry.author}${changes}${approved})`;
}

function formatAwaitingReviewLine(entry: DigestEntry): string {
  const reviewers =
    entry.reviewers?.map((reviewer) => `${reviewer.login} (${reviewer.waitedLabel})`).join(', ') ??
    'none';
  return `${formatPrLine(entry)}; waiting on: ${reviewers}`;
}

function partitionAwaitingReviewDryRunGroups(
  entries: ReadonlyArray<DigestEntry>,
  grouping: DigestReviewGroupingOptions
): AwaitingReviewDryRunGroup[] {
  const reviewGroups = grouping.reviewGroups ?? [];
  const groups: AwaitingReviewDryRunGroup[] = reviewGroups.map((group) => ({
    name: group.name,
    label: group.label,
    entries: [],
  }));
  const defaultGroup: AwaitingReviewDryRunGroup = {
    name: grouping.defaultGroupName ?? 'Regular Priority',
    label: null,
    entries: [],
  };

  for (const entry of entries) {
    const labels = entry.labels ?? [];
    const matchIndex = reviewGroups.findIndex((group) => labels.includes(group.label));
    if (matchIndex === -1) {
      defaultGroup.entries.push(entry);
    } else {
      groups[matchIndex]?.entries.push(entry);
    }
  }

  return [...groups, defaultGroup].filter((group) => group.entries.length > 0);
}

function printDigestDryRunProject(
  projectDigest: CollectedProjectDigest,
  grouping: DigestReviewGroupingOptions
): void {
  log(
    `${chalk.bold(projectDigest.repoFullName)} (${projectDigest.workspaceName}/${projectDigest.channel})`
  );

  if (isDigestEmpty(projectDigest.digest)) {
    log('  Would skip: no approved or awaiting-review PRs.');
    return;
  }

  let printedSection = false;
  const printSectionBreak = (): void => {
    if (printedSection) {
      log('');
    }
    printedSection = true;
  };

  if (projectDigest.digest.approvedUnmerged.length > 0) {
    printSectionBreak();
    log('  Approved, not yet merged:');
    for (const entry of projectDigest.digest.approvedUnmerged) {
      log(formatPrLine(entry));
    }
  }

  if (projectDigest.digest.staleAwaitingReview.length > 0) {
    const reviewGroups = grouping.reviewGroups ?? [];
    if (reviewGroups.length === 0) {
      printSectionBreak();
      log('  Awaiting review:');
      for (const entry of projectDigest.digest.staleAwaitingReview) {
        log(formatAwaitingReviewLine(entry));
      }
    } else {
      for (const group of partitionAwaitingReviewDryRunGroups(
        projectDigest.digest.staleAwaitingReview,
        grouping
      )) {
        printSectionBreak();
        const labelSuffix = group.label ? ` (${group.label})` : '';
        log(`  Awaiting review — ${group.name}${labelSuffix}:`);
        for (const entry of group.entries) {
          log(formatAwaitingReviewLine(entry));
        }
      }
    }
  }

  if (projectDigest.digest.awaitingReviewResponse.length > 0) {
    printSectionBreak();
    log('  Awaiting Review Response > 24 hours:');
    for (const entry of projectDigest.digest.awaitingReviewResponse) {
      log(formatAwaitingResponseLine(entry));
    }
  }

  if (projectDigest.digest.otherReadyForReview.length > 0) {
    printSectionBreak();
    log('  Other PRs ready for review for > 3 days:');
    for (const entry of projectDigest.digest.otherReadyForReview) {
      const readyLabel = entry.readyForReviewLabel ?? 'unknown duration';
      const previousReview = entry.previousReviewLabel
        ? `; previous review: ${entry.previousReviewLabel} ago`
        : '; previous review: none';
      log(`${formatPrLine(entry)}; ready for: ${readyLabel}${previousReview}`);
    }
  }
}

function printDigestSlackPayloadDryRun(
  projectDigest: CollectedProjectDigest,
  config: TimConfig,
  workspace: string
): void {
  const payload = buildDailyDigestSlackPayload(
    projectDigest.channel,
    projectDigest.repoFullName,
    projectDigest.digest,
    resolveDigestReviewGrouping(config, workspace)
  );
  log('Slack update payload:');
  log(`  channel: ${payload.channel}`);
  log(`  text: ${payload.text}`);
  log(`  blocks: ${JSON.stringify(payload.blocks, null, 2)}`);
}

function requireDigestEnabledSetting(
  setting: SlackProjectSetting | null,
  repositoryId: string
): { workspace: string; channel: string } {
  const workspace = setting?.workspace?.trim();
  const channel = setting?.channel?.trim();
  if (setting?.enabled !== true || setting.dailyDigest !== true || !workspace || !channel) {
    throw new Error(`Slack daily digest is not enabled for ${repositoryId}.`);
  }

  return { workspace, channel };
}

export async function handleSlackEnableCommand(
  options: SlackEnableOptions,
  command: RootCommandLike | undefined
): Promise<void> {
  const { workspace, channel } = requireEnableOptions(options);
  const config = await loadConfigForCommand(command);
  validateWorkspaceExists(config, workspace);

  const db = getDatabase();
  const project = await resolveCurrentProject();
  const existing = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );
  const setting: SlackProjectSetting = {
    enabled: true,
    workspace,
    channel,
    ...(typeof existing?.dailyDigest === 'boolean' ? { dailyDigest: existing.dailyDigest } : {}),
  };
  await writeProjectSettingSet(
    db,
    config,
    project.id,
    SLACK_PROJECT_SETTING_KEY,
    setting,
    'latest'
  );

  log(chalk.green(`Enabled Slack notifications for ${project.repository_id}.`));
  log(`Workspace: ${workspace}`);
  log(`Channel: ${channel}`);
}

export async function handleSlackDisableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const config = await loadConfigForCommand(command);
  const db = getDatabase();
  const project = await resolveCurrentProject();
  const existing = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );

  // Preserve prior workspace/channel so `tim slack list` still shows the last configured target.
  const nextSetting: SlackProjectSetting = {
    ...existing,
    enabled: false,
    dailyDigest: false,
  };
  await writeProjectSettingSet(
    db,
    config,
    project.id,
    SLACK_PROJECT_SETTING_KEY,
    nextSetting,
    'latest'
  );

  log(chalk.green(`Disabled Slack notifications for ${project.repository_id}.`));
}

export async function handleSlackDigestEnableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const config = await loadConfigForCommand(command);
  const db = getDatabase();
  const project = await resolveCurrentProject();
  const existing = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );

  if (existing?.enabled !== true || !existing.workspace || !existing.channel) {
    throw new Error(
      'Slack daily digest requires Slack notifications to be enabled first with a workspace and channel.'
    );
  }

  validateWorkspaceExists(config, existing.workspace);

  const nextSetting: SlackProjectSetting = {
    ...existing,
    dailyDigest: true,
  };
  await writeProjectSettingSet(
    db,
    config,
    project.id,
    SLACK_PROJECT_SETTING_KEY,
    nextSetting,
    'latest'
  );

  log(chalk.green(`Enabled Slack daily digest for ${project.repository_id}.`));
  log(`Workspace: ${existing.workspace}`);
  log(`Channel: ${existing.channel}`);
}

export async function handleSlackDigestDisableCommand(
  _options: Record<string, never>,
  command: RootCommandLike | undefined
): Promise<void> {
  const config = await loadConfigForCommand(command);
  const db = getDatabase();
  const project = await resolveCurrentProject();
  const existing = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );
  const nextSetting: SlackProjectSetting = {
    ...existing,
    dailyDigest: false,
  };

  await writeProjectSettingSet(
    db,
    config,
    project.id,
    SLACK_PROJECT_SETTING_KEY,
    nextSetting,
    'latest'
  );

  log(chalk.green(`Disabled Slack daily digest for ${project.repository_id}.`));
}

export async function handleSlackDigestRunCommand(
  options: SlackDigestRunOptions,
  command: RootCommandLike | undefined,
  sender?: SlackPostSender
): Promise<void> {
  const config = await loadConfigForCommand(command);
  const db = getDatabase();

  if (hasDryRunOption(options, command)) {
    const nowMs = Date.now();

    // Always include the current project in a dry run, even when its Slack daily digest is not
    // enabled, so it can be previewed before enabling.
    const currentProject = await resolveCurrentProjectOrNull();
    const currentRepoFullName = currentProject
      ? parseOwnerRepoFromRepositoryId(currentProject.repository_id)
      : null;
    const currentRepoKey = currentRepoFullName
      ? `${currentRepoFullName.owner}/${currentRepoFullName.repo}`
      : null;

    log(chalk.bold('Slack daily PR digest dry run'));
    let printedProjectCount = 0;
    const printedRepoFullNames = new Set<string>();

    const eligibleWorkspaces = getEligibleDailyDigestWorkspaces(db, config);
    for (const workspaceName of eligibleWorkspaces) {
      const projectDigests = collectDailyDigestsForWorkspace(db, config, workspaceName, {
        nowMs,
        includeEmpty: true,
        onProjectError: (repositoryId: string, error: unknown): void => {
          log(chalk.yellow(`Failed to compute daily digest for ${repositoryId}: ${String(error)}`));
        },
      });

      let printedSection = false;
      const grouping = resolveDigestReviewGrouping(config, workspaceName);
      for (const projectDigest of projectDigests) {
        if (printedSection) {
          log('');
        }
        printDigestDryRunProject(projectDigest, grouping);
        printedSection = true;
        printedProjectCount += 1;
        printedRepoFullNames.add(projectDigest.repoFullName);
      }
    }

    // If the current project was not already printed (i.e. its daily digest is not enabled), show
    // it anyway so the dry run always reflects the current repository.
    if (currentProject && currentRepoKey && !printedRepoFullNames.has(currentRepoKey)) {
      const projectDigest = collectProjectDigest(db, currentProject, { nowMs });
      if (projectDigest) {
        if (printedProjectCount > 0) {
          log('');
        }
        const grouping = resolveDigestReviewGrouping(config, projectDigest.workspaceName);
        printDigestDryRunProject(projectDigest, grouping);
        printedProjectCount += 1;
      }
    }

    if (printedProjectCount === 0) {
      log('No Slack daily digest-enabled projects with a parseable GitHub repository were found.');
    }
    return;
  }

  await runAllDailyDigests(db, config, { sender });
  log(chalk.green('Ran Slack daily PR digest.'));
}

export async function handleSlackDigestUpdateCommand(
  options: SlackDigestUpdateOptions,
  command: RootCommandLike | undefined,
  updateSender?: SlackUpdateSender,
  pinSender?: SlackPinSender,
  unpinSender?: SlackPinSender,
  sender?: SlackPostSender,
  historySender?: SlackHistorySender
): Promise<void> {
  const config = await loadConfigForCommand(command);
  const db = getDatabase();
  const project = await resolveCurrentProject();
  const ownerRepo = parseOwnerRepoFromRepositoryId(project.repository_id);
  if (!ownerRepo) {
    throw new Error(`Project is not a GitHub repository: ${project.repository_id}`);
  }

  const setting = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );
  const { workspace, channel } = requireDigestEnabledSetting(setting, project.repository_id);
  validateWorkspaceExists(config, workspace);

  const repoFullName = `${ownerRepo.owner}/${ownerRepo.repo}`;
  const nowMs = Date.now();
  // Use the same rule as the scheduled run: update today's message, or post a new one.
  const digestDate = getWorkspaceDigestDate(config, workspace, nowMs);
  const existingMessage = getSameDaySlackDailyDigestMessage(
    db,
    workspace,
    channel,
    repoFullName,
    digestDate
  );
  const previousMessage = existingMessage
    ? undefined
    : getLatestSlackDailyDigestMessageBeforeDate(db, workspace, channel, repoFullName, digestDate);

  const shouldPin = hasPinOption(options, command);
  const shouldRefresh = options.refresh === true || command?.opts?.().refresh === true;
  if (shouldRefresh) {
    const concurrencyOption = options.refreshConcurrency ?? command?.opts?.().refreshConcurrency;
    const concurrency = concurrencyOption === undefined ? 2 : Number(concurrencyOption);
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error('--refresh-concurrency must be a positive integer');
    }
    const refreshedCount = await refreshProjectDigestPrs(db, ownerRepo.owner, ownerRepo.repo, {
      concurrency,
      onProgress: (
        prUrl: string,
        index: number,
        total: number,
        phase: 'start' | 'complete'
      ): void => {
        log(`${phase === 'start' ? 'Refreshing' : 'Refreshed'} PR ${index}/${total}: ${prUrl}`);
      },
    });
    log(
      `Refreshed ${refreshedCount} open ${refreshedCount === 1 ? 'PR' : 'PRs'} for ${repoFullName}.`
    );
  }
  if (hasDryRunOption(options, command)) {
    log(chalk.bold('Slack daily PR digest update dry run'));
    log(`Repository: ${repoFullName}`);
    log(
      `Lookup: workspace=${workspace}, channel=${channel}, repo=${repoFullName}, digestDate=${digestDate}`
    );
    if (existingMessage) {
      log(
        `Stored message: digestDate=${existingMessage.digest_date}, channel=${existingMessage.slack_channel}, ts=${existingMessage.slack_ts}`
      );
      log("Would update today's digest message.");
      if (shouldPin) {
        log("Would pin today's digest message and unpin the previous digest message.");
      }
    } else if (previousMessage) {
      log(
        `Previous message: digestDate=${previousMessage.digest_date}, channel=${previousMessage.slack_channel}, ts=${previousMessage.slack_ts}`
      );
      log(
        chalk.yellow(
          'No digest message found for today; would update the previous message if it is still the latest message in the channel. Otherwise, would post a new message, pin it, and unpin the previous digest message. An empty digest is not posted.'
        )
      );
    } else {
      log(
        chalk.yellow(
          'No digest message found for today; would post a new message, pin it, and unpin the previous digest message. An empty digest is not posted.'
        )
      );
    }

    const projectDigest = collectDailyDigestsForWorkspace(db, config, workspace, {
      nowMs,
      includeEmpty: true,
    }).find((digest) => digest.repoFullName === repoFullName && digest.channel === channel);
    if (projectDigest) {
      printDigestDryRunProject(projectDigest, resolveDigestReviewGrouping(config, workspace));
      log('');
      printDigestSlackPayloadDryRun(projectDigest, config, workspace);
    } else {
      log('No digest-enabled project entry was found for this repository.');
    }
    return;
  }

  if (existingMessage) {
    log(
      `Matched today's message: channel=${existingMessage.slack_channel}, ts=${existingMessage.slack_ts}`
    );
  } else {
    log(
      previousMessage
        ? 'No digest message found for today; updating the previous message if it is still the latest in the channel, or posting a new message.'
        : 'No digest message found for today; posting a new message.'
    );
  }
  await runDailyDigestForWorkspace(db, config, workspace, {
    sender,
    updateSender,
    nowMs,
    skipPrRefresh: true,
    includeEmpty: true,
    repoFullNames: new Set([repoFullName]),
    pinUpdatedExisting: shouldPin,
    pinSender,
    unpinSender,
    historySender,
  });
  log(
    chalk.green(`${existingMessage ? 'Updated' : 'Ran'} Slack daily PR digest for ${repoFullName}.`)
  );
}

export async function handleSlackTestCommand(
  options: SlackTestOptions,
  command: RootCommandLike | undefined,
  sender?: SlackPostSender
): Promise<void> {
  const { workspace, channel, message } = requireTestOptions(options);
  const config = await loadConfigForCommand(command);
  validateWorkspaceExists(config, workspace);

  const result = await postSlackTestMessage({
    config,
    workspace,
    channel,
    message,
    sender,
  });

  if (!result.ok) {
    throw new Error(`Slack test message failed: ${result.error ?? 'unknown error'}`);
  }

  log(chalk.green(`Sent Slack test message to ${channel} in workspace "${workspace}".`));
}

export async function handleSlackMarkClosedNotifiedCommand(
  options: SlackMarkClosedNotifiedOptions
): Promise<void> {
  const db = getDatabase();
  const pendingCount = countClosedPrReviewRequestsPendingNotification(db);

  if (options.dryRun === true) {
    log(
      `Would mark ${pendingCount} pending Slack review-request notification${pendingCount === 1 ? '' : 's'} for closed or merged PRs as already notified.`
    );
    return;
  }

  const markedCount = markClosedPrReviewRequestsNotified(db);
  log(
    chalk.green(
      `Marked ${markedCount} pending Slack review-request notification${markedCount === 1 ? '' : 's'} for closed or merged PRs as already notified.`
    )
  );
}

export async function handleSlackMapCommand(
  githubLogin: string,
  slackUserId: string,
  options: SlackMapOptions,
  command: RootCommandLike | undefined
): Promise<void> {
  const workspace = requireWorkspaceOption(options);
  const config = await loadConfigForCommand(command);
  validateWorkspaceExists(config, workspace);

  upsertUserMapping(getDatabase(), {
    workspace,
    githubLogin,
    slackUserId,
    slackDisplay: options.display,
  });

  log(chalk.green(`Mapped ${githubLogin} to ${slackUserId} in Slack workspace "${workspace}".`));
}

export async function handleSlackUnmapCommand(
  githubLogin: string,
  options: SlackWorkspaceOption,
  command: RootCommandLike | undefined
): Promise<void> {
  const workspace = requireWorkspaceOption(options);
  const config = await loadConfigForCommand(command);
  validateWorkspaceExists(config, workspace);

  const removed = deleteUserMapping(getDatabase(), workspace, githubLogin);
  if (removed) {
    log(chalk.green(`Removed Slack mapping for ${githubLogin} in workspace "${workspace}".`));
    return;
  }

  log(chalk.yellow(`No Slack mapping found for ${githubLogin} in workspace "${workspace}".`));
}

export async function handleSlackListCommand(
  options: SlackWorkspaceOption,
  command: RootCommandLike | undefined
): Promise<void> {
  const db = getDatabase();
  const project = await resolveCurrentProject();
  const setting = parseSlackProjectSetting(
    getProjectSetting(db, project.id, SLACK_PROJECT_SETTING_KEY)
  );
  const workspace = options.workspace?.trim() || undefined;
  if (workspace !== undefined) {
    const config = await loadConfigForCommand(command);
    validateWorkspaceExists(config, workspace);
  }

  log(`Project: ${project.repository_id}`);
  log(`Slack setting: ${formatProjectSetting(setting)}`);
  log('');

  const mappings = listUserMappings(db, workspace);
  printMappings(mappings);
}
