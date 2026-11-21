#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink';
import type { LanguageModel, LanguageModelUsage, ModelMessage } from 'ai';
import { Agent, type AgentEvents, type AgentRunResult } from './agent/loop.js';
import { buildSystemPrompt, type PromptContext } from './agent/prompts.js';
import { SessionStore, type Session } from './agent/session.js';
import {
  getConfigPaths,
  loadConfig,
  renderConfigYaml,
  writeDefaultConfig,
  type CliOverrides,
  type LoadedConfig,
} from './config/loader.js';
import { permissionModeSchema, type PermissionMode } from './config/schema.js';
import { createLanguageModel, listProviderModels } from './providers/factory.js';
import { App, entriesFromMessages } from './ui/App.js';
import { ApprovalBroker } from './ui/broker.js';
import type { Entry } from './ui/entries.js';
import {
  createPermissionManager,
  createToolRegistry,
  type PermissionManager,
  type ToolEvent,
  type ToolRegistry,
} from './tools/index.js';
import { McpManager, type McpConnectionReport } from './tools/mcp.js';
import { OpenAgentError, UsageError, formatError, normalizeError, toError } from './utils/errors.js';
import { createLogger, type Logger } from './utils/logger.js';
import { expandPath, fileExists } from './utils/paths.js';
import { redactSecrets, truncateMiddle } from './utils/text.js';
import { toLegacyUsage } from './utils/usage.js';

const VERSION = '0.1.0';

// Piping to tools such as `head` closes stdout early. Exit quietly instead of
// crashing with an unhandled EPIPE error.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

interface GlobalCliOptions {
  config?: string;
  cwd?: string;
  profile?: string;
  provider?: string;
  model?: string;
  permissionMode?: string;
  autoApprove?: string[];
  disableTool?: string[];
  disableMcp?: boolean;
  temperature?: number;
  maxTokens?: number;
  maxSteps?: number;
  contextWindow?: number;
  systemPrompt?: string;
  print?: string;
  json?: boolean;
  streamJson?: boolean;
  session?: string;
  continue?: boolean;
  save: boolean;
  debug?: boolean;
  quiet?: boolean;
}

interface CommonOptions {
  config?: string;
  cwd?: string;
  debug?: boolean;
  quiet?: boolean;
}

interface ConfigInitOptions extends CommonOptions {
  force?: boolean;
}

interface ModelsOptions extends CommonOptions {
  provider?: string;
  remote?: boolean;
  json?: boolean;
}

interface SessionsListOptions extends CommonOptions {
  json?: boolean;
}

interface SessionsShowOptions extends CommonOptions {
  json?: boolean;
  messages?: boolean;
}

interface SessionsDeleteOptions extends CommonOptions {
  force?: boolean;
}

interface OutputFormat {
  kind: 'text' | 'json' | 'stream-json';
}

interface PreparedRun {
  loaded: LoadedConfig;
  logger: Logger;
  session: Session | undefined;
  store: SessionStore | undefined;
  mcp: McpManager | undefined;
  permissions: PermissionManager;
  registry: ToolRegistry;
  agent: Agent;
  warnings: string[];
  mcpServers: string[];
}

const program = new Command();

