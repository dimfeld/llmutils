// The status of managed machines and launches, as the web interface gets it. The server computes
// the permitted actions. It contains no credentials and no provider data.

import type { JobStatus } from '$tim/db/job.js';
import type {
  ManagedDeliveryStatus,
  ManagedLaunchState,
  ManagedMachinePhase,
  ManagedPlanAction,
} from '$tim/db/managed_machine.js';
import type { ManagedLaunchStep } from '$tim/launch/managed_steps.js';

export interface ManagedDeliveryPart {
  status: ManagedDeliveryStatus;
  error: string | null;
}

export interface ManagedLaunchView {
  requestId: string;
  kind: 'plan' | 'chat';
  projectId: number | null;
  projectName: string | null;
  /** Null for a chat. */
  planUuid: string | null;
  planNumber: number | null;
  planTitle: string | null;
  /** Null for a chat. */
  action: ManagedPlanAction | null;
  chatTitle: string | null;
  prNumber: number | null;
  state: ManagedLaunchState;
  /** The 1-based place in the queue. Null when the launch is not queued. */
  position: number | null;
  lastStep: ManagedLaunchStep | null;
  error: string | null;
  /** Null when the server has no job of the launch. */
  jobStatus: JobStatus | null;
  delivery: {
    status: ManagedDeliveryStatus;
    publication: ManagedDeliveryPart;
    results: ManagedDeliveryPart;
    reportedAt: string | null;
  };
  /** Null while the launch has no machine. */
  machinePhase: ManagedMachinePhase | null;
  /** The connection ID of the session, when it is known. */
  sessionId: string | null;
  createdAt: string;
  finishedAt: string | null;
  canCancel: boolean;
  canRetryDelivery: boolean;
  /** A delivery check that a user asked for is in progress. */
  checkingDelivery: boolean;
  /** What the user can do after a failure or lost work, or null. */
  advice: string | null;
}

/** What the state of a machine means for the user. */
export type ManagedMachineSituation =
  | 'setting_up'
  | 'working'
  | 'idle'
  | 'asleep'
  | 'asleep_undelivered'
  | 'connection_lost'
  | 'setup_failed'
  | 'delivery_pending'
  | 'delivery_failed'
  | 'cleanup_pending'
  | 'needs_attention';

export interface ManagedMachineView {
  machineId: string;
  hostId: string | null;
  hostName: string | null;
  projectId: number | null;
  projectName: string | null;
  phase: ManagedMachinePhase;
  situation: ManagedMachineSituation;
  severity: 'normal' | 'warning' | 'error';
  /** The state of the machine in plain words. */
  stateText: string;
  connected: boolean;
  revoked: boolean;
  /** The state of the runner connection in plain words. */
  connectionText: string;
  latestLaunch: ManagedLaunchView | null;
  deadline: { kind: 'idle' | 'deletion'; at: string } | null;
  error: string | null;
  /** What the user can do when no button applies, or null. */
  advice: string | null;
  canRetryCleanup: boolean;
  canRevoke: boolean;
  /** The machine has work that is not delivered, or runs a launch. */
  hasUndeliveredWork: boolean;
}

export interface ManagedOverview {
  /** False when tim does not check or clean up the machines now. */
  serviceRunning: boolean;
  activeMachines: number;
  maxActiveMachines: number;
  queue: ManagedLaunchView[];
  machines: ManagedMachineView[];
  /** The recent failed launches that no machine of `machines` shows. */
  failures: ManagedLaunchView[];
}
