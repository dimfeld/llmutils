import { debug } from '../common/process_state.js';
import type { LoggerAdapter } from './adapter.js';
import { formatStructuredMessage } from './console_formatter.js';
import type { StructuredMessage } from './structured_messages.js';

/** Sends all output to stderr, for a command that prints only its result on stdout. */
export const stderrLogger: LoggerAdapter = {
  log: (...args: any[]) => {
    console.error(...args);
  },
  warn: (...args: any[]) => {
    console.error(...args);
  },
  error: (...args: any[]) => {
    console.error(...args);
  },
  writeStdout: (data: string) => {
    process.stderr.write(data);
  },
  writeStderr: (data: string) => {
    process.stderr.write(data);
  },
  debugLog: (...args: any[]) => {
    if (debug) {
      console.error('[DEBUG]', ...args);
    }
  },
  sendStructured: (message: StructuredMessage) => {
    const formatted = formatStructuredMessage(message);
    if (formatted.length > 0) {
      console.error(formatted);
    }
  },
};
