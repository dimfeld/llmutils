<script lang="ts">
  import { goto } from '$app/navigation';
  import type { ChatExecutorOption, ChatPrompt } from '$tim/configSchema.js';
  import { startBoardflowInboxChat } from '#lib/remote/boardflow_inbox.remote.js';
  import { startCorrectReview } from '#lib/remote/correct.remote.js';
  import { startChat } from '#lib/remote/plan_actions.remote.js';
  import { startPrChat } from '#lib/remote/review_thread_actions.remote.js';
  import { startChatOnHost } from '#lib/remote/chat_launch.remote.js';
  import { startTrunkChat } from '#lib/remote/trunk_chat_actions.remote.js';
  import { useSessionManager } from '#lib/stores/session_state.svelte.js';
  import { useSessionWindows } from '#lib/stores/session_windows.svelte.js';
  import { getActionPage } from '#lib/stores/action_page.svelte.js';
  import { extractRemoteErrorMessage } from '#lib/utils/remote_error.js';
  import { describeProviderCost } from '#lib/utils/managed_display.js';
  import { DEFAULT_CHAT_EXECUTOR_OPTIONS } from '#lib/utils/chat_executor_options.js';
  import { Button, type ButtonVariant } from '#lib/components/ui/button/index.js';
  import ChatOptionsDialog, {
    type ChatLaunchChoices,
    type ChatPlacement,
  } from './ChatOptionsDialog.svelte';
  import ManagedLaunchStatus from './ManagedLaunchStatus.svelte';

  export type ChatTarget =
    | { planUuid: string }
    | { projectId: string; prNumber: number }
    /** A trunk chat of the project on the server. */
    | { projectId: string; trunkChat: true }
    /**
     * A new chat from the app bar: a trunk chat of the project, or a chat without a project in a
     * directory, on the server or on a runner host. `projectId` is `all` outside a project.
     */
    | { projectId: string; newChat: true }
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
    launch = undefined,
    onopen = undefined,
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
    /** The hosts for a `newChat` target. */
    launch?: ChatLaunchChoices;
    /** Called when the dialog opens, for example to load the hosts again. */
    onopen?: () => void;
  } = $props();

  let subject = $derived(
    'planUuid' in target
      ? 'plan'
      : 'newChat' in target
        ? 'new'
        : 'trunkChat' in target
          ? 'trunk'
          : 'inboxThreadId' in target
            ? 'thread'
            : 'correctReview' in target
              ? 'report'
              : 'PR'
  );
  let buttonLabel = $derived(
    label ?? (subject === 'new' ? 'New chat' : subject === 'trunk' ? 'Trunk chat' : 'Chat')
  );
  const sessions = useSessionManager();
  const windows = useSessionWindows();
  // A plan or PR chat starts on the host that the page around the button selected. Outside such a
  // page, and for the other chats, this is undefined and the server selects the host.
  const page = getActionPage();
  let hostPage = $derived('planUuid' in target || 'prNumber' in target ? page : undefined);
  // Only a chat of a pull request can run on a managed machine, not a chat of a plan.
  let provider = $derived(hostPage?.host.selectedProvider ?? null);
  let unsupportedReason = $derived(
    'planUuid' in target ? (hostPage?.host.unsupportedReason ?? null) : null
  );
  let hostBlocked = $derived(
    hostPage !== undefined &&
      (hostPage.host.problem !== null || hostPage.launch.blocked || unsupportedReason !== null)
  );
  let hostNote = $derived(
    provider
      ? `${hostPage!.host.runsOnNote} ${describeProviderCost(provider)}`
      : hostPage?.host.runsOnNote
  );
  /** A chat that waits for a managed machine. Its session opens when it starts. */
  let managedChat = $state<{ chatId: string; projectRoute?: string } | null>(null);
  let chatDialogOpen = $state(false);
  let startingChat = $state(false);
  let pending = $state<
    | { planUuid: string }
    | { prUrl: string }
    /** `projectRoute` is the project of the session page, when it differs from the target. */
    | { projectChatId: string; projectRoute?: string }
    | null
  >(null);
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
      showSession(
        session.connectionId,
        'projectRoute' in pendingTarget ? pendingTarget.projectRoute : undefined
      );
      pending = null;
    }
  });

  /** Opens the chat start dialog, for example from a keyboard shortcut. */
  export function openDialog(): void {
    if (startingChat) return;
    error = null;
    chatDialogOpen = true;
    onopen?.();
  }

  // Plan and PR chats open in a floating window. The other chats open as a full session page.
  function showSession(connectionId: string, projectRoute?: string): void {
    if ('planUuid' in target || 'prNumber' in target) {
      windows?.open(connectionId);
    } else {
      const project = projectRoute ?? target.projectId;
      void goto(`/projects/${project}/sessions/${encodeURIComponent(connectionId)}`);
    }
  }

  /** Sends a plan or PR chat launch, and follows it in the launch state of the page. */
  async function send<T extends { status: string }>(
    request: (host: { hostId?: string }) => Promise<T>
  ): Promise<T | null> {
    const current = hostPage;
    if (!current) return request({});
    return current.launch.run('Chat', () => request(current.host.request));
  }

  async function start(
    option: ChatExecutorOption,
    initialPrompt: string | undefined,
    title: string | undefined,
    placement?: ChatPlacement
  ): Promise<void> {
    chatDialogOpen = false;
    startingChat = true;
    error = null;
    managedChat = null;
    if (buildInitialPrompt) {
      initialPrompt = buildInitialPrompt(initialPrompt);
    }
    try {
      const launchTarget = target;
      const directory = placement?.directory;
      const result =
        'newChat' in launchTarget
          ? await startChatOnHost({
              hostId: placement?.hostId ?? null,
              ...(placement?.provider ? { provider: placement.provider } : {}),
              ...(directory ? { directory } : { projectId: Number(launchTarget.projectId) }),
              executor: option.executor,
              model: option.model,
              initialPrompt,
              title,
            })
          : 'trunkChat' in launchTarget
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
                : 'prNumber' in launchTarget && provider
                  ? await startChatOnHost({
                      hostId: null,
                      provider: provider.provider,
                      projectId: Number(launchTarget.projectId),
                      prNumber: launchTarget.prNumber,
                      executor: option.executor,
                      model: option.model,
                      initialPrompt,
                      title,
                    })
                  : 'planUuid' in launchTarget
                    ? await send((host) =>
                        startChat({
                          planUuid: launchTarget.planUuid,
                          executor: option.executor,
                          model: option.model,
                          initialPrompt,
                          returnTo,
                          title,
                          ...host,
                        })
                      )
                    : await send((host) =>
                        startPrChat({
                          projectId: Number(launchTarget.projectId),
                          prNumber: launchTarget.prNumber,
                          executor: option.executor,
                          model: option.model,
                          initialPrompt,
                          returnTo,
                          title,
                          ...host,
                        })
                      );
      // The launch status of the page shows an error or an unknown result.
      if (!result || (result.status === 'unknown' && hostPage)) return;
      if (result.status === 'unknown') {
        error = result.message;
      } else if (result.status === 'nothing_to_review') {
        error = result.message;
      } else if (result.status === 'already_running') {
        if (result.connectionId) showSession(result.connectionId);
        else error = 'A session is starting. Try again when it is ready.';
      } else if (result.status === 'queued' && 'chatId' in result) {
        managedChat = {
          chatId: result.chatId,
          ...(directory ? { projectRoute: 'all' } : {}),
        };
      } else {
        pending =
          'chatId' in result
            ? // A chat without a project has no project page.
              { projectChatId: result.chatId, ...(directory ? { projectRoute: 'all' } : {}) }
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
      disabled={startingChat || hostBlocked}
      aria-label={label ??
        (subject === 'new'
          ? 'Start a new chat'
          : subject === 'trunk'
            ? 'Start trunk chat'
            : `Chat with ${subject}`)}>{buttonLabel}</Button
    >
    {#if startingChat}
      <span role="status" class="text-sm text-muted-foreground">Starting chat…</span>
    {:else if pending}
      <span role="status" class="text-sm text-muted-foreground">Waiting for session…</span>
    {/if}
    {#if error}<span role="alert" class="text-sm text-red-600 dark:text-red-400">{error}</span>{/if}
    {#if unsupportedReason}
      <span class="text-sm text-muted-foreground">{unsupportedReason}</span>
    {/if}
    {#if managedChat}
      <ManagedLaunchStatus
        requestId={managedChat.chatId}
        class="text-left text-sm"
        onsession={(connectionId) => showSession(connectionId, managedChat?.projectRoute)}
      />
    {/if}
  </div>

  <ChatOptionsDialog
    open={chatDialogOpen}
    options={chatExecutorOptions}
    prompts={chatPrompts}
    modelOnly={subject === 'report'}
    title={dialogTitle ??
      (subject === 'new' ? 'Start Chat' : subject === 'trunk' ? 'Start Trunk Chat' : undefined)}
    {launch}
    note={hostNote}
    onOpenChange={(open) => (chatDialogOpen = open)}
    onselect={start}
  />
{/if}
