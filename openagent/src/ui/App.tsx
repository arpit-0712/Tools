import { Box, Text, useApp, useInput, useStdout } from 'ink';
import TextInput from 'ink-text-input';
import Spinner from 'ink-spinner';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LanguageModelUsage } from 'ai';
import type { OpenAgentConfig, PermissionMode } from '../config/schema.js';
import type { ResolvedProfile } from '../config/loader.js';
import type { Agent, AgentEvents } from '../agent/loop.js';
import type { ModelMessage } from 'ai';
import type { ApprovalRequest, ApprovalResponse } from '../tools/permissions.js';
import type { ToolEvent } from '../tools/types.js';
import type { ToolRegistry } from '../tools/index.js';
import { stripAnsi } from '../utils/text.js';
import { emptyLanguageModelUsage } from '../utils/usage.js';
import { ApprovalPrompt } from './ApprovalPrompt.js';
import { Header } from './Header.js';
import { MessageList } from './MessageList.js';
import type { ApprovalBroker } from './broker.js';
import type { AssistantEntry, Entry, ToolEntry } from './entries.js';
import { createTheme } from './theme.js';

export interface AppProps {
  agent: Agent;
  registry: ToolRegistry;
  broker: ApprovalBroker;
  workspace: string;
  profile: ResolvedProfile;
  config: OpenAgentConfig;
  permissionMode: PermissionMode;
  mcpServers: readonly string[];
  initialEntries?: readonly Entry[];
  onExit?: () => void;
}

