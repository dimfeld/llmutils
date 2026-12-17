// Reactive holder for the browser tests of the decisions. The mocked queries and the mocked
// session manager read it, so the components update when a test changes the data.
export const prDecisionsTestState = $state<{
  stacks: unknown[];
  items: unknown;
  activeSession: { prUrl: string; connectionId: string; command: string } | null;
  version: number;
}>({ stacks: [], items: null, activeSession: null, version: 0 });
