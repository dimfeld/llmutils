import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { TimConfig } from './configSchema.js';
import {
  startTitleServer,
  TITLE_SERVER_API_KEYS,
  titleResponse,
  type TitleServer,
} from './test_title_server.js';
import { cleanTitle, generatePlanTitle, generateScheduledTaskTitle } from './title_generation.js';

describe('cleanTitle', () => {
  test.each([
    ['Fix login redirect', 'Fix login redirect'],
    ['  \n Fix   login\tredirect \n\nMore text', 'Fix login redirect'],
    ['"Fix login redirect"', 'Fix login redirect'],
    ['“Fix login redirect”', 'Fix login redirect'],
    ['Rename "foo" to "bar"', 'Rename "foo" to "bar"'],
    ['"foo" and "bar"', '"foo" and "bar"'],
  ])('cleans %j', (input, expected) => {
    expect(cleanTitle(input)).toBe(expected);
  });

  test.each(['', ' \n ', '""'])('returns undefined for %j', (input) => {
    expect(cleanTitle(input)).toBeUndefined();
  });

  test('limits the length', () => {
    const title = cleanTitle('word '.repeat(50));
    expect(title).toHaveLength(80);
    expect(title?.endsWith('…')).toBe(true);
  });
});

describe('generatePlanTitle', () => {
  const config = { modelApiKeys: TITLE_SERVER_API_KEYS } as TimConfig;
  let server: TitleServer;
  let respond: () => Response;

  beforeEach(() => {
    respond = () => titleResponse('"Add CSV export"\n');
    server = startTitleServer(() => respond());
  });

  afterEach(async () => {
    await server.stop();
  });

  test('sends the goal and the start of the details to the model', async () => {
    const details = `Use the report API. ${'x'.repeat(10_000)}`;
    expect(await generatePlanTitle({ goal: 'Export reports', details }, config)).toBe(
      'Add CSV export'
    );

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({ model: 'gpt-6-luna', store: false });
    const input = JSON.stringify(server.requests[0].input);
    expect(input).toContain('Export reports');
    expect(input).toContain('Use the report API.');
    expect(input.length).toBeLessThan(6000);
  });

  test('sends no request when there is no text', async () => {
    expect(await generatePlanTitle({ goal: ' ', details: null }, config)).toBeUndefined();
    expect(server.requests).toHaveLength(0);
  });

  test.each([
    ['## Export reports\n\nMore text', 'Export reports'],
    ['---\n- Export reports', 'Export reports'],
    ['#123 is broken', '#123 is broken'],
  ])('uses the first line of %j when the request fails', async (details, expected) => {
    respond = () => Response.json({ error: { message: 'bad key' } }, { status: 401 });
    expect(await generatePlanTitle({ details }, config)).toBe(expected);
  });

  test('uses the first line when the model returns no title', async () => {
    respond = () => titleResponse('""');
    expect(await generatePlanTitle({ goal: 'Export reports' }, config)).toBe('Export reports');
  });

  test('generates a scheduled task name from its prompt', async () => {
    expect(await generateScheduledTaskTitle('Check CI failures', config)).toBe('Add CSV export');
    expect(JSON.stringify(server.requests[0].input)).toContain('Check CI failures');
  });

  test('uses the prompt when scheduled task name generation fails', async () => {
    respond = () => Response.json({ error: { message: 'bad key' } }, { status: 401 });
    expect(await generateScheduledTaskTitle('## Check CI failures', config)).toBe(
      'Check CI failures'
    );
    expect(await generateScheduledTaskTitle(' ', config)).toBeUndefined();
  });
});