export function App(props: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const theme = useMemo(() => createTheme(props.config.ui.theme), [props.config.ui.theme]);

  const [entries, setEntries] = useState<Entry[]>(() => [...(props.initialEntries ?? [])]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState<ApprovalRequest | undefined>(undefined);
  const [expandedTools, setExpandedTools] = useState(props.config.ui.showToolDetails === 'expanded');
  const [tokens, setTokens] = useState<LanguageModelUsage>(() => props.agent.usage);
  const [contextTokens, setContextTokens] = useState(() => props.agent.currentContextTokens());

  const abortRef = useRef<AbortController | undefined>(undefined);
  const assistantIdRef = useRef<string | undefined>(undefined);
  const idCounter = useRef(0);
  const mountedRef = useRef(true);

  const nextId = useCallback((prefix: string): string => {
    idCounter.current += 1;
    return `${prefix}-${Date.now().toString(36)}-${idCounter.current}`;
  }, []);

  const addStatus = useCallback((
    text: string,
    level: 'info' | 'warn' | 'error' | 'success' = 'info',
  ): void => {
    setEntries((previous) => [
      ...previous,
      { kind: 'status', id: nextId('status'), text, level, timestamp: Date.now() },
    ]);
  }, [nextId]);

  const finalizeAssistant = useCallback((removeIfEmpty = false): void => {
    const id = assistantIdRef.current;
    if (id === undefined) return;
    assistantIdRef.current = undefined;
    setEntries((previous) => {
      const next: Entry[] = [];
      for (const entry of previous) {
        if (entry.id !== id || entry.kind !== 'assistant') {
          next.push(entry);
          continue;
        }
        if (removeIfEmpty && entry.text.trim() === '' && (entry.reasoning ?? '').trim() === '') continue;
        next.push({ ...entry, streaming: false });
      }
      return next;
    });
  }, []);

  const ensureAssistant = useCallback((): void => {
    if (assistantIdRef.current !== undefined) return;
    const id = nextId('assistant');
    assistantIdRef.current = id;
    const entry: AssistantEntry = {
      kind: 'assistant',
      id,
      text: '',
      timestamp: Date.now(),
      streaming: true,
    };
    setEntries((previous) => [...previous, entry]);
  }, [nextId]);

  const appendAssistant = useCallback((delta: string): void => {
    ensureAssistant();
    const id = assistantIdRef.current;
    if (id === undefined) return;
    setEntries((previous) => previous.map((entry) =>
      entry.id === id && entry.kind === 'assistant'
        ? { ...entry, text: entry.text + delta, streaming: true }
        : entry));
  }, [ensureAssistant]);

  const appendReasoning = useCallback((delta: string): void => {
    if (delta === '') return;
    ensureAssistant();
    const id = assistantIdRef.current;
    if (id === undefined) return;
    setEntries((previous) => previous.map((entry) =>
      entry.id === id && entry.kind === 'assistant'
        ? { ...entry, reasoning: `${entry.reasoning ?? ''}${delta}`, streaming: true }
        : entry));
  }, [ensureAssistant]);

  const handleToolEvent = useCallback((event: ToolEvent): void => {
    if (event.type === 'tool-start') {
      finalizeAssistant(true);
      setEntries((previous) => {
        if (previous.some((entry) => entry.kind === 'tool' && entry.callId === event.id)) return previous;
        const entry: ToolEntry = {
          kind: 'tool',
          id: event.id,
          callId: event.id,
          name: event.name,
          summary: event.summary,
          status: 'pending',
          category: event.category,
        };
        return [...previous, entry];
      });
      return;
    }

    if (event.type === 'tool-approved') {
      updateTool(setEntries, event.id, (entry) => ({ ...entry, status: 'running' }));
      return;
    }

    if (event.type === 'tool-denied') {
      updateTool(setEntries, event.id, (entry) => ({
        ...entry,
        status: 'denied',
        output: event.reason,
      }));
      return;
    }

    if (event.type === 'tool-result') {
      updateTool(setEntries, event.id, (entry) => ({
        ...entry,
        status: event.isError ? 'error' : 'done',
        output: stripAnsi(event.content),
        ...(event.diff === undefined ? {} : { diff: event.diff }),
        durationMs: event.durationMs,
      }));
    }
  }, [finalizeAssistant]);

  useEffect(() => {
    mountedRef.current = true;
    props.registry.setEventSink(handleToolEvent);
    const unsubscribe = props.broker.subscribe((request) => {
      if (mountedRef.current) setPending(request);
    });
    return () => {
      mountedRef.current = false;
      props.registry.setEventSink(undefined);
      unsubscribe();
      abortRef.current?.abort();
      props.broker.close();
    };
  }, [props.registry, props.broker, handleToolEvent]);

  useEffect(() => {
    if (entries.length === 0) {
      addStatus(
        `Connected to ${props.profile.providerId}/${props.profile.model}. Type /help for commands.`,
        'info',
      );
    }
    // Initial mount only: later statuses are added explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useInput((character, key) => {
    if (key.ctrl && character === 'c') {
      if (busy) {
        abortRef.current?.abort();
        setStatus('Interrupting…');
      } else {
        props.onExit?.();
        exit();
      }
      return;
    }
    if (key.escape && busy) {
      abortRef.current?.abort();
      setStatus('Interrupting…');
      return;
    }
    if (key.ctrl && character === 'o') {
      setExpandedTools((value) => !value);
      return;
    }
    if (key.ctrl && character === 'l') {
      setEntries([]);
      assistantIdRef.current = undefined;
    }
  });

  const agentEvents = useMemo<AgentEvents>(() => ({
    onTextDelta: (delta) => appendAssistant(delta),
    onReasoningDelta: (delta) => appendReasoning(delta),
    onStatus: (message) => setStatus(message),
    onWarning: (message) => addStatus(message, 'warn'),
    onCompaction: (event) => {
      addStatus(
        `Compacted ${event.summarizedMessages} message(s): ~${event.tokensBefore.toLocaleString()} → ~${event.tokensAfter.toLocaleString()} tokens${event.usedFallback ? ' (fallback summary)' : ''}.`,
        'success',
      );
      setContextTokens(props.agent.currentContextTokens());
    },
    onUsage: (_runUsage, totalUsage) => {
      setTokens(totalUsage);
      setContextTokens(props.agent.currentContextTokens());
    },
    onStepFinish: () => {
      setContextTokens(props.agent.currentContextTokens());
    },
  }), [addStatus, appendAssistant, appendReasoning, props.agent]);

  const refreshMetrics = useCallback((): void => {
    setTokens(props.agent.usage);
    setContextTokens(props.agent.currentContextTokens());
  }, [props.agent]);

  const submit = useCallback(async (raw: string): Promise<void> => {
    const text = raw.trim();
    if (text === '' || busy) return;
    setInput('');

    if (text.startsWith('/')) {
      await handleCommand(text, {
        agent: props.agent,
        addStatus,
        setEntries,
        setStatus,
        setBusy,
        setTokens,
        setContextTokens,
        refreshMetrics,
        nextId,
        assistantIdRef,
        exit,
        onExit: props.onExit,
        registry: props.registry,
        sessionId: props.agent.sessionId,
        agentEvents,
      });
      return;
    }

    const userEntry: Entry = {
      kind: 'user',
      id: nextId('user'),
      text,
      timestamp: Date.now(),
    };
    setEntries((previous) => [...previous, userEntry]);
    setBusy(true);
    setStatus('thinking…');

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await props.agent.send(text, agentEvents, controller.signal);
      finalizeAssistant(true);
      refreshMetrics();
      if (result.aborted) {
        setStatus('Interrupted.');
        addStatus('Request interrupted by user. Partial output was kept in the session.', 'warn');
      } else {
        setStatus('');
      }
    } catch (error) {
      finalizeAssistant(false);
      const message = error instanceof Error ? error.message : String(error);
      const hint = typeof error === 'object' && error !== null && 'hint' in error && typeof error.hint === 'string'
        ? error.hint
        : undefined;
      addStatus(`${message}${hint === undefined ? '' : `\nHint: ${hint}`}`, 'error');
      setStatus('');
      refreshMetrics();
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        abortRef.current = undefined;
      }
    }
  }, [addStatus, agentEvents, busy, finalizeAssistant, nextId, props.agent, props.onExit, refreshMetrics]);

  const columns = stdout?.columns ?? 80;

  return (
    <Box flexDirection="column">
      <Header
        workspace={props.workspace}
        profile={props.profile}
        tokens={tokens}
        contextTokens={contextTokens}
        sessionId={props.agent.sessionId}
        permissionMode={props.permissionMode}
        mcpServers={props.mcpServers}
        showTokenUsage={props.config.ui.showTokenUsage}
        theme={theme}
      />

      <MessageList
        entries={entries}
        theme={theme}
        expandedTools={expandedTools}
        animations={props.config.ui.animations}
        maxVisible={props.config.ui.maxVisibleMessages}
      />

      {pending !== undefined ? (
        <ApprovalPrompt
          key={pending.id}
          request={pending}
          theme={theme}
          onDecision={(response: ApprovalResponse) => {
            setPending(undefined);
            props.broker.respond(response);
          }}
        />
      ) : null}

      <Box flexDirection="column" paddingX={1} marginTop={1}>
        {busy ? (
          <Box>
            <Text color={theme.colors.accent}>
              <Spinner type="dots" />
            </Text>
            <Text color={theme.colors.muted}>{` ${status === '' ? 'working…' : status}`}</Text>
          </Box>
        ) : status !== '' ? (
          <Text color={theme.colors.muted}>{status}</Text>
        ) : null}

        <Box>
          <Text bold color={pending === undefined ? theme.colors.user : theme.colors.muted}>
            {pending === undefined ? '❯ ' : '⏸ '}
          </Text>
          <TextInput
            value={input}
            onChange={setInput}
            onSubmit={(value) => {
              void submit(value);
            }}
            focus={!busy && pending === undefined}
            placeholder={busy ? 'press esc to interrupt' : 'Ask openagent to build, fix, or explain…'}
          />
        </Box>

        <Text color={theme.colors.muted} wrap="truncate">
          enter send · esc interrupt · ctrl+o tools · ctrl+l clear view · ctrl+c exit
          {columns < 90 ? '' : `  ·  ${entries.length} events`}
        </Text>
      </Box>
    </Box>
  );
}