program
  .name('openagent')
  .description('Model-agnostic agentic coding CLI for the terminal.')
  .version(VERSION, '-v, --version', 'Print the version and exit.')
  .argument('[prompt...]', 'Prompt to run headlessly. With no prompt, starts the interactive UI.')
  .option('-c, --config <path>', 'Explicit config file (also OPENAGENT_CONFIG).')
  .option('--cwd <dir>', 'Working directory for the session (defaults to the current directory).')
  .option('--profile <name>', 'Configuration profile to use.')
  .option('--provider <id>', 'Override the profile provider.')
  .option('--model <id>', 'Override the profile model.')
  .option('--permission-mode <mode>', 'default | acceptEdits | plan | bypass.')
  .option('--auto-approve <tool>', 'Approve a tool without prompting (repeatable or comma-separated).', collectList, [])
  .option('--disable-tool <tool>', 'Remove a tool from the registry (repeatable or comma-separated).', collectList, [])
  .option('--disable-mcp', 'Do not connect any configured MCP servers.')
  .option('--temperature <number>', 'Sampling temperature (0–2).', parseFloatArg)
  .option('--max-tokens <number>', 'Maximum tokens per model step.', parseIntegerArg)
  .option('--max-steps <number>', 'Maximum agent steps per turn.', parseIntegerArg)
  .option('--context-window <number>', 'Override the model context window in tokens.', parseIntegerArg)
  .option('--system-prompt <text>', 'Replace the profile system prompt.')
  .option('-p, --print <prompt>', 'Run one prompt headlessly and exit.')
  .option('--json', 'Headless: print one JSON result object.')
  .option('--stream-json', 'Headless: print newline-delimited JSON events.')
  .option('--session <id>', 'Resume a specific saved session.')
  .option('--continue', 'Resume the most recent session for this workspace.')
  .option('--no-save', 'Do not create or persist a session.')
  .option('--debug', 'Enable debug logging.')
  .option('--quiet', 'Silence logs (stdout still carries the answer).')
  .addHelpText(
    'after',
    [
      '',
      'Examples:',
      '  openagent                                  start the interactive UI',
      '  openagent "fix the failing tests"          run one headless prompt',
      '  openagent -p "explain src/cli.tsx" --json  machine-readable result',
      '  openagent --profile local                 use Ollama instead of a cloud provider',
      '  openagent --session 20260101-120000-ab12cd',
      '  openagent config init                     write a commented reference config',
      '',
      'Permissions:',
      '  Headless runs deny mutating tools unless you pass --permission-mode',
      '  acceptEdits|bypass, or --auto-approve <tool>.',
      '',
    ].join('\n'),
  )
  .action(async (promptParts: string[], options: GlobalCliOptions, command: Command) => {
    await runDefault(promptParts, command.optsWithGlobals() as GlobalCliOptions, options);
  });

const configCommand = program.command('config').description('Inspect, validate, and initialize configuration.');

configCommand
  .command('path')
  .description('Print the configuration files openagent looks for.')
  .option('--cwd <dir>', 'Working directory used to resolve project config.')
  .option('-c, --config <path>', 'Explicit config file to report.')
  .action(async (_options: CommonOptions, command: Command) => {
    const options = command.optsWithGlobals() as CommonOptions;
    const cwd = resolveCwd(options.cwd);
    const paths = getConfigPaths({ cwd, ...(options.config === undefined ? {} : { configPath: options.config }) });
    const rows: Array<[string, string, boolean]> = [
      ['global', paths.global, await fileExists(paths.global)],
      ['project (.openagent)', paths.projectNested, await fileExists(paths.projectNested)],
      ['project (.openagent.yaml)', paths.projectRoot, await fileExists(paths.projectRoot)],
    ];
    if (paths.explicit !== undefined) {
      rows.push(['explicit', paths.explicit, await fileExists(paths.explicit)]);
    }
    for (const [label, file, exists] of rows) {
      process.stdout.write(`${exists ? '✓' : '·'} ${label.padEnd(24)} ${file}\n`);
    }
  });

configCommand
  .command('init [path]')
  .description('Write a complete reference config (defaults to ./.openagent.yaml).')
  .option('--force', 'Overwrite an existing file.')
  .option('--cwd <dir>', 'Working directory used to resolve the default path.')
  .action(async (target: string | undefined, _options: ConfigInitOptions, command: Command) => {
    const options = command.optsWithGlobals() as ConfigInitOptions;
    const cwd = resolveCwd(options.cwd);
    const destination = target === undefined || target.trim() === ''
      ? path.join(cwd, '.openagent.yaml')
      : path.resolve(cwd, expandPath(target));
    await writeDefaultConfig(destination, options.force === true);
    process.stdout.write(`Wrote ${destination}\n`);
    process.stdout.write('Edit it, then run `openagent config validate`.\n');
  });

