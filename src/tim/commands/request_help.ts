import {
  DEFAULT_HELP_REQUEST_TIMEOUT_MINUTES,
  HELP_REQUEST_MAX_CHARACTERS,
} from '../../common/help_request.js';
import { promptForHelp } from '../../common/input.js';
import { resolveOrchestratorInput } from '../utils/orchestrator_input.js';

export interface RequestHelpOptions {
  input?: string;
  inputFile?: string | string[];
  /** Minutes. */
  timeout?: number;
}

/**
 * Handles `tim request-help`, which the agent of a session runs when it cannot continue. The
 * question goes to the project agent and to the user. The command waits, and returns the first
 * answer. See "Help requests" in `docs/agent-conversations.md`.
 */
export async function handleRequestHelpCommand(options: RequestHelpOptions): Promise<string> {
  const minutes = options.timeout ?? DEFAULT_HELP_REQUEST_TIMEOUT_MINUTES;
  // A longer delay than 2^31 ms makes a timer fire at once.
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) {
    throw new Error('--timeout must be a number of minutes greater than 0, and at most 7 days.');
  }
  const question = (await resolveOrchestratorInput({ ...options, fallbackToStdin: true }))?.trim();
  if (!question) {
    throw new Error('Give the question with --input or --input-file.');
  }
  if (question.length > HELP_REQUEST_MAX_CHARACTERS) {
    throw new Error(
      `The question has ${question.length} characters. The limit is ${HELP_REQUEST_MAX_CHARACTERS}. Give a summary and the paths of the relevant files.`
    );
  }

  let answer: string;
  try {
    answer = await promptForHelp({ question, timeoutMs: minutes * 60_000 });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `The help request got no answer: ${reason}\nIf you cannot continue safely without an answer, report the blocker with your failure protocol.`,
      { cause: err }
    );
  }
  return answer;
}
