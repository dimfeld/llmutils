import * as z from 'zod/v4';
import { isRecord } from '../../../common/type_guards.js';
import {
  SHOW_IMAGE_TOOL_DESCRIPTION,
  SHOW_IMAGE_TOOL_NAME,
  showImageToolArgumentsSchema,
  type ShowImageToolHandler,
} from '../shared/show_image_tool.js';
import {
  codexDynamicToolCallParamsSchema,
  createCodexDynamicToolFailureResult,
  createCodexDynamicToolTextResult,
  type CodexDynamicToolCallResult,
  type CodexDynamicToolFunctionDefinition,
  type CodexDynamicToolProvider,
} from './app_server_dynamic_tools.js';
import { debugLog } from '../../../logging.js';

/** Trusted context of the runner-owned `ShowImage` provider. */
export interface CodexShowImageToolContext {
  readonly kind: 'tim-show-image';
}

/** Build the Codex dynamic tool definition for `ShowImage`. */
export function createShowImageToolDefinition(): CodexDynamicToolFunctionDefinition {
  const inputSchema = z.toJSONSchema(showImageToolArgumentsSchema, {
    target: 'draft-7',
    io: 'input',
  });
  if (!isRecord(inputSchema)) {
    throw new TypeError(`Generated JSON schema for ${SHOW_IMAGE_TOOL_NAME} is not an object`);
  }
  return {
    type: 'function',
    name: SHOW_IMAGE_TOOL_NAME,
    description: SHOW_IMAGE_TOOL_DESCRIPTION,
    inputSchema,
  };
}

/** Create the runner-owned provider for `ShowImage`. */
export function createShowImageToolProvider(
  onShowImage: ShowImageToolHandler
): CodexDynamicToolProvider<CodexShowImageToolContext> {
  return {
    context: { kind: 'tim-show-image' },
    definitions: [createShowImageToolDefinition()],
    handler: async (params: unknown): Promise<CodexDynamicToolCallResult> => {
      const envelope = codexDynamicToolCallParamsSchema.safeParse(params);
      if (!envelope.success) {
        return createCodexDynamicToolFailureResult('The tool call request is invalid.');
      }
      if (envelope.data.tool !== SHOW_IMAGE_TOOL_NAME || envelope.data.namespace) {
        return createCodexDynamicToolFailureResult(`Unknown tool: ${envelope.data.tool}`);
      }

      const args = showImageToolArgumentsSchema.safeParse(envelope.data.arguments);
      if (!args.success) {
        return createCodexDynamicToolFailureResult(
          `Invalid ${SHOW_IMAGE_TOOL_NAME} arguments: ${z.prettifyError(args.error)}`
        );
      }

      try {
        return createCodexDynamicToolTextResult(true, await onShowImage(args.data));
      } catch (err) {
        debugLog(`${SHOW_IMAGE_TOOL_NAME} handler failed:`, err);
        return createCodexDynamicToolFailureResult(
          `The image could not be shown: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
  };
}
