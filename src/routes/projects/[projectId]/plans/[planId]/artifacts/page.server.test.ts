import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { addArtifactByPlanUuid } from '$tim/artifacts/service.js';
import { buildProofArtifactMessage } from '$tim/artifacts/proof.js';
import { openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { getDefaultConfig } from '$tim/configSchema.js';
import { classifyArtifactPreview } from '#lib/utils/artifact_preview.js';
import type { PlanArtifactWithFileState } from '$tim/artifacts/service.js';

const testContext = vi.hoisted(() => ({ db: null as Database | null }));

vi.mock('#lib/server/init.js', () => ({
  getServerContext: async () => {
    if (!testContext.db) throw new Error('Test database was not initialized');
    return { db: testContext.db };
  },
}));

import { load } from './+page.server.js';

function makeArtifact(
  overrides: Partial<PlanArtifactWithFileState> = {}
): PlanArtifactWithFileState {
  return {
    uuid: 'artifact-uuid',
    planUuid: 'plan-uuid',
    projectUuid: 'project-uuid',
    filename: 'artifact.txt',
    mimeType: 'text/plain',
    size: 100,
    sha256: 'sha',
    message: null,
    storagePath: '/tmp/artifact.txt',
    deletedAt: null,
    createdAt: '2026-06-13T00:00:00.000Z',
    updatedAt: '2026-06-13T00:00:00.000Z',
    revision: 1,
    fileExists: true,
    ...overrides,
  };
}

describe('projects/[projectId]/plans/[planId]/artifacts/+page.server', () => {
  test('shows proof evidence as text until a current-run artifact is attached', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-proof-page-test-'));
    const previousDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = path.join(tempDir, 'data');
    const db = openDatabase(':memory:');
    testContext.db = db;
    const project = getOrCreateProject(db, 'proof-page-test', {
      origin: 'created',
      lastGitRoot: tempDir,
    });
    const planUuid = '77777777-7777-4777-8777-777777777777';
    const runId = crypto.randomUUID();
    const olderRunId = crypto.randomUUID();
    nonSyncedUpsertPlan(db, project.id, {
      uuid: planUuid,
      planId: 1,
      title: 'Proof page plan',
      status: 'needs_review',
      epic: false,
    });
    insertProofRun(db, {
      runId,
      planUuid,
      projectId: project.id,
      overall: 'passed',
      result: {
        scenarios: [
          {
            id: 'AS-1',
            source: 'acceptance',
            title: 'Evidence is available',
            checks: [{ title: 'Screenshot', state: 'pass', evidence: ['evidence.png'] }],
            checkedByRunId: runId,
          },
        ],
      },
      checkedCommit: null,
      baseCommit: null,
    });

    const invokeLoad = () =>
      load({ params: { projectId: String(project.id), planId: planUuid } } as never);
    try {
      const withoutArtifact = await invokeLoad();
      expect(withoutArtifact.proofResult?.scenarios[0]?.checks[0]?.missingEvidence).toEqual([
        'evidence.png',
      ]);
      expect(withoutArtifact.artifacts).toEqual([]);

      const oldPath = path.join(tempDir, 'old-evidence.png');
      await fs.writeFile(oldPath, 'older run evidence');
      await addArtifactByPlanUuid({
        db,
        config: getDefaultConfig(),
        planUuid,
        sourcePath: oldPath,
        originalFilename: 'evidence.png',
        message: buildProofArtifactMessage(olderRunId),
      });
      const withOldArtifact = await invokeLoad();
      expect(withOldArtifact.artifacts.map((artifact) => artifact.filename)).toContain(
        'evidence.png'
      );
      expect(withOldArtifact.proofResult?.scenarios[0]?.checks[0]?.missingEvidence).toEqual([
        'evidence.png',
      ]);

      const newPath = path.join(tempDir, 'new-evidence.png');
      await fs.writeFile(newPath, 'current run evidence');
      const currentArtifact = await addArtifactByPlanUuid({
        db,
        config: getDefaultConfig(),
        planUuid,
        sourcePath: newPath,
        originalFilename: 'evidence.png',
        message: buildProofArtifactMessage(runId),
      });
      const withCurrentArtifact = await invokeLoad();
      expect(withCurrentArtifact.artifacts.map((artifact) => artifact.filename)).toContain(
        'evidence.png'
      );
      expect(
        withCurrentArtifact.proofResult?.scenarios[0]?.checks[0]?.missingEvidence
      ).toBeUndefined();
      const evidenceFiles = withCurrentArtifact.artifacts.filter(
        (artifact) => artifact.filename === 'evidence.png'
      );
      expect(evidenceFiles).toHaveLength(2);
      expect(evidenceFiles.at(-1)?.uuid).toBe(currentArtifact.uuid);
      expect(evidenceFiles.at(-1)?.url).toContain(currentArtifact.uuid);
    } finally {
      testContext.db = null;
      db.close(false);
      if (previousDataHome === undefined) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = previousDataHome;
      }
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  test('classifies sql octet-stream artifacts as source previews', () => {
    expect(
      classifyArtifactPreview(
        makeArtifact({
          filename: 'schema.sql',
          mimeType: 'application/octet-stream',
        })
      )
    ).toBe('source');
  });

  test('classifies mts octet-stream artifacts as source previews', () => {
    expect(
      classifyArtifactPreview(
        makeArtifact({
          filename: 'proof-run.mts',
          mimeType: 'application/octet-stream',
        })
      )
    ).toBe('source');
  });

  test('classifies csv octet-stream artifacts as source previews', () => {
    expect(
      classifyArtifactPreview(
        makeArtifact({
          filename: 'results.csv',
          mimeType: 'application/octet-stream',
        })
      )
    ).toBe('source');
  });

  test('classifies oversized sql artifacts as too large for text preview', () => {
    expect(
      classifyArtifactPreview(
        makeArtifact({
          filename: 'schema.sql',
          mimeType: 'application/octet-stream',
          size: 6 * 1024 * 1024,
        })
      )
    ).toBe('too_large');
  });
});