configCommand
  .command('show')
  .description('Print the fully merged configuration (secrets redacted).')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (_options: CommonOptions, command: Command) => {
    const options = command.optsWithGlobals() as CommonOptions;
    const loaded = await loadForOptions(options);
    process.stdout.write(redactSecrets(renderConfigYaml(loaded.config)));
  });

configCommand
  .command('validate')
  .description('Load and validate the merged configuration.')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (_options: CommonOptions, command: Command) => {
    const options = command.optsWithGlobals() as CommonOptions;
    const loaded = await loadForOptions(options);
    process.stdout.write(`Configuration is valid.\n`);
    process.stdout.write(`Profile: ${loaded.profile.name} (${loaded.profile.providerId}/${loaded.profile.model})\n`);
    if (loaded.sources.length === 0) {
      process.stdout.write('Sources: built-in defaults only\n');
    } else {
      process.stdout.write(`Sources:\n${loaded.sources.map((source) => `  - ${source}`).join('\n')}\n`);
    }
  });

program
  .command('models [provider]')
  .description('List configured models, optionally querying the provider.')
  .option('--provider <id>', 'Provider to list (alternative to the positional argument).')
  .option('--remote', 'Query the provider API for its current model list.')
  .option('--json', 'Print JSON.')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (providerArg: string | undefined, _options: ModelsOptions, command: Command) => {
    const options = command.optsWithGlobals() as ModelsOptions;
    const loaded = await loadForOptions(options);
    const requested = options.provider ?? providerArg;
    const providerIds = requested === undefined
      ? Object.keys(loaded.config.providers)
      : [requested];

    if (providerIds.length === 0) {
      throw new UsageError('No providers are configured.', {
        hint: 'Add a provider to .openagent.yaml or use the built-in defaults.',
      });
    }

    const results = [];
    for (const providerId of providerIds) {
      results.push(await listProviderModels(loaded.config, providerId, { remote: options.remote === true }));
    }

    if (options.json === true) {
      process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
      return;
    }

    for (const result of results) {
      process.stdout.write(`${result.providerId} (${result.type}) · ${result.source}\n`);
      if (result.warning !== undefined) {
        process.stdout.write(`  warning: ${result.warning}\n`);
      }
      if (result.models.length === 0) {
        process.stdout.write('  (no models configured; pass --model explicitly)\n');
        continue;
      }
      for (const model of result.models) {
        const marker = model === result.defaultModel ? '*' : ' ';
        process.stdout.write(`  ${marker} ${model}\n`);
      }
    }
    process.stdout.write('\n* = provider defaultModel\n');
  });

const sessionsCommand = program.command('sessions').description('List, inspect, and delete saved sessions.');

sessionsCommand
  .command('list')
  .description('List saved sessions, newest first.')
  .option('--json', 'Print JSON.')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (_options: SessionsListOptions, command: Command) => {
    const options = command.optsWithGlobals() as SessionsListOptions;
    const { store } = await sessionStoreFor(options);
    const sessions = await store.list();
    if (options.json === true) {
      process.stdout.write(`${JSON.stringify(sessions, null, 2)}\n`);
      return;
    }
    if (sessions.length === 0) {
      process.stdout.write(`No sessions in ${store.directory}.\n`);
      return;
    }
    process.stdout.write(`${'ID'.padEnd(28)} ${'UPDATED'.padEnd(20)} ${'MSGS'.padStart(5)}  TITLE\n`);
    for (const session of sessions) {
      const updated = session.updatedAt.replace('T', ' ').slice(0, 19);
      const title = truncateMiddle(session.title, 70).text;
      process.stdout.write(`${session.id.padEnd(28)} ${updated.padEnd(20)} ${String(session.messageCount).padStart(5)}  ${title}\n`);
    }
    process.stdout.write(`\n${sessions.length} session(s) in ${store.directory}\n`);
  });

