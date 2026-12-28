import { onMount } from 'svelte';
import { goto } from '$app/navigation';
import { startPrDecide } from '#lib/remote/pr_decisions.remote.js';
import type { PrDecisionsSummary, StackDecisionsSummary } from '#lib/server/pr_decisions.js';
import { useSessionManager } from '#lib/stores/session_state.svelte.js';
import { useActionPage } from '#lib/stores/action_page.svelte.js';
import type { SessionData } from '#lib/types/session.js';
import {
  findActiveStackSession,
  getDecideScope,
  getStackDecideTarget,
} from '#lib/utils/pr_decide_target.js';
import { numberDecisions } from '$tim/shepherd_bot/decision_numbers.js';

/** After this time without a session, the user can try again. */
const LAUNCH_TIMEOUT_MS = 30_000;

/**
 * The state of the Decide dialog and of the session that it starts, for one stack. Only one session
 * can run in a stack, so all buttons of the stack share it. Make it while a component initializes.
 */
export class PrDecideLauncher {
  readonly #getStack: () => StackDecisionsSummary | null;
  readonly #sessionManager = useSessionManager();
  /** The host and launch state: that of the page around the buttons, or that of the stack. */
  readonly page: ReturnType<typeof useActionPage>;
  #launchTimer: ReturnType<typeof setTimeout> | undefined;

  dialogOpen = $state(false);
  /** The PR of the dialog. It stays set while the dialog closes. */
  target = $state.raw<PrDecisionsSummary | null>(null);
  /**
   * The items that the dialog shows. They do not change while the dialog is open, so that the
   * numbers in the text stay correct.
   */
  scope = $state.raw<PrDecisionsSummary[]>([]);
  /** The number of each item in the dialog, by item ID. */
  itemNumbers = $state.raw<ReadonlyMap<number, number>>(new Map());
  /** The text for the session. It stays when the start fails, or when the user closes the dialog. */
  text = $state('');
  launch = $state.raw<{ prUrl: string; started: boolean; navigate: boolean } | null>(null);
  /** Why the last start failed. */
  message = $state<string | null>(null);
  /** The session that the server reported when it refused a start. */
  blockingConnectionId = $state<string | null>(null);

  activeSession = $derived.by(() => {
    const stack = this.#getStack();
    return stack
      ? findActiveStackSession(stack, (url, commands) =>
          this.#sessionManager.hasActiveSessionForPr(url, commands)
        )
      : undefined;
  });
  disabled = $derived(this.launch !== null || this.activeSession !== undefined);

  constructor(getStack: () => StackDecisionsSummary | null) {
    this.#getStack = getStack;
    this.page = useActionPage(
      () => {
        const stack = getStack();
        const pr = stack ? (this.target ?? getStackDecideTarget(stack)) : null;
        return stack && pr ? { projectId: stack.projectId, prNumber: pr.prNumber } : null;
      },
      { providerActions: null }
    );

    // Open the session that the dialog started. Only `start` sets `launch`, and the server
    // refuses a start while a different session runs in the stack.
    $effect(() => {
      const projectId = this.#getStack()?.projectId;
      if (!this.launch?.started || projectId === undefined) return;
      const { connectionId } = this.#sessionManager.hasActiveSessionForPr(
        this.launch.prUrl,
        'pr-decide'
      );
      if (connectionId) {
        const navigate = this.launch.navigate;
        this.#clearLaunch();
        if (navigate) {
          void goto(`/projects/${projectId}/sessions/${encodeURIComponent(connectionId)}`);
        }
      }
    });

    onMount(() => {
      const unsubscribe = this.#sessionManager.onEvent((eventName, event) => {
        if (eventName !== 'session:disconnect') return;
        const { session } = event as { session: SessionData };
        const { command, linkedPrUrl } = session.sessionInfo;
        if (command === 'pr-decide' && linkedPrUrl === this.launch?.prUrl) {
          this.#clearLaunch();
        }
        if (session.connectionId === this.blockingConnectionId) {
          this.#clearMessage();
        }
      });
      return () => {
        unsubscribe();
        this.#clearLaunch();
      };
    });
  }

  openDialog(pr: PrDecisionsSummary): void {
    const stack = this.#getStack();
    if (this.disabled || !stack) return;
    if (this.target?.prUrl !== pr.prUrl) this.text = '';
    this.target = pr;
    this.scope = getDecideScope(stack, pr);
    // A text that stayed from before can contain numbers, so those items must keep their numbers.
    this.itemNumbers = numberDecisions(
      this.text.trim() ? [...this.itemNumbers.keys()] : [],
      this.scope.flatMap((entry) => entry.decisions.map((decision) => decision.id))
    );
    this.#clearMessage();
    this.dialogOpen = true;
  }

  /** Start the session. Close immediately when the user provided a decision. */
  async start(): Promise<void> {
    const stack = this.#getStack();
    const pr = this.target;
    const { host, launch } = this.page;
    if (!stack || !pr || !this.dialogOpen || this.disabled) return;
    if (host.problem !== null || host.unsupportedReason !== null || launch.blocked) return;
    const message = this.text.trim() || undefined;
    this.#clearMessage();
    this.launch = { prUrl: pr.prUrl, started: false, navigate: !message };
    if (message) this.dialogOpen = false;
    const result = await launch.run('Decide session', () =>
      startPrDecide({
        projectId: stack.projectId,
        prNumber: pr.prNumber,
        message,
        itemIds: message ? [...this.itemNumbers.keys()] : undefined,
        ...host.request,
      })
    );
    if (!result || result.status === 'unknown') {
      if (message && this.launch) this.dialogOpen = true;
      this.#clearLaunch();
      this.message = launch.errorMessage;
      return;
    }
    if (result.status === 'already_running') {
      if (message && this.launch) this.dialogOpen = true;
      this.#clearLaunch();
      this.message = 'A session is already running in this stack';
      this.blockingConnectionId = result.connectionId ?? null;
      return;
    }
    // The component was removed during the request.
    if (!this.launch) return;
    this.launch = { prUrl: pr.prUrl, started: true, navigate: !message };
    this.#launchTimer = setTimeout(() => this.#clearLaunch(), LAUNCH_TIMEOUT_MS);
    this.text = '';
    this.dialogOpen = false;
  }

  #clearLaunch(): void {
    clearTimeout(this.#launchTimer);
    this.launch = null;
  }

  #clearMessage(): void {
    this.message = null;
    this.blockingConnectionId = null;
  }
}
