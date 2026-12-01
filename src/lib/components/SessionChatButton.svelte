<script lang="ts">
  import { goto } from '$app/navigation';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { startChat } from '$lib/remote/plan_actions.remote.js';
  import { startPrChat } from '$lib/remote/review_thread_actions.remote.js';
  import { startProjectChat } from '$lib/remote/project_chat_actions.remote.js';
  import { useSessionManager } from '$lib/stores/session_state.svelte.js';
  import { useSessionWindows } from '$lib/stores/session_windows.svelte.js';
  import { extractRemoteErrorMessage } from '$lib/utils/remote_error.js';
  import {
    DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatOptionKey,
  } from '$lib/utils/chat_executor_options.js';
  import { Button, type ButtonVariant } from '$lib/components/ui/button/index.js';
  import ChatOptionsDialog from './ChatOptionsDialog.svelte';

  export type ChatTarget =
    | { planUuid: string }
    | { projectId: string; prNumber: number }
    | { projectId: string; projectChat: true; trunk?: boolean };

  let {
    target,
    returnTo = undefined,
    chatExecutorOptions = DEFAULT_CHAT_EXECUTOR_OPTIONS,
    chatPrompts = [],
    variant = 'ghost',
    buttonClass = '',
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
      : 'projectChat' in target
        ? target.trunk
          ? 'trunk'
          : 'project'
        : 'PR'
  );
  let buttonLabel = $derived(
    label ??
      (subject === 'project' ? 'New project chat' : subject === 'trunk' ? 'Trunk chat' : 'Chat')
  );
  const sessions = useSessionManager();
  const windows = useSessionWindows();
  let chatDialogOpen = $state(false);
  let startingChat = $state<string | false>(false);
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

  // Project chats open as a full session page; plan and PR chats open in a floating window.
  function showSession(connectionId: string): void {
    if ('projectChat' in target) {
      void goto(`/projects/${target.projectId}/sessions/${encodeURIComponent(connectionId)}`);
    } else {
      windows?.open(connectionId);
    }
  }

  async function start(
    option: ChatExecutorOption,
    initialPrompt: string | undefined
  ): Promise<void> {
    const optionKey = chatOptionKey(option);
    startingChat = optionKey;
    error = null;
    if (buildInitialPrompt) {
      initialPrompt = buildInitialPrompt(initialPrompt);
    }
    try {
      const launchTarget = target;
      const result =
        'projectChat' in launchTarget
          ? await startProjectChat({
              projectId: Number(launchTarget.projectId),
              executor: option.executor,
              model: option.model,
              trunk: launchTarget.trunk,
              initialPrompt,
            })
          : 'planUuid' in launchTarget
            ? await startChat({
                planUuid: launchTarget.planUuid,
                executor: option.executor,
                model: option.model,
                initialPrompt,
                returnTo,
              })
            : await startPrChat({
                projectId: Number(launchTarget.projectId),
                prNumber: launchTarget.prNumber,
                executor: option.executor,
                model: option.model,
                initialPrompt,
                returnTo,
              });
      if (result.status === 'already_running') {
        if (result.connectionId) showSession(result.connectionId);
        else error = 'A session is starting. Try again when it is ready.';
      } else {
        pending =
          'projectChat' in launchTarget && 'chatId' in result
            ? { projectChatId: result.chatId }
            : 'planUuid' in launchTarget
              ? { planUuid: launchTarget.planUuid }
              : 'prUrl' in result
                ? { prUrl: result.prUrl }
                : null;
        chatDialogOpen = false;
      }
    } catch (err) {
      error = extractRemoteErrorMessage(err);
    } finally {
      startingChat = false;
      chatDialogOpen = false;
    }
  }
</script>

{#if windows}
  <div class="flex flex-wrap items-center gap-2">
    <Button
      {variant}
      size="sm"
      class={buttonClass}
      onclick={() => {
        error = null;
        chatDialogOpen = true;
      }}
      disabled={!!startingChat}
      aria-label={label ?? (subject === 'trunk' ? 'Start trunk chat' : `Chat with ${subject}`)}
      >{buttonLabel}</Button
    >
    {#if pending}
      <span role="status" class="text-sm text-muted-foreground">Waiting for session…</span>
    {/if}
    {#if error}<span role="alert" class="text-sm text-red-600 dark:text-red-400">{error}</span>{/if}
  </div>

  <ChatOptionsDialog
    open={chatDialogOpen}
    options={chatExecutorOptions}
    prompts={chatPrompts}
    startingKey={startingChat}
    title={dialogTitle ?? (subject === 'trunk' ? 'Start Trunk Chat' : undefined)}
    onOpenChange={(open) => (chatDialogOpen = open)}
    onselect={start}
  />
{/if}
