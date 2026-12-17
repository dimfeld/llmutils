<script lang="ts">
  import { goto } from '$app/navigation';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { startBoardflowInboxChat } from '$lib/remote/boardflow_inbox.remote.js';
  import { startCorrectReview } from '$lib/remote/correct.remote.js';
  import { startChat } from '$lib/remote/plan_actions.remote.js';
  import { startPrChat } from '$lib/remote/review_thread_actions.remote.js';
  import { startTrunkChat } from '$lib/remote/trunk_chat_actions.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { useSessionWindows } from '$lib/stores/session_windows.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '$lib/utils/chat_executor_options.js';
  import { Button, type ButtonVariant } from '$lib/components/ui/button/index.js';
  import ChatOptionsDialog from './ChatOptionsDialog.svelte';

  export type ChatTarget =
    | { planUuid: string }
    | { projectId: string; prNumber: number }
    | { projectId: string; trunkChat: true }
    /** A Boardflow inbox thread. The server adds its context and chooses the branch. */
    | { projectId: string; inboxThreadId: number; draftReply?: string }
    /** A review of the latest `tim correct` report. The server builds the first message. */
    | { projectId: string; correctReview: true };

  let {
    target,
    returnTo = undefined,
    chatExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatPrompts = [],
    variant = 'ghost',
    buttonClass = '',
    buttonTitle = undefined,
    label = undefined,
    dialogTitle = undefined,
    buildInitialPrompt = undefined,
  }: {
    target: ChatTarget;
    returnTo?: string;
    chatExecutorOptions?: ChatExecutorOption[];
    /** Named prompts that the dialog can copy into its initial prompt field. */
    chatPrompts?: ChatPrompt[];
    variant?: ButtonVariant;
    buttonClass?: string;
    /** Tooltip of the button, for example to show its keyboard shortcut. */
    buttonTitle?: string;
    /** Button text. The default depends on the target. */
    label?: string;
    /** Dialog title. The default depends on the target. */
    dialogTitle?: string;
    /**
     * Builds the first message from what the user typed, for example to add context about
     * the item that the chat is about.
     */
    buildInitialPrompt?: (request: string | undefined) => string;
  } = $props();

  let subject = $derived(
    'planUuid' in target
      ? 'plan'
      : 'trunkChat' in target
        ? 'trunk'
        : 'inboxThreadId' in target
          ? 'thread'
          : 'correctReview' in target
            ? 'report'
            : 'PR'
  );
  let buttonLabel = $derived(label ?? (subject === 'trunk' ? 'Trunk chat' : 'Chat'));
  const sessions = useSessionManager();
  const windows = useSessionWindows();
  let chatDialogOpen = $state(false);
  let startingChat = $state(false);
  let pending = $state<{ planUuid: string } | { prUrl: string } | { projectChatId: string } | null>(
    null
  );
  let error = $state<string | null>(null);

  $effect(() => {
    const pendingTarget = pending;
    if (!pendingTarget) return;
    const session =
      'projectChatId' in pendingTarget
        ? [...sessions.sessions.values()].find(
            (candidate) => candidate.sessionInfo.projectChatId === pendingTarget.projectChatId
          )
        : ('planUuid' in pendingTarget
            ? sessions.sessionsByPlanUuid.get(pendingTarget.planUuid)
            : sessions.sessionsByPrUrl.get(pendingTarget.prUrl)
          )?.find((candidate) => candidate.status === 'active');
    if (session) {
      showSession(session.connectionId);
      pending = null;
    }
  });

  /** Opens the chat start dialog, for example from a keyboard shortcut. */
  export function openDialog(): void {
    if (startingChat) return;
    error = null;
    chatDialogOpen = true;
  }

  // Plan and PR chats open in a floating window. The other chats open as a full session page.
  function showSession(connectionId: string): void {
    if ('planUuid' in target || 'prNumber' in target) {
      windows?.open(connectionId);
    } else {
      void goto(`/projects/${target.projectId}/sessions/${encodeURIComponent(connectionId)}`);
    }
  }

  async function start(
    option: ChatExecutorOption,
    initialPrompt: string | undefined,
    title: string | undefined
  ): Promise<void> {
    chatDialogOpen = false;
    startingChat = true;
    error = null;
    if (buildInitialPrompt) {
      initialPrompt = buildInitialPrompt(initialPrompt);
    }
    try {
      const launchTarget = target;
      const result =
        'trunkChat' in launchTarget
          ? await startTrunkChat({
              projectId: Number(launchTarget.projectId),
              executor: option.executor,
              model: option.model,
              initialPrompt,
              title,
            })
          : 'inboxThreadId' in launchTarget
            ? await startBoardflowInboxChat({
                threadId: launchTarget.inboxThreadId,
                executor: option.executor,
                model: option.model,
                initialPrompt,
                title,
                draftReply: launchTarget.draftReply,
              })
            : 'correctReview' in launchTarget
              ? await startCorrectReview({
                  projectId: Number(launchTarget.projectId),
                  executor: option.executor,
                  model: option.model,
                })
              : 'planUuid' in launchTarget
                ? await startChat({
                    planUuid: launchTarget.planUuid,
                    executor: option.executor,
                    model: option.model,
                    initialPrompt,
                    returnTo,
                    title,
                  })
                : await startPrChat({
                    projectId: Number(launchTarget.projectId),
                    prNumber: launchTarget.prNumber,
                    executor: option.executor,
                    model: option.model,
                    initialPrompt,
                    returnTo,
                    title,
                  });
      if (result.status === 'nothing_to_review') {
        error = result.message;
      } else if (result.status === 'already_running') {
        if (result.connectionId) showSession(result.connectionId);
        else error = 'A session is starting. Try again when it is ready.';
      } else {
        pending =
          'chatId' in result
            ? { projectChatId: result.chatId }
            : 'planUuid' in launchTarget
              ? { planUuid: launchTarget.planUuid }
              : 'prUrl' in result
                ? { prUrl: result.prUrl }
                : null;
      }
    } catch (err) {
      error = extractRemoteErrorMessage(err);
    } finally {
      startingChat = false;
    }
  }
</script>

{#if windows}
  <div class="flex flex-wrap items-center gap-2">
    <Button
      {variant}
      size="sm"
      class={buttonClass}
      title={buttonTitle}
      onclick={openDialog}
      disabled={startingChat}
      aria-label={label ?? (subject === 'trunk' ? 'Start trunk chat' : `Chat with ${subject}`)}
      >{buttonLabel}</Button
    >
    {#if startingChat}
      <span role="status" class="text-sm text-muted-foreground">Starting chat…</span>
    {:else if pending}
      <span role="status" class="text-sm text-muted-foreground">Waiting for session…</span>
    {/if}
    {#if error}<span role="alert" class="text-sm text-red-600 dark:text-red-400">{error}</span>{/if}
  </div>

  <ChatOptionsDialog
    open={chatDialogOpen}
    options={chatExecutorOptions}
    prompts={chatPrompts}
    modelOnly={subject === 'report'}
    title={dialogTitle ?? (subject === 'trunk' ? 'Start Trunk Chat' : undefined)}
    onOpenChange={(open) => (chatDialogOpen = open)}
    onselect={start}
  />
{/if}
