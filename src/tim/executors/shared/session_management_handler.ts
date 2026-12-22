import { getLoggerAdapter } from '../../../logging/adapter.js';
import { HeadlessAdapter } from '../../../logging/headless_adapter.js';
import type {
  SessionManagementToolHandler,
  SessionManagementTools,
  SessionToolSet,
} from './session_management_tools.js';

/** Asks the tim server to run the tool, over the connection of the current session. */
const requestSessionManagementTool: SessionManagementToolHandler = async (tool, args) => {
  const adapter = getLoggerAdapter();
  if (!(adapter instanceof HeadlessAdapter)) {
    throw new Error('The session tools work only in a session that the tim server can connect to.');
  }
  return await adapter.requestSessionTool(tool, args);
};

/** The tools of `ExecutorCommonOptions.sessionManagementTools`, or undefined when it is not set. */
export function createSessionManagementTools(
  toolSet: SessionToolSet | undefined
): SessionManagementTools | undefined {
  return toolSet ? { toolSet, handler: requestSessionManagementTool } : undefined;
}
