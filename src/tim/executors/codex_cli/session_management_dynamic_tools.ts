import {
  getSessionManagementToolJsonSchema,
  getSessionManagementTools,
  isSessionManagementToolName,
  runSessionManagementTool,
  type SessionManagementTools,
} from '../shared/session_management_tools.js';
import {
  codexDynamicToolCallParamsSchema,
  createCodexDynamicToolFailureResult,
  createCodexDynamicToolTextResult,
  type CodexDynamicToolCallResult,
  type CodexDynamicToolProvider,
} from './app_server_dynamic_tools.js';

/** Trusted context of the runner-owned provider of the session tools. */
export interface CodexSessionManagementToolContext {
  readonly kind: 'tim-session-management';
}

/** Create the runner-owned provider for all session tools of the tool set. */
export function createSessionManagementToolProvider(
  tools: SessionManagementTools
): CodexDynamicToolProvider<CodexSessionManagementToolContext> {
  return {
    context: { kind: 'tim-session-management' },
    definitions: getSessionManagementTools(tools.toolSet).map((definition) => ({
      type: 'function',
      name: definition.name,
      description: definition.description,
      inputSchema: getSessionManagementToolJsonSchema(definition),
    })),
    handler: async (params: unknown): Promise<CodexDynamicToolCallResult> => {
      const envelope = codexDynamicToolCallParamsSchema.safeParse(params);
      if (!envelope.success) {
        return createCodexDynamicToolFailureResult('The tool call request is invalid.');
      }
      const { tool, namespace } = envelope.data;
      if (namespace || !isSessionManagementToolName(tool)) {
        return createCodexDynamicToolFailureResult(`Unknown tool: ${tool}`);
      }
      try {
        return createCodexDynamicToolTextResult(
          true,
          await runSessionManagementTool(tools, tool, envelope.data.arguments)
        );
      } catch (err) {
        return createCodexDynamicToolFailureResult(
          err instanceof Error ? err.message : String(err)
        );
      }
    },
  };
}