sessionsCommand
  .command('show <id>')
  .description('Show session metadata and optionally the stored messages.')
  .option('--json', 'Print JSON (includes every message).')
  .option('--messages', 'Print the stored conversation.')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (id: string, _options: SessionsShowOptions, command: Command) => {
    const options = command.optsWithGlobals() as SessionsShowOptions;
    const { store } = await sessionStoreFor(options);
    const session = await store.load(id);

    if (options.json === true) {
      process.stdout.write(`${JSON.stringify({
        meta: session.meta,
        usage: toLegacyUsage(session.tokenUsage),
        messageCount: session.messages.length,
        messages: session.messages,
      }, null, 2)}\n`);
      return;
    }

    process.stdout.write(`Session:  ${session.meta.id}\n`);
    process.stdout.write(`Title:    ${session.meta.title}\n`);
    process.stdout.write(`Created:  ${session.meta.createdAt}\n`);
    process.stdout.write(`Workspace:${session.meta.cwd}\n`);
    process.stdout.write(`Profile:  ${session.meta.profile} (${session.meta.provider}/${session.meta.model})\n`);
    process.stdout.write(`Messages: ${session.messages.length}\n`);
    process.stdout.write(`Tokens:   ${(session.tokenUsage.totalTokens ?? 0).toLocaleString()}\n`);
    process.stdout.write(`File:     ${session.filePath}\n`);

    if (options.messages === true) {
      process.stdout.write('\n');
      for (const message of session.messages) {
        process.stdout.write(`── ${message.role} ──\n${renderMessage(message)}\n\n`);
      }
    }
  });

sessionsCommand
  .command('delete <id>')
  .description('Delete a saved session.')
  .option('--force', 'Required; confirms the deletion.')
  .option('-c, --config <path>', 'Explicit config file.')
  .option('--cwd <dir>', 'Working directory used to load the config.')
  .action(async (id: string, _options: SessionsDeleteOptions, command: Command) => {
    const options = command.optsWithGlobals() as SessionsDeleteOptions;
    if (options.force !== true) {
      throw new UsageError('Refusing to delete a session without --force.', {
        hint: `Run: openagent sessions delete ${id} --force`,
      });
    }
    const { store } = await sessionStoreFor(options);
    await store.delete(id);
    process.stdout.write(`Deleted session ${id}.\n`);
  });

program.addHelpText('after', '\nRun `openagent <command> --help` for command-specific options.\n');

async function main(): Promise<void> {
  try {
    await program.parseAsync(process.argv);
  } catch (error) {
    if (isCommanderExit(error)) throw error;
    const normalized = normalizeError(error);
    const format = detectOutputFormat(process.argv);
    if (format.kind === 'json') {
      process.stdout.write(`${JSON.stringify({ error: serializableError(normalized) }, null, 2)}\n`);
    } else if (format.kind === 'stream-json') {
      process.stdout.write(`${JSON.stringify({ type: 'error', ...serializableError(normalized) })}\n`);
    } else {
      process.stderr.write(`${formatError(normalized, process.argv.includes('--debug'))}\n`);
    }
    process.exitCode = normalized.exitCode;
  }
}

async function runDefault(
  promptParts: string[],
  options: GlobalCliOptions,
  _rawOptions: GlobalCliOptions,
): Promise<void> {
  const positional = promptParts.join(' ').trim();
  const printPrompt = options.print?.trim() ?? '';
  if (positional !== '' && printPrompt !== '') {
    throw new UsageError('Pass either a positional prompt or --print, not both.', {
      hint: 'Example: openagent -p "summarize the repo"',
    });
  }
  if (options.json === true && options.streamJson === true) {
    throw new UsageError('--json and --stream-json are mutually exclusive.');
  }

  let prompt = printPrompt !== '' ? printPrompt : positional;
  const format = detectOutputFormatFromOptions(options);

  if (!process.stdin.isTTY) {
    const piped = (await readStdin()).trim();
    if (prompt === '') {
      prompt = piped;
    } else if (piped !== '') {
      prompt = `${prompt}\n\n<stdin>\n${piped}\n</stdin>`;
    }
  }

  if (prompt === '') {
    if (options.json === true || options.streamJson === true) {
      throw new UsageError('Headless output formats require a prompt or piped stdin.');
    }
    await runInteractive(options);
    return;
  }

  await runHeadless(prompt, options, format);
}

