import { describe, expect, test } from 'vitest';

import {
  buildBoardflowSignatureHeader,
  isValidBoardflowSignature,
  parseBoardflowWebhookRequest,
} from './boardflow.js';

describe('webhooks/boardflow signature verification', () => {
  const body = JSON.stringify({ id: 'ev_1', type: 'issue.delegated' });
  const now = new Date('2026-12-10T18:00:00Z');

  test('accepts a valid signature', () => {
    const header = buildBoardflowSignatureHeader('top-secret', body, now);
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(isValidBoardflowSignature('top-secret', header, body, now)).toBe(true);
  });

  test('rejects a signature made with a different secret', () => {
    const header = buildBoardflowSignatureHeader('other-secret', body, now);
    expect(isValidBoardflowSignature('top-secret', header, body, now)).toBe(false);
  });

  test('rejects a changed body', () => {
    const header = buildBoardflowSignatureHeader('top-secret', body, now);
    expect(isValidBoardflowSignature('top-secret', header, `${body} `, now)).toBe(false);
  });

  test('rejects a timestamp more than five minutes away', () => {
    const header = buildBoardflowSignatureHeader('top-secret', body, now);
    const later = new Date(now.getTime() + 301_000);
    const earlier = new Date(now.getTime() - 301_000);
    expect(isValidBoardflowSignature('top-secret', header, body, later)).toBe(false);
    expect(isValidBoardflowSignature('top-secret', header, body, earlier)).toBe(false);
    expect(
      isValidBoardflowSignature('top-secret', header, body, new Date(now.getTime() + 299_000))
    ).toBe(true);
  });

  test('rejects missing or malformed headers', () => {
    expect(isValidBoardflowSignature('top-secret', null, body, now)).toBe(false);
    expect(isValidBoardflowSignature('top-secret', '', body, now)).toBe(false);
    expect(isValidBoardflowSignature('top-secret', 't=abc,v1=00', body, now)).toBe(false);
    expect(isValidBoardflowSignature('top-secret', 'v1=00', body, now)).toBe(false);
    expect(isValidBoardflowSignature('top-secret', `t=${now.getTime() / 1000}`, body, now)).toBe(
      false
    );
    expect(isValidBoardflowSignature('top-secret', `t=1,v1=zz`, body, now)).toBe(false);
  });

  test('rejects everything when no secret is configured', () => {
    const header = buildBoardflowSignatureHeader('', body, now);
    expect(isValidBoardflowSignature('', header, body, now)).toBe(false);
  });
});

describe('parseBoardflowWebhookRequest', () => {
  const now = new Date('2026-12-10T18:00:00Z');

  function headersFor(body: string, secret = 'top-secret', event?: string): Headers {
    const headers = new Headers({
      'boardflow-signature': buildBoardflowSignatureHeader(secret, body, now),
    });
    if (event) {
      headers.set('boardflow-event', event);
    }
    return headers;
  }

  test('makes a relay event keyed by the body id', () => {
    const body = JSON.stringify({ id: 'ev_1', type: 'issue.delegated' });
    const result = parseBoardflowWebhookRequest(
      'top-secret',
      headersFor(body, 'top-secret', 'issue.delegated'),
      body,
      now
    );
    expect(result).toEqual({
      ok: true,
      event: {
        deliveryId: 'boardflow:ev_1',
        eventType: 'boardflow.issue.delegated',
        action: null,
        installationId: null,
        repositoryFullName: null,
        payloadJson: body,
      },
    });
  });

  test('rejects a bad signature before it parses the body', () => {
    expect(
      parseBoardflowWebhookRequest('top-secret', headersFor('not json', 'wrong'), 'not json', now)
    ).toEqual({ ok: false, status: 401, error: 'Invalid webhook signature' });
  });

  test('rejects bodies that are not usable events', () => {
    for (const body of ['not json', '[]', JSON.stringify({ type: 'ping' })]) {
      const result = parseBoardflowWebhookRequest('top-secret', headersFor(body), body, now);
      expect(result).toMatchObject({ ok: false, status: 400 });
    }
  });

  test('rejects a Boardflow-Event header that does not match the body', () => {
    const body = JSON.stringify({ id: 'ev_1', type: 'issue.delegated' });
    expect(
      parseBoardflowWebhookRequest(
        'top-secret',
        headersFor(body, 'top-secret', 'issue.undelegated'),
        body,
        now
      )
    ).toMatchObject({ ok: false, status: 400 });
  });
});
