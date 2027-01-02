import type { SessionManager, SessionHost } from '#lib/server/session_manager.js';
import type {
  HeadlessMessage,
  HeadlessServerMessage,
  HeadlessSessionInfo,
} from '../../logging/headless_protocol.js';
import type { StructuredMessage } from '../../logging/structured_messages.js';
import type { TunnelMessage } from '../../logging/tunnel_protocol.js';

import { waitUntil } from './runner_connection.js';

type StructuredInput = StructuredMessage extends infer T
  ? T extends StructuredMessage
    ? Omit<T, 'timestamp'>
    : never
  : never;

export interface TestSessionOptions {
  chatId?: string;
  command?: string;
  title?: string;
  /** The remote host. Without it, the session runs on the server machine. */
  host?: SessionHost;
  repositoryId?: string;
  /** The ID of the plan or PR launch that started the process. */
  launchRequestId?: string;
  linkedPrUrl?: string;
  /** The plan of the command. */
  planUuid?: string;
  /** Called for each message that the server sends. */
  onReceive?: (message: HeadlessServerMessage, session: TestSession) => void;
}

/**
 * The session side of a connection to a `SessionManager`, without a process. It keeps a history
 * with sequence numbers and replays it after a new connection, like `HeadlessAdapter`.
 */
export class TestSession {
  readonly received: HeadlessServerMessage[] = [];
  private readonly history: HeadlessMessage[] = [];
  private seq = 0;
  private requestCount = 0;
  private open = false;

  constructor(
    private manager: SessionManager,
    readonly connectionId: string,
    private readonly options: TestSessionOptions = {}
  ) {
    this.connect();
  }

  /** Connect, or connect again. A different manager is a server that started again. */
  connect(manager: SessionManager = this.manager): void {
    this.manager = manager;
    this.open = true;
    manager.handleWebSocketConnect(
      this.connectionId,
      (message) => this.handle(message),
      undefined,
      this.options.host
    );
    const info: HeadlessSessionInfo = {
      command: this.options.command ?? 'chat',
      interactive: true,
      sessionId: this.connectionId,
      projectChatId: this.options.chatId,
      customTitle: this.options.title,
      repositoryId: this.options.repositoryId,
      launchRequestId: this.options.launchRequestId,
      linkedPrUrl: this.options.linkedPrUrl,
      planUuid: this.options.planUuid,
    };
    this.send({ type: 'session_info', ...info });
    this.send({ type: 'replay_start' });
    for (const message of this.history) this.send(message);
    this.send({ type: 'replay_end' });
  }

  disconnect(): void {
    this.open = false;
    this.manager.handleWebSocketDisconnect(this.connectionId);
  }

  /** The server process stopped. The session continues without a connection. */
  loseServer(): void {
    this.open = false;
  }

  structured(message: StructuredInput): void {
    this.output({
      type: 'structured',
      message: { ...message, timestamp: new Date().toISOString() } as StructuredMessage,
    });
  }

  /** Output of a subagent, which a child process relays or the session names. */
  nestedResponse(text: string, from: { agentName: string } | 'child process'): void {
    const timestamp = new Date().toISOString();
    this.output({
      type: 'structured',
      message: {
        type: 'llm_response',
        text,
        timestamp,
        ...(from === 'child process' ? { transportSource: 'tunnel' as const } : {}),
      },
      ...(from === 'child process' ? {} : from),
    });
  }

  private output(message: TunnelMessage): void {
    // A real root session names its own output like this.
    const output: HeadlessMessage = {
      type: 'output',
      seq: ++this.seq,
      message: { agentName: 'orchestrator', ...message } as TunnelMessage,
    };
    this.history.push(output);
    if (this.open) this.send(output);
  }

  startAgent(): void {
    this.structured({ type: 'user_terminal_input', content: 'initial prompt' });
    this.structured({ type: 'agent_session_start', executor: 'claude' });
  }

  /** An error that the process logs. */
  fail(text: string): void {
    this.output({ type: 'error', args: [text] });
  }

  respond(text: string): void {
    this.structured({ type: 'llm_response', text });
  }

  endTurn(text?: string, success = true): void {
    if (text !== undefined) this.respond(text);
    this.structured({ type: 'agent_session_end', success });
  }

  userInput(content: string, source: 'gui' | 'terminal' = 'gui'): void {
    this.structured({ type: 'user_terminal_input', content, source });
  }

  /** The agent runs `tim request-help`. */
  requestHelp(requestId: string, message: string): void {
    this.structured({
      type: 'prompt_request',
      requestId,
      promptType: 'input',
      promptConfig: { header: 'Help request', message, helpRequest: true },
    });
  }

  prompt(requestId: string, message: string): void {
    this.structured({
      type: 'prompt_request',
      requestId,
      promptType: 'confirm',
      promptConfig: { message },
    });
  }

  answerPrompt(requestId: string): void {
    this.structured({
      type: 'prompt_answered',
      requestId,
      promptType: 'confirm',
      source: 'websocket',
    });
  }

  /** The text of each message that another session or the server sent as input. */
  get inputs(): Array<{ content: string; sourceName?: string }> {
    return this.received.flatMap((message) =>
      message.type === 'user_input' && message.source === 'session'
        ? [{ content: message.content, sourceName: message.sourceName }]
        : []
    );
  }

  receivedTypes(): string[] {
    return this.received.map((message) => message.type);
  }

  /** Send a session tool request directly over the connection. */
  async request(
    tool: string,
    input: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; text: string }> {
    const requestId = `${this.connectionId}-request-${++this.requestCount}`;
    this.send({ type: 'session_tool_request', requestId, tool, input });
    const find = () =>
      this.received.find(
        (message) => message.type === 'session_tool_response' && message.requestId === requestId
      );
    await waitUntil(() => find() !== undefined);
    const response = find();
    if (response?.type !== 'session_tool_response') throw new Error('No response');
    return { ok: response.ok, text: response.ok ? response.result : response.error };
  }

  private send(message: HeadlessMessage): void {
    this.manager.handleWebSocketMessage(this.connectionId, message);
  }

  private handle(message: HeadlessServerMessage): void {
    if (!this.open) throw new Error('The connection is closed');
    this.received.push(message);
    if (message.type === 'user_input') {
      this.structured({
        type: 'user_terminal_input',
        content: message.content,
        source: message.source ?? 'gui',
        ...(message.sourceName ? { sourceName: message.sourceName } : {}),
      });
    }
    this.options.onReceive?.(message, this);
  }
}
