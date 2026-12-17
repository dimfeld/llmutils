/**
 * Session commands that change the branches of a stack. Only one of them can run in a stack at
 * the same time, and the end of each one wakes the bot. Interactive `chat` and `shell` sessions
 * are not included, and neither is the bot's own `shepherd-bot` session.
 *
 * This module has no imports, so that the web client can also use it.
 */
export const SHEPHERD_BOT_FIX_COMMANDS: readonly string[] = [
  'pr-fix',
  'pr-decide',
  'ci-fix',
  'pr-rebase',
  'autoreview',
  'proof',
];