async function runHeadless(prompt: string, options: GlobalCliOptions, format: OutputFormat): Promise<void> {
  const prepared = await prepareRun(options, { interactive: false });
  const controller = new AbortController();
  const onSigint = (): void => {
    if (controller.signal.aborted) {
      process.exit(130);
    }
    controller.abort(new Error('Interrupted by user.'));
  };
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigint);

  const startedAt = Date.now();
  let streamedText = '';
  let wroteText = false;
  const toolEvents: Array<Record<string, unknown>> = [];

  const emit = (record: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  };

  prepared.registry.setEventSink((event: ToolEvent) => {
    if (format.kind === 'stream-json') {
      emit(toolEventRecord(event));
    } else if (format.kind === 'json') {
      toolEvents.push(toolEventRecord(event));
    }
  });

  const events: AgentEvents = {
    onTextDelta: (delta) => {
      if (format.kind !== 'text') return;
      streamedText += delta;
      if (delta !== '') {
        process.stdout.write(delta);
        wroteText = true;
      }
    },
    onReasoningDelta: (delta) => {
      if (format.kind === 'stream-json' && delta !== '') emit({ type: 'reasoning', delta });
    },
    onStatus: (message) => prepared.logger.debug(message),
    onWarning: (message) => {
      prepared.logger.warn(message);
      if (format.kind === 'stream-json') emit({ type: 'warning', message });
    },
    onCompaction: (event) => {
      if (format.kind === 'stream-json') emit({ type: 'compaction', ...event });
    },
    onUsage: (usage) => {
      if (format.kind === 'stream-json') emit({ type: 'usage', usage: toLegacyUsage(usage) });
    },
  };

  if (format.kind === 'stream-json') {
    emit({
      type: 'start',
      sessionId: prepared.session?.id ?? null,
      workspace: prepared.loaded.workspace,
      profile: prepared.loaded.profile.name,
      provider: prepared.loaded.profile.providerId,
      model: prepared.loaded.profile.model,
      tools: prepared.registry.toolNames,
    });
  }

  try {
    const result = await prepared.agent.send(prompt, events, controller.signal);
    const durationMs = Date.now() - startedAt;

    if (format.kind === 'text') {
      if (!wroteText && result.text !== '') {
        process.stdout.write(result.text);
        wroteText = true;
      }
      if (wroteText) process.stdout.write('\n');
    } else if (format.kind === 'json') {
      process.stdout.write(`${JSON.stringify({
        text: result.text,
        finishReason: result.finishReason,
        steps: result.steps,
        usage: toLegacyUsage(result.usage),
        sessionId: result.sessionId ?? null,
        aborted: result.aborted,
        durationMs,
        toolEvents,
      }, null, 2)}\n`);
    } else {
      emit({ type: 'result', ...resultRecord(result, durationMs) });
    }

    if (result.aborted) process.exitCode = 130;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigint);
    await prepared.mcp?.close();
  }
}