interface CommandContext {
  agent: Agent;
  addStatus: (text: string, level?: 'info' | 'warn' | 'error' | 'success') => void;
  setEntries: React.Dispatch<React.SetStateAction<Entry[]>>;
  setStatus: (value: string) => void;
  setBusy: (value: boolean) => void;
  setTokens: (value: LanguageModelUsage) => void;
  setContextTokens: (value: number) => void;
  refreshMetrics: () => void;
  nextId: (prefix: string) => string;
  assistantIdRef: React.MutableRefObject<string | undefined>;
  exit: () => void;
  onExit: (() => void) | undefined;
  registry: ToolRegistry;
  sessionId: string | undefined;
  agentEvents: AgentEvents;
}

async function handleCommand(command: string, context: CommandContext): Promise<void> {
  const [name] = command.slice(1).split(/\s+/, 1);
  switch (name) {
    case 'help':
      context.addStatus(
        [
          'Commands:',
          '  /help      show this help',
          '  /compact   summarize and shrink the conversation',
          '  /clear     start a fresh conversation (same process and tools)',
          '  /tools     list available tools',
          '  /session   show session id and persistence status',
          '  /exit      quit openagent',
          '',
          'Keys: ctrl+c abort/exit · esc interrupt · ctrl+o expand tools · ctrl+l clear view',
        ].join('\n'),
        'info',
      );
      return;
    case 'exit':
    case 'quit':
      context.onExit?.();
      context.exit();
      return;
    case 'tools': {
      const names = context.registry.toolNames;
      context.addStatus(`Tools (${names.length}): ${names.join(', ')}`, 'info');
      return;
    }
    case 'session':
      context.addStatus(
        context.sessionId === undefined
          ? 'Session persistence is disabled for this run.'
          : `Session: ${context.sessionId} (stored in the configured sessions directory)`,
        'info',
      );
      return;
    case 'clear':
      context.setBusy(true);
      try {
        await context.agent.resetConversation();
        context.setEntries([]);
        context.assistantIdRef.current = undefined;
        context.setTokens(emptyLanguageModelUsage());
        context.setContextTokens(0);
        context.setStatus('Started a fresh conversation.');
      } catch (error) {
        context.addStatus(`Failed to clear conversation: ${error instanceof Error ? error.message : String(error)}`, 'error');
      } finally {
        context.setBusy(false);
      }
      return;
    case 'compact': {
      context.setBusy(true);
      context.setStatus('Compacting context…');
      try {
        const result = await context.agent.compactNow(context.agentEvents);
        if (result === undefined || !result.compacted) {
          context.addStatus('Nothing to compact yet.', 'warn');
        }
        context.refreshMetrics();
        context.setStatus('');
      } catch (error) {
        context.addStatus(`Compaction failed: ${error instanceof Error ? error.message : String(error)}`, 'error');
        context.setStatus('');
      } finally {
        context.setBusy(false);
      }
      return;
    }
    default:
      context.addStatus(`Unknown command: /${name ?? ''}. Type /help for available commands.`, 'warn');
  }
}

