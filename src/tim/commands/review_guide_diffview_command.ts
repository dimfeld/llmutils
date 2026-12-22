import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getCurrentBranchName, getGitRoot } from '../../common/git.js';
import { buildReviewGuideDiffview } from '../../lib/utils/markdown_parser.js';
import { log } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { noReviewGuideMessage } from '../review_guides/lookup.js';
import { getReviewGuide } from '../review_guides/source.js';
import { resolveReviewGuideTarget } from './review_guide_manage.js';

export interface ReviewGuideDiffviewOptions {
  output?: string;
}

export async function handleReviewGuideDiffviewCommand(
  targetArg: string | undefined,
  options: ReviewGuideDiffviewOptions
): Promise<void> {
  const db = getDatabase();
  const cwd = process.cwd();
  const target = await resolveReviewGuideTarget(
    db,
    targetArg?.trim() || (await getCurrentBranch(cwd)),
    cwd
  );
  const { label, title, review, changedPaths } = await getReviewGuide(db, target, 'guide');
  if (!review) {
    throw new Error(
      `${noReviewGuideMessage(label)} Run 'tim review-guide generate <planId>' or 'tim pr review-guide' first.`
    );
  }

  const json = buildReviewGuideDiffview({
    markdown: review.reviewGuide!,
    fallbackTitle: title,
  });
  // New guides show only the changes their prose needs; add the rest from the
  // files stored with the review so the export still covers every change.
  const listedPaths = new Set(json.groups.flatMap((group) => group.files.map((file) => file.path)));
  const otherFiles = changedPaths
    .filter((changedPath) => !listedPaths.has(changedPath))
    .map((changedPath) => ({ path: changedPath }));
  if (otherFiles.length > 0) {
    json.groups.push({
      name: 'Other changes',
      description: 'Changed files that the review guide does not show.',
      files: otherFiles,
    });
  }
  const serialized = JSON.stringify(json, null, 2);
  const outputPath = path.resolve(cwd, options.output ?? 'review-guide.json');

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, serialized, 'utf8');

  log(`Wrote diffview JSON: ${outputPath}`);
}

async function getCurrentBranch(cwd: string): Promise<string> {
  const branch = await getCurrentBranchName(await getGitRoot(cwd));
  if (!branch?.trim()) {
    throw new Error(
      'Cannot resolve review guide target because this checkout appears to be in detached HEAD state or has no current branch. Pass a plan ID, branch, or PR URL explicitly.'
    );
  }
  return branch;
}
