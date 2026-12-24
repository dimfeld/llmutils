// The first messages of chat sessions. The web server and `tim runner` both use this module, so it
// must use relative imports only.

export const CHAT_WAIT_INSTRUCTION =
  "This is an interactive chat session. Wait for the user's first question before doing anything. Until the user sends that question, do not read files, inspect the repository, run commands, query GitHub, or perform any other inspection or action.";

const CHAT_INITIAL_PROMPT_INSTRUCTION = 'This is an interactive chat session.';

const CHILD_CHAT_INSTRUCTION =
  'An agent in another session started this chat and wrote the first request. That agent automatically gets the last message of each turn that it starts, and no other output. Thus the last message of each turn must contain the complete result. Use SendTimSessionMessage to send a different message to that agent, for example to ask a question or to report a change that the user asked for in this chat. The user can also type in this chat.';

export interface ChatPromptOptions {
  /** The agent of another session starts the chat, and gets the results. */
  startedBySession?: boolean;
}

/**
 * Build a chat prompt. Without an initial prompt, the model waits for the user's first
 * question. With one, the model gets the user's first request immediately.
 */
function buildChatPrompt(
  context: string,
  initialPrompt: string | undefined,
  options: ChatPromptOptions = {}
): string {
  const trimmed = initialPrompt?.trim();
  if (options.startedBySession && trimmed) {
    return `${CHAT_INITIAL_PROMPT_INSTRUCTION} ${context}\n\n${CHILD_CHAT_INSTRUCTION}\n\nThe first request:\n\n${trimmed}`;
  }
  if (!trimmed) {
    return `${CHAT_WAIT_INSTRUCTION} ${context}`;
  }
  return `${CHAT_INITIAL_PROMPT_INSTRUCTION} ${context}\n\nThe user's first request:\n\n${trimmed}`;
}

export function buildPlanChatPrompt(planId: number, initialPrompt?: string): string {
  return buildChatPrompt(
    `This chat is about plan ${planId}. Use the plan and repository context as needed to answer the user's questions. Do not change files unless the user explicitly asks you to.`,
    initialPrompt
  );
}

export function buildPrChatPrompt(
  prUrl: string,
  initialPrompt?: string,
  issueUrls: readonly string[] = [],
  options?: ChatPromptOptions
): string {
  const uniqueIssueUrls = [...new Set(issueUrls.map((url) => url.trim()).filter(Boolean))];
  const issueContext =
    uniqueIssueUrls.length > 0
      ? ` The plans linked to this pull request link these issue tracker URLs: ${uniqueIssueUrls.join(', ')}. Read them if the issue details would help.`
      : '';
  return buildChatPrompt(
    `This chat is about pull request ${prUrl}. Answer the user's questions using the repository context as needed. You may use gh to read the pull request's diff and description or read any stored tim review guide for this PR if that additional context would help, but do not assume that either is needed.${issueContext} Do not change files unless the user explicitly asks you to.`,
    initialPrompt,
    options
  );
}

export function buildTrunkChatPrompt(initialPrompt?: string, options?: ChatPromptOptions): string {
  return buildChatPrompt(
    'This chat is about the current project and runs in a workspace on the trunk branch. Use the repository context as needed for the user’s request.',
    initialPrompt,
    options
  );
}

/** The first message of a repository chat: on trunk, or on the branch of a pull request. */
export function buildRepositoryChatPrompt(
  initialPrompt: string | undefined,
  pullRequest: { url: string; issueUrls?: readonly string[] } | undefined,
  options?: ChatPromptOptions
): string {
  return pullRequest
    ? buildPrChatPrompt(pullRequest.url, initialPrompt, pullRequest.issueUrls, options)
    : buildTrunkChatPrompt(initialPrompt, options);
}

/** The first message of a chat in the directory of a directory project, which has no Git repository. */
export function buildProjectDirectoryChatPrompt(
  initialPrompt?: string,
  options?: ChatPromptOptions
): string {
  return buildChatPrompt(
    'This chat is about the current project and runs in the project directory. The project has no Git repository. Use the files in this directory as needed for the user’s request.',
    initialPrompt,
    options
  );
}

/** The first message of a chat in a directory. It makes no repository assumptions. */
export function buildDirectoryChatPrompt(
  directory: string,
  hostName: string,
  initialPrompt?: string,
  options?: ChatPromptOptions
): string {
  return buildChatPrompt(
    `This chat runs in directory ${directory} on host ${hostName}. It is not linked to a project. Use the files in this directory as needed for the user’s request.`,
    initialPrompt,
    options
  );
}
