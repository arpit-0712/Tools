import { z } from 'zod';

/**
 * Runtime configuration contract.
 *
 * All user-facing configuration is validated here before any provider, tool, or
 * filesystem access happens. Unknown keys are rejected so typos fail loudly
 * instead of silently falling back to defaults.
 */

export const providerTypeSchema = z.enum([
  'openai',
  'anthropic',
  'google',
  'ollama',
  'openai-compatible',
  'openrouter',
  'vllm',
  'lmstudio',
  'opencode',
]);

export type ProviderType = z.infer<typeof providerTypeSchema>;

export const permissionModeSchema = z.enum(['default', 'acceptEdits', 'plan', 'bypass']);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const logLevelSchema = z.enum(['silent', 'error', 'warn', 'info', 'debug']);
export type LogLevel = z.infer<typeof logLevelSchema>;

const identifierSchema = z
  .string()
  .min(1, 'must not be empty')
  .max(64, 'must be at most 64 characters')
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'must start with a letter or digit and contain only letters, digits, ".", "_", "-"');

const nonEmptyString = z.string().min(1);
const positiveInteger = z.number().int().positive();

export const providerSchema = z
  .object({
    type: providerTypeSchema,
    /** Override the provider's default endpoint. Required for custom endpoints. */
    baseURL: z.string().url().optional(),
    /** Inline key. Prefer apiKeyEnv so keys never land in a committed config. */
    apiKey: nonEmptyString.optional(),
    /** Environment variable that contains the key. */
    apiKeyEnv: nonEmptyString.optional(),
    headers: z.record(z.string(), z.string()).default({}),
    /** Model ids surfaced by `openagent models` (and used for suggestions). */
    models: z.array(nonEmptyString).default([]),
    defaultModel: nonEmptyString.optional(),
    /** Force a missing-key error, or opt out for unauthenticated local servers. */
    requiresApiKey: z.boolean().optional(),
    /** Deprecated: retained so older configs load; ignored by AI SDK v7. */
    compatibility: z.enum(['strict', 'compatible']).optional(),
    organization: nonEmptyString.optional(),
    project: nonEmptyString.optional(),
    /** Per-request socket timeout for this provider. */
    timeoutMs: z.number().int().positive().max(600_000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === 'openai-compatible' && value.baseURL === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['baseURL'],
        message: 'baseURL is required for providers with type "openai-compatible".',
      });
    }
    if (value.apiKey !== undefined && value.apiKeyEnv !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['apiKey'],
        message: 'Set either apiKey or apiKeyEnv, not both (apiKeyEnv is recommended).',
      });
    }
  });

export type ProviderConfig = z.infer<typeof providerSchema>;

export const profileSchema = z
  .object({
    description: z.string().optional(),
    provider: identifierSchema,
    model: nonEmptyString,
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    maxTokens: positiveInteger.optional(),
    maxSteps: z.number().int().positive().max(200).optional(),
    contextWindow: positiveInteger.optional(),
    compactionThreshold: z.number().gt(0.2).max(1).optional(),
    systemPrompt: z.string().optional(),
    tools: z
      .object({
        allow: z.array(nonEmptyString).default([]),
        deny: z.array(nonEmptyString).default([]),
      })
      .strict()
      .default({ allow: [], deny: [] }),
    permissionMode: permissionModeSchema.optional(),
  })
  .strict();

export type ProfileConfig = z.infer<typeof profileSchema>;

function regexList(defaults: string[]) {
  return z
    .array(z.string().min(1))
    .default(defaults)
    .superRefine((patterns, ctx) => {
      patterns.forEach((pattern, index) => {
        try {
          new RegExp(pattern);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index],
            message: `Invalid regular expression: ${reason}`,
          });
        }
      });
    });
}

const DEFAULT_BLOCKED_BASH_PATTERNS = [
  // Destructive filesystem operations against the root or home directory.
  String.raw`\brm\s+(-[A-Za-z]*[rf][A-Za-z]*\s+)+(/|~|\$HOME)(\s|$)`,
  String.raw`\brm\s+-[A-Za-z]*r[A-Za-z]*f?\s+\*(\s|$)`,
  // Fork bomb.
  String.raw`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`,
  // Disk/device writes and formatting.
  String.raw`\bmkfs(\.[A-Za-z0-9]+)?\b`,
  String.raw`\bdd\b[^\n]*\bof=/dev/(sd|nvme|hd|mmcblk)`,
  String.raw`>\s*/dev/(sd|nvme|hd|mmcblk)`,
  // Host power state.
  String.raw`\b(shutdown|reboot|poweroff|halt)\b`,
  // Recursive permission changes on system roots.
  String.raw`\bchmod\s+-R\s+777\s+/(\s|$)`,
  String.raw`\bchown\s+-R\s+[^\s]+\s+/(\s|$)`,
  // Privilege escalation; approval should go through the user instead.
  String.raw`(^|\s)sudo(\s|$)`,
  // Piping remote content directly into a shell is unreviewable.
  String.raw`\b(curl|wget)\b[^\n|]*\|\s*(ba|z|da)?sh\b`,
];