async function runInteractive(options: GlobalCliOptions): Promise<void> {
  const broker = new ApprovalBroker();
  const prepared = await prepareRun(options, { interactive: true, broker });
  const initialEntries: Entry[] = [
    ...entriesFromMessages(prepared.session?.messages ?? []),
    ...prepared.warnings.map((warning, index): Entry => ({
      kind: 'status',
      id: `startup-${index}`,
      text: warning,
      level: 'warn',
      timestamp: Date.now(),
    })),
  ];

  try {
    const instance = render(
      React.createElement(App, {
        agent: prepared.agent,
        registry: prepared.registry,
        broker,
        workspace: prepared.loaded.workspace,
        profile: prepared.loaded.profile,
        config: prepared.loaded.config,
        permissionMode: prepared.permissions.mode,
        mcpServers: prepared.mcpServers,
        initialEntries,
      }),
    );
    await instance.waitUntilExit();
  } finally {
    broker.close();
    await prepared.mcp?.close();
  }

  if (prepared.session !== undefined) {
    process.stdout.write(`Session: ${prepared.session.id}\n`);
    process.stdout.write(`Resume with: openagent --session ${prepared.session.id}\n`);
  }
}

interface PrepareOptions {
  interactive: boolean;
  broker?: ApprovalBroker;
}

async function prepareRun(options: GlobalCliOptions, mode: PrepareOptions): Promise<PreparedRun> {
  const cwd = resolveCwd(options.cwd);
  await assertDirectory(cwd);
  const overrides = buildOverrides(options);
  const loaded = await loadConfig({
    cwd,
    ...(options.config === undefined ? {} : { configPath: options.config }),
    cli: overrides,
  });

  const logger = createLogger(
    options.quiet === true ? 'silent' : options.debug === true ? 'debug' : loaded.config.logLevel,
    mode.interactive ? resolveLogFile(loaded) : undefined,
  );

  const warnings: string[] = [];
  const { store, session } = await setupSession(loaded, logger, options, warnings);

  let mcp: McpManager | undefined;
  try {
    mcp = loaded.mcpEnabled ? new McpManager({ workspace: loaded.workspace, logger: logger.child('mcp') }) : undefined;
    let mcpServers: string[] = [];
    if (mcp !== undefined) {
      const reports = await mcp.connectAll(loaded.config);
      mcpServers = mcp.serverNames;
      for (const report of reports) {
        const warning = formatMcpReport(report);
        if (warning !== undefined) warnings.push(warning);
      }
    }

    const handler = mode.broker === undefined ? undefined : mode.broker.handle.bind(mode.broker);
    const permissions = createPermissionManager(loaded, {
      ...(handler === undefined ? {} : { handler }),
      logger: logger.child('permissions'),
    });
    const registry = await createToolRegistry({
      loaded,
      permissions,
      logger: logger.child('tools'),
      ...(mcp === undefined ? {} : { mcp }),
      ...(session === undefined ? {} : { sessionId: session.id }),
    });

    if (registry.size === 0) {
      warnings.push('No tools are enabled. The agent will answer without touching the workspace.');
    }

    const promptContext: PromptContext = {
      workspace: loaded.workspace,
      config: loaded.config,
      profile: loaded.profile,
      toolNames: registry.toolNames,
    };

    const { model } = createLanguageModel(loaded.config, loaded.profile.providerId, loaded.profile.model);
    const compactionModel = resolveCompactionModel(loaded, logger);

    const agent = new Agent({
      workspace: loaded.workspace,
      config: loaded.config,
      profile: loaded.profile,
      model,
      ...(compactionModel === undefined ? {} : { compactionModel }),
      tools: registry.toToolSet(),
      getSystemPrompt: async () => await buildSystemPrompt(promptContext),
      ...(session === undefined ? {} : { session }),
      logger: logger.child('agent'),
    });

    return {
      loaded,
      logger,
      session,
      store,
      mcp,
      permissions,
      registry,
      agent,
      warnings,
      mcpServers,
    };
  } catch (error) {
    await mcp?.close();
    throw error;
  }
}

function resolveCompactionModel(loaded: LoadedConfig, logger: Logger): LanguageModel | undefined {
  const compaction = loaded.config.agent.compaction;
  if (compaction.provider === undefined || compaction.model === undefined) return undefined;
  try {
    return createLanguageModel(loaded.config, compaction.provider, compaction.model).model;
  } catch (error) {
    logger.warn(`Compaction model unavailable; using the active model: ${toError(error).message}`);
    return undefined;
  }
}

