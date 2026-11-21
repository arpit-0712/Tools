import { DEFAULT_BLOCKED_BASH_PATTERNS_LIST, type ConfigInput } from './schema.js';

/**
 * Out-of-the-box configuration. These values are the lowest layer of the merge
 * stack and are also what `openagent config init` writes to disk.
 */
export const DEFAULT_CONFIG: ConfigInput = {
  version: 1,
  defaultProfile: 'default',
  providers: {
    anthropic: {
      type: 'anthropic',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      defaultModel: 'claude-sonnet-4-5',
      models: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5', 'claude-3-7-sonnet-latest'],
    },
    openai: {
      type: 'openai',
      apiKeyEnv: 'OPENAI_API_KEY',
      defaultModel: 'gpt-5',
      models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
    },
    google: {
      type: 'google',
      apiKeyEnv: 'GOOGLE_GENERATIVE_AI_API_KEY',
      defaultModel: 'gemini-2.5-pro',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    },
    openrouter: {
      type: 'openrouter',
      baseURL: 'https://openrouter.ai/api/v1',
      apiKeyEnv: 'OPENROUTER_API_KEY',
      defaultModel: 'anthropic/claude-sonnet-4.5',
      models: [
        'anthropic/claude-sonnet-4.5',
        'openai/gpt-5',
        'google/gemini-2.5-pro',
        'deepseek/deepseek-chat-v3.1',
        'qwen/qwen3-coder',
      ],
      headers: {
        'HTTP-Referer': 'https://github.com/openagent/openagent',
        'X-Title': 'openagent',
      },
    },
    ollama: {
      type: 'ollama',
      baseURL: 'http://localhost:11434/v1',
      defaultModel: 'qwen2.5-coder:7b',
      models: ['qwen2.5-coder:7b', 'qwen2.5-coder:14b', 'qwen3-coder', 'deepseek-coder-v2:16b', 'llama3.3'],
      requiresApiKey: false,
    },
    lmstudio: {
      type: 'lmstudio',
      baseURL: 'http://localhost:1234/v1',
      defaultModel: 'qwen2.5-coder-7b-instruct',
      models: [],
      requiresApiKey: false,
    },
    vllm: {
      type: 'vllm',
      baseURL: 'http://localhost:8000/v1',
      defaultModel: 'Qwen/Qwen2.5-Coder-32B-Instruct',
      models: [],
      requiresApiKey: false,
    },
    opencode: {
      type: 'opencode',
      // No baseURL here so OPENCODE_BASE_URL can follow `opencode service status`.
      requiresApiKey: false,
      // `default` asks OpenCode to use the model configured in its own config.
      defaultModel: 'default',
      models: [],
    },
  },
  profiles: {
    default: {
      description: 'Anthropic Claude Sonnet — strongest general-purpose coding default.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      maxSteps: 25,
      temperature: 0.2,
    },
    fast: {
      description: 'Low-latency Anthropic profile for small edits and questions.',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      maxSteps: 15,
      temperature: 0.1,
    },
    openai: {
      description: 'OpenAI GPT-5 profile.',
      provider: 'openai',
      model: 'gpt-5',
      maxSteps: 25,
      temperature: 0.2,
    },
    google: {
      description: 'Google Gemini profile with a large context window.',
      provider: 'google',
      model: 'gemini-2.5-pro',
      maxSteps: 25,
      contextWindow: 1_000_000,
      temperature: 0.2,
    },
    openrouter: {
      description: 'OpenRouter routing for many hosted models behind one key.',
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4.5',
      maxSteps: 25,
      temperature: 0.2,
    },
    local: {
      description: 'Fully local Ollama profile. No API key or network egress required.',
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      maxSteps: 20,
      contextWindow: 32_000,
      temperature: 0.1,
    },
    opencode: {
      description: 'OpenCode server using its configured default model.',
      provider: 'opencode',
      model: 'default',
      maxSteps: 25,
      temperature: 0.2,
    },
  },
  permissions: {
    mode: 'default',
    autoApprove: ['read_file', 'list_dir', 'glob_files', 'grep_search'],
    requireApproval: ['write_file', 'edit_file', 'bash'],
    blockedBashPatterns: [...DEFAULT_BLOCKED_BASH_PATTERNS_LIST],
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
  },
  agent: {
    maxSteps: 25,
    contextWindow: 128_000,
    compaction: {
      enabled: true,
      threshold: 0.8,
      keepRecentMessages: 8,
      maxSummaryTokens: 1_500,
    },
    retry: {
      maxRetries: 2,
      initialDelayMs: 1_000,
      maxDelayMs: 8_000,
    },
    requestTimeoutMs: 300_000,
    maxToolFailures: 5,
  },
  sessions: {
    enabled: true,
    directory: '~/.openagent/sessions',
    autoSave: true,
  },
  prompts: {
    append: '',
    instructionFiles: ['AGENT.md', 'CLAUDE.md', '.openagent/AGENT.md'],
    loadParentInstructions: true,
    maxInstructionBytes: 32_000,
    includeEnvironment: true,
  },
  ui: {
    theme: 'auto',
    showTokenUsage: true,
    showToolDetails: 'collapsed',
    maxVisibleMessages: 200,
    diffContext: 3,
    animations: true,
  },
  tools: {
    disabled: [],
    plugins: [],
    pluginTimeoutMs: 60_000,
  },
  mcpServers: {},
  logLevel: 'warn',
};

export const DEFAULT_PROVIDER_TIMEOUT_MS = 300_000;
export const DEFAULT_SESSION_DIRECTORY = '~/.openagent/sessions';
export const DEFAULT_CONFIG_FILENAME = '.openagent.yaml';
export const GLOBAL_CONFIG_FILENAME = 'config.yaml';
