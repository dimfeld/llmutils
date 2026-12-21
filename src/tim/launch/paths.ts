import os from 'node:os';

/**
 * Expand a leading `~` to the home directory of this machine. The rest of the text, including a
 * trailing slash, does not change.
 */
export function expandLeadingTilde(input: string): string {
  const homeDir = process.env.HOME || os.homedir();
  if (input === '~') {
    return homeDir;
  }
  if (input.startsWith('~/')) {
    return homeDir.replace(/\/+$/, '') + input.slice(1);
  }
  return input;
}