export const permissionsSchema = z
  .object({
    mode: permissionModeSchema.default('default'),
    /** Tools that never prompt in `default` mode. */
    autoApprove: z.array(nonEmptyString).default([
      'read_file',
      'list_dir',
      'glob_files',
      'grep_search',
    ]),
    /** Tools that always prompt, even if they appear in autoApprove. */
    requireApproval: z.array(nonEmptyString).default(['write_file', 'edit_file', 'bash']),
    /** Commands matching these regexes are refused outright, in every mode. */
    blockedBashPatterns: regexList(DEFAULT_BLOCKED_BASH_PATTERNS),
    /** Commands matching these regexes skip the approval prompt (blocked patterns still win). */
    autoApproveBashPatterns: regexList([]),
    allowOutsideWorkspace: z.boolean().default(false),
    /** Globs that may never be written (workspace-relative). */
    protectedPaths: z.array(nonEmptyString).default(['.git/**', '.openagent/**']),
    /** Globs considered sensitive for reads (only enforced when blockSensitiveReads is true). */
    sensitivePaths: z.array(nonEmptyString).default([
      '.env',
      '.env.*',
      '**/.env',
      '**/.env.*',
      '**/*.pem',
      '**/*.key',
      '**/id_rsa',
      '**/id_ed25519',
      '**/.ssh/**',
    ]),
    blockSensitiveReads: z.boolean().default(false),
    maxFileSizeBytes: z.number().int().positive().max(50 * 1024 * 1024).default(1_000_000),
    maxBashTimeoutMs: z.number().int().positive().max(3_600_000).default(120_000),
    maxToolOutputBytes: z.number().int().positive().max(5 * 1024 * 1024).default(50_000),
    /** Environment variables inherited by bash (everything else is dropped). */
    envAllowlist: z.array(nonEmptyString).default([
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'SHELL',
      'TERM',
      'TMPDIR',
      'TMP',
      'TEMP',
      'LANG',
      'LC_ALL',
      'LC_CTYPE',
      'PWD',
      'SSH_AUTH_SOCK',
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
    ]),
    /** Extra environment variables injected into bash and MCP stdio servers. */
    env: z.record(z.string(), z.string()).default({}),
  })
  .strict();

export type PermissionsConfig = z.infer<typeof permissionsSchema>;

export const compactionSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Fraction of the context window that triggers compaction. */
    threshold: z.number().gt(0.2).max(1).default(0.8),
    /** Recent messages always kept verbatim. */
    keepRecentMessages: z.number().int().min(2).max(50).default(8),
    /** Optional cheaper model used for summaries. Falls back to the active model. */
    provider: identifierSchema.optional(),
    model: nonEmptyString.optional(),
    /** Upper bound on the generated summary. */
    maxSummaryTokens: positiveInteger.default(1_500),
  })
  .strict();

export const agentSchema = z
  .object({
    maxSteps: z.number().int().positive().max(200).default(25),
    contextWindow: positiveInteger.default(128_000),
    compaction: compactionSchema.default({
      enabled: true,
      threshold: 0.8,
      keepRecentMessages: 8,
      maxSummaryTokens: 1_500,
    }),
    retry: z
      .object({
        maxRetries: z.number().int().min(0).max(10).default(2),
        initialDelayMs: z.number().int().positive().max(60_000).default(1_000),
        maxDelayMs: z.number().int().positive().max(120_000).default(8_000),
      })
      .strict()
      .default({ maxRetries: 2, initialDelayMs: 1_000, maxDelayMs: 8_000 }),
    /** Overall per-request timeout; tools have their own smaller timeouts. */
    requestTimeoutMs: z.number().int().positive().max(3_600_000).default(300_000),
    /** Interrupt a stream after this many tool failures in one run. */
    maxToolFailures: z.number().int().min(1).max(20).default(5),
  })
  .strict();

export type AgentConfig = z.infer<typeof agentSchema>;
export type CompactionConfig = z.infer<typeof compactionSchema>;

export const sessionsSchema = z
  .object({
    enabled: z.boolean().default(true),
    directory: nonEmptyString.default('~/.openagent/sessions'),
    autoSave: z.boolean().default(true),
  })
  .strict();

export const promptsSchema = z
  .object({
    /** Appended after the built-in base prompt. */
    append: z.string().default(''),
    /** Instruction files loaded from the workspace (and parents, when enabled). */
    instructionFiles: z.array(nonEmptyString).default(['AGENT.md', 'CLAUDE.md', '.openagent/AGENT.md']),
    loadParentInstructions: z.boolean().default(true),
    maxInstructionBytes: z.number().int().positive().max(1_000_000).default(32_000),
    includeEnvironment: z.boolean().default(true),
  })
  .strict();

export const uiSchema = z
  .object({
    theme: z.enum(['dark', 'light', 'auto']).default('auto'),
    showTokenUsage: z.boolean().default(true),
    showToolDetails: z.enum(['collapsed', 'expanded']).default('collapsed'),
    maxVisibleMessages: z.number().int().min(10).max(2_000).default(200),
    diffContext: z.number().int().min(0).max(20).default(3),
    animations: z.boolean().default(true),
  })
  .strict();

