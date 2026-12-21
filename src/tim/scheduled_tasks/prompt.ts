import type { ProjectKind } from '../db/project.js';
import type { ScheduledTaskProposalRow, ScheduledTaskRunRow } from '../db/scheduled_task.js';
import type { BoardflowLists } from './boardflow.js';
import type { ScheduledTaskOutputContract } from './output.js';
import { getProposalTitle, getProposalTypeDefinition } from './proposals.js';

interface ResultFormatInput extends ScheduledTaskOutputContract {
  /**
   * The lists for the Boardflow proposal types. Null when tim could not load them. Not necessary
   * when the scheduled task permits none of these types.
   */
  boardflow?: BoardflowLists | null;
}

export interface ScheduledTaskPromptInput extends ResultFormatInput {
  /** The prompt that the user wrote. */
  prompt: string;
  /** The absolute path where the agent writes the result. */
  resultPath: string;
  /** The agent of a `directory` project runs in the project directory, which has no trunk. */
  projectKind?: ProjectKind;
  lastCompletedRun: Pick<ScheduledTaskRunRow, 'finished_at' | 'summary'> | null;
  /** The pending proposals, and those that the user decided recently. */
  earlierProposals: ReadonlyArray<
    Pick<ScheduledTaskProposalRow, 'type' | 'state' | 'original_payload' | 'edited_payload'>
  >;
}

export function buildScheduledTaskPrompt(input: ScheduledTaskPromptInput): string {
  return [
    input.prompt.trim(),
    `# Rules for this scheduled task

You run as a scheduled task in ${
      input.projectKind === 'directory'
        ? 'the directory of the project'
        : 'a checkout of the trunk branch'
    }. The user is not present, so do not ask questions.

Unless the instructions above tell you to do it, do not commit, do not push, and do not change external systems (such as issue trackers, pull requests, and chat). ${
      input.proposalTypes.length > 0
        ? 'Write proposals instead. The user reviews each proposal, and then applies or dismisses it.'
        : 'Tell the user in the summary what to do instead.'
    }`,
    buildHistorySection(input),
    `# Result file

Before you finish, write your result as one JSON object to this file:

${input.resultPath}

The final message of the session is not read. Only this file is the result.

${buildResultFormat(input)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface ScheduledTaskCorrectionPromptInput extends ResultFormatInput {
  resultPath: string;
  errors: readonly string[];
  /** The last message of the first session. The correction runs in a new session. */
  firstOutput: string;
}

/**
 * Ask for one correction of a missing or invalid result file. The prompt repeats the format,
 * and has the last message of the first session, because the correction runs in a new session.
 */
export function buildScheduledTaskCorrectionPrompt(
  input: ScheduledTaskCorrectionPromptInput
): string {
  return `The result file of a scheduled task is missing or not valid:

${input.resultPath}

Errors:

${input.errors.map((error) => `- ${error}`).join('\n')}

Correct only this file. Do not do the work of the scheduled task again, and do not change other files. Keep the content that is already correct, and do not invent results.${
    input.firstOutput.trim()
      ? `

The last message of the session that did the work was:

<last_message>
${input.firstOutput.trim()}
</last_message>`
      : ''
  }

${buildResultFormat(input)}`;
}

function buildHistorySection({
  lastCompletedRun,
  earlierProposals,
}: ScheduledTaskPromptInput): string {
  const parts: string[] = [];
  if (lastCompletedRun) {
    parts.push(
      `The last completed run ended at ${lastCompletedRun.finished_at}. Its summary was:

<last_summary>
${lastCompletedRun.summary}
</last_summary>`
    );
  }
  if (earlierProposals.length > 0) {
    const lines = earlierProposals.map((proposal) => {
      const title = getProposalTitle(
        proposal.type,
        proposal.edited_payload ?? proposal.original_payload
      );
      return `- [${proposal.state}] ${proposal.type}: ${title}`;
    });
    parts.push(
      `Earlier runs made these proposals. Do not repeat them, also when the user dismissed them:

${lines.join('\n')}`
    );
  }
  return parts.length > 0 ? ['# Earlier runs', ...parts].join('\n\n') : '';
}

function formatList(items: ReadonlyArray<{ id: string; name: string; status?: string }>): string {
  return items.length > 0
    ? items
        .map(({ id, name, status }) => `- \`${id}\`: ${name}${status ? ` (${status})` : ''}`)
        .join('\n')
    : 'None.';
}

function buildBoardflowSection(lists: BoardflowLists | null | undefined): string {
  if (!lists) {
    return `

## Boardflow lists

The lists of projects and people are not available now. Omit \`projectId\` and \`assigneeId\`. The user selects them later. Name the project in \`summary\`.`;
  }
  return `

## Boardflow projects

${formatList(lists.projects)}

## Boardflow people

${formatList(lists.people)}`;
}

function buildResultFormat({ proposalTypes, outputSchema, boardflow }: ResultFormatInput): string {
  const definitions = proposalTypes.map((type) => ({
    type,
    ...getProposalTypeDefinition(type),
  }));
  const example = {
    summary: 'Markdown text for the user',
    nothingToReport: false,
    proposals: definitions.map(({ type, example }) => ({ type, ...example })),
    ...(outputSchema !== null && { data: '<a value that agrees with the JSON Schema below>' }),
  };

  const proposalText =
    definitions.length > 0
      ? `Use only these proposal types. Make a proposal only when it is useful. The list can be empty.

${definitions.map(({ type, promptDescription }) => `- \`${type}\`: ${promptDescription}`).join('\n')}`
      : 'This scheduled task permits no proposals. Omit `proposals`, or use an empty list.';
  const boardflowText = definitions.some(({ needsBoardflow }) => needsBoardflow)
    ? buildBoardflowSection(boardflow)
    : '';
  const dataText =
    outputSchema !== null
      ? `\`data\` is required, and it must agree with this JSON Schema:

\`\`\`json
${JSON.stringify(outputSchema, null, 2)}
\`\`\``
      : '`data` is optional. Use it for structured data that the instructions ask for.';

  return `## Format

\`\`\`json
${JSON.stringify(example, null, 2)}
\`\`\`

- \`summary\` is required. It is Markdown text that tells the user what you found.
- \`nothingToReport\` is optional. Set it to \`true\` when you found nothing new for the user.
- Do not add other fields.

## Proposals

${proposalText}${boardflowText}

## Data

${dataText}`;
}
