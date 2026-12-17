import type { Database } from 'bun:sqlite';

import {
  correctFindingContentHash,
  listCorrectFindings,
  saveCorrectGroups,
  setCorrectFindingLabel,
  upsertCorrectFindings,
} from '../db/correct.js';
import type { CorrectFinding } from './findings.js';

/** A finding on PR `pr` with usable defaults for tests. */
export function createTestFinding(
  id: string,
  pr: number,
  overrides: Partial<CorrectFinding> = {}
): CorrectFinding {
  const prUrl = `https://github.com/owner/repo/pull/${pr}`;
  return {
    key: `thread:${id}`,
    source: 'thread',
    mergedKeys: [],
    occurrenceKey: prUrl,
    prUrl,
    prNumber: pr,
    prAuthor: 'dimfeld',
    baseBranch: 'main',
    headBranch: `branch-${pr}`,
    planUuid: null,
    url: `${prUrl}#discussion_r1`,
    path: `src/${id}.ts`,
    line: '10',
    reviewer: 'bot[bot]',
    origin: 'agent',
    originLocked: true,
    severity: 'minor',
    category: 'bug',
    text: `Finding ${id}`,
    diffHunk: null,
    replies: [],
    reviewedSha: null,
    fixSha: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    outcome: 'unknown',
    outcomeReason: null,
    outcomeSource: 'none',
    outcomeLocked: false,
    ...overrides,
  };
}

/** Store labeled findings and a class that has them. Returns the class ID. */
export function storeTestClass(
  db: Database,
  projectId: number,
  title: string,
  findings: readonly CorrectFinding[]
): number {
  upsertCorrectFindings(db, projectId, findings);
  const keys = new Set(findings.map((finding) => finding.key));
  const stored = listCorrectFindings(db, projectId).filter((finding) => keys.has(finding.key));
  for (const finding of stored) {
    setCorrectFindingLabel(db, {
      findingId: finding.id,
      contentHash: correctFindingContentHash(finding),
      label: title,
      isFinding: true,
    });
  }
  saveCorrectGroups(db, projectId, [
    {
      target: { title, description: `About: ${title}` },
      members: stored.map((finding) => ({ findingId: finding.id, repeatOfFindingId: null })),
    },
  ]);
  const row = db.prepare('SELECT MAX(id) AS id FROM correct_class').get() as { id: number };
  return row.id;
}
