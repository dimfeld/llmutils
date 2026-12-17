import { describe, expect, test } from 'vitest';

import { formatDraftPreparationStats } from '../commands/pr_draft_prep_stats.js';
import { getDraftPreparationStats } from './stats.js';

const HOUR_MS = 60 * 60 * 1000;
const START = Date.parse('2026-01-01T00:00:00.000Z');

/** Times in hours after the end of the agent run. */
function preparation(
  prepared: number | null,
  ready: number | null = null,
  merged: number | null = null
): Parameters<typeof getDraftPreparationStats>[0][number] {
  const time = (hours: number | null): string | null =>
    hours === null ? null : new Date(START + hours * HOUR_MS).toISOString();
  return {
    agent_ended_at: time(0)!,
    prepared_at: time(prepared),
    ready_at: time(ready),
    merged_at: time(merged),
  };
}

describe('getDraftPreparationStats', () => {
  test('gives the middle value of an odd count', () => {
    const stats = getDraftPreparationStats([preparation(10), preparation(1), preparation(2)]);
    expect(stats.agentEndToPrepared).toEqual({ count: 3, medianMs: 2 * HOUR_MS });
  });

  test('gives the mean of the two middle values of an even count', () => {
    const stats = getDraftPreparationStats([
      preparation(10),
      preparation(1),
      preparation(2),
      preparation(3),
    ]);
    expect(stats.agentEndToPrepared).toEqual({ count: 4, medianMs: 2.5 * HOUR_MS });
  });

  test('uses the available data of each interval', () => {
    const stats = getDraftPreparationStats([
      preparation(1, 3, 10),
      preparation(1, 5),
      preparation(null, 4, 5),
      preparation(null),
      // Marked as ready just before the preparation ended.
      preparation(2, 1),
    ]);
    expect(stats).toEqual({
      agentEndToPrepared: { count: 3, medianMs: HOUR_MS },
      preparedToReady: { count: 2, medianMs: 3 * HOUR_MS },
      readyToMerged: { count: 2, medianMs: 4 * HOUR_MS },
      agentEndToReady: { count: 4, medianMs: 3.5 * HOUR_MS },
    });
  });

  test('shows the count, the median, and the baseline', () => {
    const output = formatDraftPreparationStats(
      getDraftPreparationStats([preparation(0.5, 3), preparation(0.5, 2)])
    );
    expect(output.split('\n')).toEqual([
      'Agent end to prepared: median 30 min (count: 2)',
      'Prepared to ready:     median 2.0 hours (count: 2)',
      'Ready to merge:        no data',
      'Agent end to ready:    median 2.5 hours (count: 2)',
      'Baseline, agent end to ready without draft preparation: median 17.5 hours',
    ]);
  });

  test('works without preparations', () => {
    const stats = getDraftPreparationStats([]);
    expect(stats.agentEndToPrepared).toEqual({ count: 0, medianMs: null });
    expect(formatDraftPreparationStats(stats).match(/no data/g)).toHaveLength(4);
  });
});