export const mcpServerSchema = z
  .object({
    transport: z.enum(['stdio', 'sse', 'streamable-http']).default('stdio'),
    enabled: z.boolean().default(true),
    /** stdio transport */
    command: nonEmptyString.optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().optional(),
    /** sse transport */
    url: z.string().url().optional(),
    /** Headers for sse, or for the stdio process environment when using `env`. */
    headers: z.record(z.string(), z.string()).default({}),
    env: z.record(z.string(), z.string()).default({}),
    timeoutMs: z.number().int().positive().max(600_000).default(30_000),
    /** Skip approval prompts for tools exposed by this server. */
    autoApprove: z.boolean().default(false),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.transport === 'stdio' && value.command === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['command'],
        message: 'command is required for stdio MCP servers.',
      });
    }
    if (value.transport !== 'stdio' && value.url === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: `url is required for ${value.transport} MCP servers.`,
      });
    }
  });

export type McpServerConfig = z.infer<typeof mcpServerSchema>;

export const toolsSchema = z
  .object({
    /** Built-in tool names to remove entirely. */
    disabled: z.array(nonEmptyString).default([]),
    /** Plugin module specifiers: relative paths, absolute paths, or package names. */
    plugins: z.array(nonEmptyString).default([]),
    /** Timeout applied to plugin tool execution. */
    pluginTimeoutMs: z.number().int().positive().max(600_000).default(60_000),
  })
  .strict();

export const configSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1).default(1),
    defaultProfile: identifierSchema.default('default'),
    providers: z.record(identifierSchema, providerSchema).default({}),
    profiles: z.record(identifierSchema, profileSchema).default({}),
    permissions: permissionsSchema.default({
      mode: 'default',
      autoApprove: ['read_file', 'list_dir', 'glob_files', 'grep_search'],
      requireApproval: ['write_file', 'edit_file', 'bash'],
      blockedBashPatterns: [...DEFAULT_BLOCKED_BASH_PATTERNS],
      autoApproveBashPatterns: [],
      allowOutsideWorkspace: false,
      protectedPaths: ['.git/**', '.openagent/**'],
      sensitivePaths: [
        '.env',
        '.env.*',
        '**/.env',
        '**/.env.*',
        '**/*.pem',
        '**/*.key',
        '**/id_rsa',
        '**/id_ed25519',
        '**/.ssh/**',
      ],
      blockSensitiveReads: false,
      maxFileSizeBytes: 1_000_000,
      maxBashTimeoutMs: 120_000,
      maxToolOutputBytes: 50_000,
      envAllowlist: [
        'PATH',
        'HOME',
        'USER',
        'LOGNAME',
        'SHELL',
        'TERM',
        'TMPDIR',
        'TMP',
        'TEMP',
        'LANG',
        'LC_ALL',
        'LC_CTYPE',
        'PWD',
        'SSH_AUTH_SOCK',
        'GIT_AUTHOR_NAME',
        'GIT_AUTHOR_EMAIL',
        'GIT_COMMITTER_NAME',
        'GIT_COMMITTER_EMAIL',
      ],
      env: {},
    }),
    agent: agentSchema.default({
      maxSteps: 25,
      contextWindow: 128_000,
      compaction: {
        enabled: true,
        threshold: 0.8,
        keepRecentMessages: 8,
        maxSummaryTokens: 1_500,
      },
      retry: { maxRetries: 2, initialDelayMs: 1_000, maxDelayMs: 8_000 },
      requestTimeoutMs: 300_000,
      maxToolFailures: 5,
    }),
    sessions: sessionsSchema.default({ enabled: true, directory: '~/.openagent/sessions', autoSave: true }),
    prompts: promptsSchema.default({
      append: '',
      instructionFiles: ['AGENT.md', 'CLAUDE.md', '.openagent/AGENT.md'],
      loadParentInstructions: true,
      maxInstructionBytes: 32_000,
      includeEnvironment: true,
    }),
    ui: uiSchema.default({
      theme: 'auto',
      showTokenUsage: true,
      showToolDetails: 'collapsed',
      maxVisibleMessages: 200,
      diffContext: 3,
      animations: true,
    }),
    tools: toolsSchema.default({ disabled: [], plugins: [], pluginTimeoutMs: 60_000 }),
    mcpServers: z.record(identifierSchema, mcpServerSchema).default({}),
    logLevel: logLevelSchema.default('warn'),
    logFile: z.string().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.profiles[value.defaultProfile] === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultProfile'],
        message: `Profile "${value.defaultProfile}" is not defined in profiles.`,
      });
      return;
    }
    for (const [name, profile] of Object.entries(value.profiles)) {
      if (value.providers[profile.provider] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['profiles', name, 'provider'],
          message: `Profile "${name}" references unknown provider "${profile.provider}".`,
        });
      }
    }
  });

export type OpenAgentConfig = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

export const DEFAULT_BLOCKED_BASH_PATTERNS_LIST: readonly string[] = DEFAULT_BLOCKED_BASH_PATTERNS;
