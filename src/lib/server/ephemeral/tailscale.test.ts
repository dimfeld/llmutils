import { describe, expect, test } from 'vitest';

import type { TimConfig } from '$tim/configSchema.js';
import { issueEnrollmentKey, requireTailscaleSettings } from './tailscale.js';

const config = (tailscale: Record<string, unknown>): TimConfig =>
  ({ managedMachines: { tailscale } }) as TimConfig;

describe('tailscale', () => {
  test.each(['clientId', 'clientSecret', 'tag'])('names the missing setting %s', (missing) => {
    const settings: Record<string, unknown> = {
      clientId: 'id',
      clientSecret: { env: 'SECRET' },
      tag: 'tag:tim-runner',
    };
    delete settings[missing];
    expect(() => requireTailscaleSettings(config(settings))).toThrow(
      `managedMachines.tailscale.${missing} is not set`
    );
  });

  test('uses the configured tailnet and a valid description', async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        requests.push({ url: new URL(request.url).pathname, body: await request.text() });
        return Response.json({ access_token: 'access', key: 'tskey-auth-1' });
      },
    });
    process.env.TIM_TEST_TAILSCALE_SECRET = 'secret';
    try {
      const settings = requireTailscaleSettings(
        config({
          clientId: 'id',
          clientSecret: { env: 'TIM_TEST_TAILSCALE_SECRET' },
          tag: 'tag:tim-runner',
          tailnet: 'example.com',
        })
      );
      const key = await issueEnrollmentKey(settings, `tim_box.${'x'.repeat(60)}`, {
        baseUrl: `http://localhost:${server.port}`,
      });
      expect(key).toBe('tskey-auth-1');
      expect(requests[1].url).toBe('/api/v2/tailnet/example.com/keys');
      expect(JSON.parse(requests[1].body).description).toBe(`tim-box-${'x'.repeat(42)}`);
    } finally {
      delete process.env.TIM_TEST_TAILSCALE_SECRET;
      await server.stop(true);
    }
  });
});