async function setupSession(
  loaded: LoadedConfig,
  logger: Logger,
  options: GlobalCliOptions,
  warnings: string[],
): Promise<{ store: SessionStore | undefined; session: Session | undefined }> {
  const requestedId = options.session;
  const wantsResume = requestedId !== undefined || options.continue === true;
  const persistenceEnabled = loaded.config.sessions.enabled && options.save !== false;

  if (wantsResume && !persistenceEnabled) {
    throw new UsageError('Session resume is unavailable because session persistence is disabled.', {
      hint: 'Remove --no-save or enable sessions.enabled in the config.',
    });
  }

  if (!persistenceEnabled) {
    return { store: undefined, session: undefined };
  }

  const store = new SessionStore({
    directory: loaded.config.sessions.directory,
    logger: logger.child('session'),
  });

  if (requestedId !== undefined) {
    const session = await store.load(requestedId);
    if (path.resolve(session.meta.cwd) !== path.resolve(loaded.workspace)) {
      warnings.push(
        `Session ${session.id} was created in ${session.meta.cwd}, but the workspace is ${loaded.workspace}.`,
      );
    }
    return { store, session };
  }

  if (options.continue === true) {
    const latest = await store.latest(loaded.workspace);
    if (latest === undefined) {
      warnings.push(`No previous session found for ${loaded.workspace}; starting a new one.`);
    } else {
      return { store, session: await store.load(latest.id) };
    }
  }

  if (!loaded.config.sessions.autoSave) {
    warnings.push('Session auto-save is disabled; this run will not be persisted.');
    return { store, session: undefined };
  }

  const session = await store.create({
    cwd: loaded.workspace,
    profile: loaded.profile.name,
    provider: loaded.profile.providerId,
    model: loaded.profile.model,
  });
  return { store, session };
}

function buildOverrides(options: GlobalCliOptions): CliOverrides {
  const permissionMode = parsePermissionMode(options.permissionMode);
  return {
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(options.autoApprove === undefined || options.autoApprove.length === 0 ? {} : { autoApprove: options.autoApprove }),
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    ...(options.disableTool === undefined || options.disableTool.length === 0 ? {} : { disableTools: options.disableTool }),
    ...(options.disableMcp === true ? { disableMcp: true } : {}),
    ...(options.debug === true ? { logLevel: 'debug' as const } : {}),
    ...(options.quiet === true ? { logLevel: 'silent' as const } : {}),
  };
}

function parsePermissionMode(raw: string | undefined): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const parsed = permissionModeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new UsageError(`Invalid permission mode "${raw}".`, {
      hint: 'Use one of: default, acceptEdits, plan, bypass.',
    });
  }
  return parsed.data;
}

async function loadForOptions(options: CommonOptions): Promise<LoadedConfig> {
  const cwd = resolveCwd(options.cwd);
  await assertDirectory(cwd);
  return await loadConfig({
    cwd,
    ...(options.config === undefined ? {} : { configPath: options.config }),
  });
}

async function sessionStoreFor(options: CommonOptions): Promise<{ loaded: LoadedConfig; store: SessionStore }> {
  const loaded = await loadForOptions(options);
  const logger = createLogger(options.quiet === true ? 'silent' : options.debug === true ? 'debug' : loaded.config.logLevel);
  return {
    loaded,
    store: new SessionStore({
      directory: loaded.config.sessions.directory,
      logger: logger.child('session'),
    }),
  };
}

function resolveCwd(raw: string | undefined): string {
  return path.resolve(raw === undefined ? process.cwd() : expandPath(raw));
}

async function assertDirectory(directory: string): Promise<void> {
  try {
    const info = await stat(directory);
    if (!info.isDirectory()) {
      throw new UsageError(`Workspace is not a directory: ${directory}`);
    }
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`Workspace does not exist: ${directory}`, { cause: error });
  }
}

