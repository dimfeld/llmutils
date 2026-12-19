import type { Snippet } from 'svelte';
import type { ProposalPayload, ProposalType } from '$tim/scheduled_tasks/proposals.js';

/** The props of the editor of one proposal type. The card keeps the text and does the actions. */
export interface ProposalEditorProps<T extends ProposalType = ProposalType> {
  payload: ProposalPayload<T>;
  projectId: number;
  /** An action is active, so the user must not change the text. */
  disabled: boolean;
  /** The text of the error for a field. */
  fieldError?: { field?: string; message: string } | null;
  onedit: (payload: ProposalPayload<T>) => void;
  /** Apply the proposal. The options are for the action of the type on the server. */
  onapply: (options: unknown) => void;
  /** The buttons that all types have. They go after the buttons of the type. */
  children: Snippet;
}
