import type { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { IngestResult } from '$common/github/webhook_ingest.js';

const mocks = vi.hoisted(() => ({
  ingestWebhookEvents: vi.fn(),
  processInboxSignals: vi.fn(),
  triggerReviewCommands: vi.fn(),
  triggerReviewGuideComments: vi.fn(),
  processPrShepherdAfterIngest: vi.fn(),
}));

vi.mock('$common/github/webhook_ingest.js', () => ({
  ingestWebhookEvents: mocks.ingestWebhookEvents,
}));

vi.mock('./inbox_producer.js', () => ({
  processInboxSignals: mocks.processInboxSignals,
}));

vi.mock('./review_command_trigger.js', () => ({
  triggerReviewCommands: mocks.triggerReviewCommands,
}));

vi.mock('./review_guide_comment_trigger.js', () => ({
  triggerReviewGuideComments: mocks.triggerReviewGuideComments,
}));

vi.mock('./pr_shepherd.js', () => ({
  processPrShepherdAfterIngest: mocks.processPrShepherdAfterIngest,
}));

import { ingestWebhookEventsWithInbox } from './webhook_ingest_orchestrator.js';

function makeResult(overrides: Partial<IngestResult> = {}): IngestResult {
  return {
    eventsIngested: 1,
    prsUpdated: [],
    prsReadyForReview: [],
    reviewsSubmitted: [],
    reviewCommands: [],
    inboxSignals: [],
    errors: [],
    ...overrides,
  };
}

function makeInboxSignal(): IngestResult['inboxSignals'][number] {
  return {
    kind: 'pr_comment',
    repo: 'example/repo',
    prNumber: 17,
    prUrl: 'https://github.com/example/repo/pull/17',
    actor: 'commenter',
    eventAt: '2026-06-01T10:00:00.000Z',
  };
}

describe('ingestWebhookEventsWithInbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ingestWebhookEvents.mockResolvedValue(makeResult());
    mocks.processInboxSignals.mockResolvedValue([]);
    mocks.triggerReviewCommands.mockResolvedValue(undefined);
    mocks.triggerReviewGuideComments.mockResolvedValue(undefined);
    mocks.processPrShepherdAfterIngest.mockResolvedValue(undefined);
  });

  test('starts review guide comments for ready-for-review PRs from every ingest', async () => {
    const prsReadyForReview = [
      {
        owner: 'example',
        repo: 'repo',
        prNumber: 17,
        prUrl: 'https://github.com/example/repo/pull/17',
        readyForReviewAt: '2026-06-01T10:00:00.000Z',
      },
    ];
    mocks.ingestWebhookEvents.mockResolvedValue(makeResult({ prsReadyForReview }));

    await ingestWebhookEventsWithInbox(null as Database);

    expect(mocks.triggerReviewGuideComments).toHaveBeenCalledWith(null, prsReadyForReview);
  });

  test('does not call the review guide trigger when no PR became ready', async () => {
    await ingestWebhookEventsWithInbox(null as Database);

    expect(mocks.triggerReviewGuideComments).not.toHaveBeenCalled();
  });

  test('a review guide trigger failure does not fail the ingest or skip shepherd processing', async () => {
    const result = makeResult({
      prsReadyForReview: [
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 17,
          prUrl: 'https://github.com/example/repo/pull/17',
          readyForReviewAt: '2026-06-01T10:00:00.000Z',
        },
      ],
    });
    mocks.ingestWebhookEvents.mockResolvedValue(result);
    mocks.triggerReviewGuideComments.mockRejectedValue(new Error('trigger failed'));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(ingestWebhookEventsWithInbox(null as Database)).resolves.toBe(result);

    expect(mocks.processPrShepherdAfterIngest).toHaveBeenCalled();
    consoleWarn.mockRestore();
  });

  test('starts /tim review commands from every ingest', async () => {
    const reviewCommands = [
      {
        owner: 'example',
        repo: 'repo',
        prNumber: 17,
        prUrl: 'https://github.com/example/repo/pull/17',
        trigger: { kind: 'comment', commentId: 55 },
        requester: 'dana',
        requestedAt: '2026-06-01T10:00:00.000Z',
      },
    ];
    mocks.ingestWebhookEvents.mockResolvedValue(makeResult({ reviewCommands }));

    await ingestWebhookEventsWithInbox(null as Database);

    expect(mocks.triggerReviewCommands).toHaveBeenCalledWith(null, reviewCommands);
  });

  test('does not call the review command trigger when there are no requests', async () => {
    await ingestWebhookEventsWithInbox(null as Database);

    expect(mocks.triggerReviewCommands).not.toHaveBeenCalled();
  });

  test('a review command failure does not fail the ingest or skip inbox processing', async () => {
    const result = makeResult({
      inboxSignals: [makeInboxSignal()],
      reviewCommands: [
        {
          owner: 'example',
          repo: 'repo',
          prNumber: 17,
          prUrl: 'https://github.com/example/repo/pull/17',
          trigger: { kind: 'comment', commentId: 55 },
          requester: 'dana',
          requestedAt: '2026-06-01T10:00:00.000Z',
        },
      ],
    });
    mocks.ingestWebhookEvents.mockResolvedValue(result);
    mocks.triggerReviewCommands.mockRejectedValue(new Error('trigger failed'));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(ingestWebhookEventsWithInbox(null as Database)).resolves.toBe(result);

    expect(mocks.processInboxSignals).toHaveBeenCalled();
    consoleWarn.mockRestore();
  });

  test('returns the complete ingest result and processes inbox signals with a supplied manager', async () => {
    const result = makeResult({ inboxSignals: [makeInboxSignal()] });
    const sessionManager = {
      hasInboxUpdateListeners: vi.fn(() => true),
      emitInboxUpdate: vi.fn(),
    };
    mocks.ingestWebhookEvents.mockResolvedValue(result);

    await expect(ingestWebhookEventsWithInbox(null as Database, { sessionManager })).resolves.toBe(
      result
    );

    expect(mocks.ingestWebhookEvents).toHaveBeenCalledWith(null);
    expect(mocks.processInboxSignals).toHaveBeenCalledWith(null, result.inboxSignals, {
      sessionManager,
    });
  });

  test('resolves the session manager inside the best-effort boundary', async () => {
    const result = makeResult({ inboxSignals: [makeInboxSignal()] });
    const sessionManager = {
      hasInboxUpdateListeners: vi.fn(() => true),
      emitInboxUpdate: vi.fn(),
    };
    const getSessionManager = vi.fn(() => sessionManager);
    mocks.ingestWebhookEvents.mockResolvedValue(result);

    await ingestWebhookEventsWithInbox(null as Database, { getSessionManager });

    expect(getSessionManager).toHaveBeenCalledTimes(1);
    expect(mocks.processInboxSignals).toHaveBeenCalledWith(null, result.inboxSignals, {
      sessionManager,
    });
  });

  test('returns successfully when session-manager lookup fails', async () => {
    const result = makeResult({ inboxSignals: [makeInboxSignal()] });
    const error = new Error('session manager unavailable');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.ingestWebhookEvents.mockResolvedValue(result);

    await expect(
      ingestWebhookEventsWithInbox(null as Database, {
        getSessionManager: () => {
          throw error;
        },
      })
    ).resolves.toBe(result);

    expect(mocks.processInboxSignals).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('[webhook_ingest] Inbox post-processing failed', error);
    warnSpy.mockRestore();
  });

  test('returns successfully when inbox processing fails', async () => {
    const result = makeResult({ inboxSignals: [makeInboxSignal()] });
    const error = new Error('inbox database unavailable');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.ingestWebhookEvents.mockResolvedValue(result);
    mocks.processInboxSignals.mockRejectedValue(error);

    await expect(ingestWebhookEventsWithInbox(null as Database)).resolves.toBe(result);

    expect(mocks.processInboxSignals).toHaveBeenCalledWith(null, result.inboxSignals, {
      sessionManager: undefined,
    });
    expect(warnSpy).toHaveBeenCalledWith('[webhook_ingest] Inbox post-processing failed', error);
    warnSpy.mockRestore();
  });

  test('does not resolve a session manager or process inbox when there are no signals', async () => {
    const getSessionManager = vi.fn();

    await ingestWebhookEventsWithInbox(null as Database, { getSessionManager });

    expect(getSessionManager).not.toHaveBeenCalled();
    expect(mocks.processInboxSignals).not.toHaveBeenCalled();
  });
});