function resolveLogFile(loaded: LoadedConfig): string {
  if (loaded.config.logFile !== undefined && loaded.config.logFile.trim() !== '') {
    return path.resolve(loaded.workspace, expandPath(loaded.config.logFile));
  }
  return path.join(os.homedir(), '.openagent', 'logs', 'openagent.log');
}

function formatMcpReport(report: McpConnectionReport): string | undefined {
  if (report.connected) {
    return report.toolCount === 0
      ? `MCP server "${report.serverName}" connected but exposes no tools.`
      : undefined;
  }
  return `MCP server "${report.serverName}" failed: ${report.error ?? 'unknown error'}.`;
}

function detectOutputFormatFromOptions(options: GlobalCliOptions): OutputFormat {
  if (options.streamJson === true) return { kind: 'stream-json' };
  if (options.json === true) return { kind: 'json' };
  return { kind: 'text' };
}

function detectOutputFormat(argv: string[]): OutputFormat {
  if (argv.includes('--stream-json')) return { kind: 'stream-json' };
  if (argv.includes('--json')) return { kind: 'json' };
  return { kind: 'text' };
}

function toolEventRecord(event: ToolEvent): Record<string, unknown> {
  switch (event.type) {
    case 'tool-start':
      return { type: 'tool-start', id: event.id, name: event.name, category: event.category, summary: event.summary };
    case 'tool-approval':
      return {
        type: 'tool-approval',
        id: event.id,
        tool: event.request.toolName,
        risk: event.request.risk,
        summary: event.request.summary,
      };
    case 'tool-approved':
      return { type: 'tool-approved', id: event.id, name: event.name, reason: event.reason };
    case 'tool-denied':
      return { type: 'tool-denied', id: event.id, name: event.name, reason: event.reason };
    case 'tool-result':
      return {
        type: 'tool-result',
        id: event.id,
        name: event.name,
        isError: event.isError,
        durationMs: event.durationMs,
        content: truncateMiddle(event.content, 20_000).text,
        ...(event.diff === undefined ? {} : { diff: event.diff }),
      };
    default: {
      const exhaustive: never = event;
      return { type: 'unknown', value: String(exhaustive) };
    }
  }
}

function resultRecord(result: AgentRunResult, durationMs: number): Record<string, unknown> {
  return {
    text: result.text,
    finishReason: result.finishReason,
    steps: result.steps,
    usage: toLegacyUsage(result.usage satisfies LanguageModelUsage),
    sessionId: result.sessionId ?? null,
    aborted: result.aborted,
    durationMs,
  };
}

function serializableError(error: OpenAgentError): Record<string, unknown> {
  return {
    name: error.name,
    code: error.code,
    message: error.message,
    ...(error.hint === undefined ? {} : { hint: error.hint }),
  };
}

function renderMessage(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content;
  const parts: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text') parts.push(part.text);
    else if (part.type === 'tool-call') parts.push(`[tool-call ${part.toolName}] ${safeJson(part.input)}`);
    else if (part.type === 'tool-result') parts.push(`[tool-result ${part.toolName}] ${safeJson(part.output)}`);
    else parts.push(`[${part.type}]`);
  }
  return parts.join('\n');
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const limit = 10 * 1024 * 1024;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.length;
    if (total > limit) {
      throw new UsageError('Piped input exceeds the 10 MB limit.');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function collectList(value: string, previous: string[]): string[] {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (items.length === 0) {
    throw new InvalidArgumentError('Expected at least one tool name.');
  }
  return [...previous, ...items];
}

function parseFloatArg(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new InvalidArgumentError(`Expected a number, received "${value}".`);
  }
  return parsed;
}

function parseIntegerArg(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`Expected a positive integer, received "${value}".`);
  }
  return parsed;
}

function isCommanderExit(error: unknown): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof (error as { code: unknown }).code === 'string'
    && (error as { code: string }).code.startsWith('commander.')
  );
}

void main();