/** Convert persisted ModelMessages into display entries for --resume. */
export function entriesFromMessages(messages: readonly ModelMessage[]): Entry[] {
  const entries: Entry[] = [];
  let counter = 0;
  const toolNames = new Map<string, string>();

  for (const message of messages) {
    counter += 1;
    if (message.role === 'user') {
      entries.push({
        kind: 'user',
        id: `resume-user-${counter}`,
        text: renderMessageText(message.content),
        timestamp: Date.now(),
      });
      continue;
    }
    if (message.role === 'assistant') {
      if (typeof message.content === 'string') {
        if (message.content.trim() !== '') {
          entries.push({
            kind: 'assistant',
            id: `resume-assistant-${counter}`,
            text: message.content,
            timestamp: Date.now(),
            streaming: false,
          });
        }
        continue;
      }
      const textParts: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text') textParts.push(part.text);
        else if (part.type === 'tool-call') {
          toolNames.set(part.toolCallId, part.toolName);
          entries.push({
            kind: 'tool',
            id: part.toolCallId,
            callId: part.toolCallId,
            name: part.toolName,
            summary: summarizeArgs(part.input),
            status: 'done',
            category: 'other',
          });
        }
      }
      if (textParts.join('').trim() !== '') {
        entries.push({
          kind: 'assistant',
          id: `resume-assistant-${counter}`,
          text: textParts.join(''),
          timestamp: Date.now(),
          streaming: false,
        });
      }
      continue;
    }
    if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue;
        const name = toolNames.get(part.toolCallId) ?? part.toolName;
        const existing = entries.find((entry) => entry.kind === 'tool' && entry.callId === part.toolCallId);
        const output = renderToolResult(part.output);
        if (existing !== undefined && existing.kind === 'tool') {
          existing.name = name;
          existing.output = output;
          existing.status = output.startsWith('Error:') ? 'error' : 'done';
        } else {
          entries.push({
            kind: 'tool',
            id: part.toolCallId,
            callId: part.toolCallId,
            name,
            summary: '',
            status: output.startsWith('Error:') ? 'error' : 'done',
            output,
            category: 'other',
          });
        }
      }
    }
  }

  return entries;
}

function renderMessageText(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const part of content) {
    if (isTextPart(part)) parts.push(part.text);
  }
  return parts.join('');
}

function isTextPart(part: unknown): part is { type: 'text'; text: string } {
  return typeof part === 'object'
    && part !== null
    && 'type' in part
    && part.type === 'text'
    && 'text' in part
    && typeof part.text === 'string';
}

function renderToolResult(result: unknown): string {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2) ?? String(result);
  } catch {
    return String(result);
  }
}

function summarizeArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return '';
  const record = args as Record<string, unknown>;
  const target = record.path ?? record.command ?? record.pattern;
  if (typeof target === 'string') return target.length > 100 ? `${target.slice(0, 97)}…` : target;
  return '';
}

function updateTool(
  setEntries: React.Dispatch<React.SetStateAction<Entry[]>>,
  callId: string,
  update: (entry: ToolEntry) => ToolEntry,
): void {
  setEntries((previous) => previous.map((entry) =>
    entry.kind === 'tool' && entry.callId === callId ? update(entry) : entry));
}
