import { log } from '../../logging.js';
import { getDatabase } from '../db/database.js';
import { listAllPrDraftPreparations } from '../db/pr_draft_preparation.js';
import {
  getDraftPreparationStats,
  type DraftPreparationStats,
  type IntervalStats,
} from '../draft_preparation/stats.js';

/** The median from agent end to ready for review before draft preparation existed. */
const BASELINE_AGENT_END_TO_READY = '17.5 hours';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function formatInterval({ count, medianMs }: IntervalStats): string {
  if (medianMs === null) {
    return 'no data';
  }
  const duration =
    medianMs < HOUR_MS
      ? `${Math.round(medianMs / MINUTE_MS)} min`
      : `${(medianMs / HOUR_MS).toFixed(1)} hours`;
  return `median ${duration} (count: ${count})`;
}

export function formatDraftPreparationStats(stats: DraftPreparationStats): string {
  return [
    `Agent end to prepared: ${formatInterval(stats.agentEndToPrepared)}`,
    `Prepared to ready:     ${formatInterval(stats.preparedToReady)}`,
    `Ready to merge:        ${formatInterval(stats.readyToMerged)}`,
    `Agent end to ready:    ${formatInterval(stats.agentEndToReady)}`,
    `Baseline, agent end to ready without draft preparation: median ${BASELINE_AGENT_END_TO_READY}`,
  ].join('\n');
}

export function handlePrDraftPrepStatsCommand(): void {
  log(
    formatDraftPreparationStats(getDraftPreparationStats(listAllPrDraftPreparations(getDatabase())))
  );
}
