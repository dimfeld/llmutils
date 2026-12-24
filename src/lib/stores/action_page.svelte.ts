// The host choice and launch state of one page, shared with its child components through context.

import { getContext, onMount, setContext } from 'svelte';

import { useSessionManager } from '#lib/stores/session_state.svelte.js';

import { ActionHost, type ActionTarget } from './action_host.svelte.js';
import { ActionLaunch } from './action_launch.svelte.js';

export interface ActionPage {
  host: ActionHost;
  launch: ActionLaunch;
}

const ACTION_PAGE = Symbol('tim.actionPage');

export interface ActionPageOptions {
  watch?: boolean;
  /** See `ActionHost.providerActions`. */
  providerActions?: string | null;
}

/**
 * Make the action state of a page or list row. Call it while a component initializes. With `watch`,
 * an unknown launch of the target shows when the page loads; list rows leave it off.
 */
export function createActionPage(
  target: () => ActionTarget | null,
  options: ActionPageOptions = {}
): ActionPage {
  const sessionManager = useSessionManager();
  const host = new ActionHost(target, options.providerActions);
  const launch = new ActionLaunch({
    target,
    // The launch messages name a host, so a provider gives no name.
    hostName: () => (host.quiet || host.selectedProvider ? null : host.hostName),
    onFailure: () => void host.refresh(),
    watch: options.watch,
  });

  // Availability changes when a host connects or disconnects.
  onMount(() =>
    sessionManager.onEvent?.((eventName) => {
      if (eventName === 'host:updated') void host.refresh();
    })
  );

  return { host, launch };
}

export function setActionPage(page: ActionPage): void {
  setContext(ACTION_PAGE, page);
}

/** The state of the page around the component, when the page has one. */
export function getActionPage(): ActionPage | undefined {
  return getContext<ActionPage | undefined>(ACTION_PAGE);
}

/**
 * The state of the page around the component, or new state for a component that is used without
 * one. An `owned` state has no other component that shows its host and launch status.
 */
export function useActionPage(
  target: () => ActionTarget | null,
  options: ActionPageOptions = {}
): ActionPage & { owned: boolean } {
  const page = getActionPage();
  if (page) return { ...page, owned: false };
  return { ...createActionPage(target, options), owned: true };
}
