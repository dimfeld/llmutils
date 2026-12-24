// The steps of a launch on a managed machine, in their order. Safe for the client.

export const MANAGED_LAUNCH_STEPS = [
  'machine_ready',
  'runner_installed',
  'runner_connected',
  'project_prepared',
  'launch_sent',
  'session_started',
] as const;
export type ManagedLaunchStep = (typeof MANAGED_LAUNCH_STEPS)[number];

export const MANAGED_LAUNCH_STEP_LABELS: Record<ManagedLaunchStep, string> = {
  machine_ready: 'Machine ready',
  runner_installed: 'Runner installed',
  runner_connected: 'Runner connected',
  project_prepared: 'Project prepared',
  launch_sent: 'Launch sent',
  session_started: 'Session started',
};
