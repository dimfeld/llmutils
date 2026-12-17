import type { PrDraftPreparationRow } from '../db/pr_draft_preparation.js';

type PreparationTimes = Pick<
  PrDraftPreparationRow,
  'agent_ended_at' | 'prepared_at' | 'ready_at' | 'merged_at'
>;

export interface IntervalStats {
  count: number;
  /** Null when no preparation has both times of the interval. */
  medianMs: number | null;
}

export interface DraftPreparationStats {
  agentEndToPrepared: IntervalStats;
  preparedToReady: IntervalStats;
  readyToMerged: IntervalStats;
  agentEndToReady: IntervalStats;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function getIntervalStats(
  preparations: readonly PreparationTimes[],
  from: keyof PreparationTimes,
  to: keyof PreparationTimes
): IntervalStats {
  const durations = preparations.flatMap((preparation): number[] => {
    const start = preparation[from];
    const end = preparation[to];
    if (start === null || end === null) {
      return [];
    }
    // The user can mark a PR as ready just before its preparation ends. It then has no interval.
    const duration = Date.parse(end) - Date.parse(start);
    return duration >= 0 ? [duration] : [];
  });
  return { count: durations.length, medianMs: median(durations) };
}

/** Each interval uses all preparations that have its two times. */
export function getDraftPreparationStats(
  preparations: readonly PreparationTimes[]
): DraftPreparationStats {
  return {
    agentEndToPrepared: getIntervalStats(preparations, 'agent_ended_at', 'prepared_at'),
    preparedToReady: getIntervalStats(preparations, 'prepared_at', 'ready_at'),
    readyToMerged: getIntervalStats(preparations, 'ready_at', 'merged_at'),
    agentEndToReady: getIntervalStats(preparations, 'agent_ended_at', 'ready_at'),
  };
}
