# Providers and local models

openagent builds models through the Vercel AI SDK v7. Provider-specific construction is isolated in
`src/providers/factory.ts`; tools, prompts, and the agent loop are provider-neutral. OpenCode uses a
dedicated V2 HTTP adapter in `src/providers/opencode.ts`.

## How a model is selected

Resolution order:

1. `--profile <name>` (or `OPENAGENT_PROFILE`)
2. `defaultProfile`
3. `--provider` / `OPENAGENT_PROVIDER` overrides the profile's provider
4. `--model` / `OPENAGENT_MODEL` overrides the model
5. If only `--provider` changes, the provider's `defaultModel` is used when set

A profile's provider must exist in `providers`, and the selected model must be non-empty. Both are
validated before startup.

## API key resolution

For the selected provider:

1. `apiKey` from config, if set.
2. `apiKeyEnv` from config, or the provider type's default environment variable.
3. If `apiKeyEnv` was explicitly configured but the variable is missing, startup fails.
4. Otherwise, if the provider requires a key, startup fails.
5. Local types (`ollama`, `vllm`, `lmstudio`, `opencode`) do not require a key by default. They still read
   `OPENAI_API_KEY` / `OLLAMA_API_KEY` / `OPENCODE_PASSWORD` when present.

Default environment variables:

| Type | Variable |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `google` | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |
| `ollama` | `OLLAMA_API_KEY` |
| `vllm` | `OPENAI_API_KEY` |
| `lmstudio` | `OPENAI_API_KEY` |
| `openai-compatible` | `OPENAI_API_KEY` |
| `opencode` | `OPENCODE_PASSWORD` (optional) |

## Built-in providers

| Provider | Type | Default base URL | Default model |
| --- | --- | --- | --- |
| Anthropic | `anthropic` | SDK default | `claude-sonnet-4-5` |
| OpenAI | `openai` | SDK default | `gpt-5` |
| Google Gemini | `google` | SDK default | `gemini-2.5-pro` |
| OpenRouter | `openrouter` | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4.5` |
| Ollama | `ollama` | `http://localhost:11434/v1` | `qwen2.5-coder:7b` |
| vLLM | `vllm` | `http://localhost:8000/v1` | `Qwen/Qwen2.5-Coder-32B-Instruct` |
| LM Studio | `lmstudio` | `http://localhost:1234/v1` | `qwen2.5-coder-7b-instruct` |
| OpenCode | `opencode` | `http://127.0.0.1:4096` | `default` |
| Custom | `openai-compatible` | none (required) | none |

Default profiles are defined in `src/config/defaults.ts`:

```bash
openagent --profile default
openagent --profile fast
openagent --profile openai
openagent --profile google
openagent --profile openrouter
openagent --profile local
openagent --profile opencode
```

## Anthropic

```bash
export ANTHROPIC_API_KEY=sk-ant-...
openagent --profile default
```

Custom endpoint or headers:

```yaml
providers:
  anthropic-proxy:
    type: anthropic
    baseURL: https://anthropic-proxy.example.com
    apiKeyEnv: ANTHROPIC_API_KEY
    headers:
      X-Proxy-Route: coding
```

## OpenAI

```bash
export OPENAI_API_KEY=sk-...
openagent --profile openai
```

AI SDK v7 removed the old `compatibility` switch. The config field is still accepted for older
configuration files, but it is ignored.

```yaml
providers:
  openai:
    type: openai
    apiKeyEnv: OPENAI_API_KEY
    organization: org_...
    project: proj_...
```

## Google Gemini

```bash
export GOOGLE_GENERATIVE_AI_API_KEY=...
openagent --profile google
```

Gemini profiles can use a large context window:

```yaml
profiles:
  gemini-long:
    provider: google
    model: gemini-2.5-pro
    contextWindow: 1000000
```

## OpenRouter

```bash
export OPENROUTER_API_KEY=sk-or-...
openagent --profile openrouter
```

openagent sends OpenRouter's recommended attribution headers. Override them in the provider config:

```yaml
providers:
  openrouter:
    type: openrouter
    baseURL: https://openrouter.ai/api/v1
    apiKeyEnv: OPENROUTER_API_KEY
    headers:
      HTTP-Referer: https://your-app.example.com
      X-Title: your-app
```

Model ids use OpenRouter's `vendor/model` form, for example `anthropic/claude-sonnet-4.5`.

## Ollama (local)

```bash
ollama serve
ollama pull qwen2.5-coder:7b
openagent --profile local
```

```yaml
providers:
  ollama:
    type: ollama
    baseURL: http://localhost:11434/v1
    requiresApiKey: false
    defaultModel: qwen2.5-coder:7b
    models:
      - qwen2.5-coder:7b
      - qwen2.5-coder:14b
      - qwen3-coder

profiles:
  local:
    provider: ollama
    model: qwen2.5-coder:7b
    maxSteps: 20
    contextWindow: 32000
    temperature: 0.1
```

Notes:

- The `ollama` base URL is its OpenAI-compatible `/v1` endpoint; model discovery still calls
  `/api/tags`.
- Small local models are more sensitive to prompt size. A 32k `contextWindow` and a lower `maxSteps`
  are usually a better fit than the cloud defaults.
- If tool calling is unreliable, try a larger coding model.

## vLLM

```bash
python -m vllm.entrypoints.openai.api_server \
  --model Qwen/Qwen2.5-Coder-32B-Instruct \
  --port 8000
```

```yaml
providers:
  vllm:
    type: vllm
    baseURL: http://localhost:8000/v1
    requiresApiKey: false
    defaultModel: Qwen/Qwen2.5-Coder-32B-Instruct
```

vLLM uses the OpenAI-compatible protocol. If the server requires a token, set `apiKeyEnv`.

## LM Studio

Start the local server in LM Studio, then:

```yaml
providers:
  lmstudio:
    type: lmstudio
    baseURL: http://localhost:1234/v1
    requiresApiKey: false
    defaultModel: qwen2.5-coder-7b-instruct

profiles:
  lmstudio:
    provider: lmstudio
    model: qwen2.5-coder-7b-instruct
    contextWindow: 32000
```

## OpenCode

[OpenCode](https://opencode.ai) is a coding agent that routes to models from multiple providers
through its own server. openagent consumes OpenCode V2 through its native HTTP API, not the
OpenAI-compatible `/v1` path.

```bash
opencode service status                 # shows the actual URL, e.g. http://127.0.0.1:49374
export OPENCODE_BASE_URL="$(opencode service status)"
export OPENCODE_PASSWORD=...            # only if your server requires the service password
openagent --profile opencode
openagent models opencode --remote
```

```yaml
providers:
  opencode:
    type: opencode
    # Optional. OPENCODE_BASE_URL takes precedence and is useful for dynamic ports.
    baseURL: http://127.0.0.1:4096
    requiresApiKey: false
    # `default` asks OpenCode to use the model configured in its own config.
    defaultModel: default
    models:
      - default

profiles:
  opencode:
    provider: opencode
    model: default
    maxSteps: 25
```

Notes:

- The OpenCode server must already be running; openagent does not start it.
- Authentication uses the same password as the OpenCode CLI (`OPENCODE_PASSWORD`), sent as HTTP
  Basic auth with username `opencode`. `apiKey`/`apiKeyEnv` can supply it in config.
- Model ids come from `GET /api/model`: a bare model id when `providerID` is `opencode`, or
  `providerID/modelID` otherwise. `model: default` omits the model from the request.
- Remote model listing uses `GET /api/model` and falls back to the configured list.
- Generation uses `POST /api/experimental/generate/text` and is **text-only**: openagent tools are
  not forwarded to OpenCode. Use a different provider profile when tool calls are required.

## Custom OpenAI-compatible endpoints

```yaml
providers:
  gateway:
    type: openai-compatible
    baseURL: https://gateway.example.com/v1
    apiKeyEnv: GATEWAY_API_KEY
    headers:
      X-Team: platform
    models: [coder-large, coder-small]
    defaultModel: coder-large
    timeoutMs: 120000

profiles:
  gateway:
    provider: gateway
    model: coder-large
    maxSteps: 20
```

`baseURL` must be the full `/v1` root. For a local unauthenticated server:

```yaml
providers:
  local-gateway:
    type: openai-compatible
    baseURL: http://localhost:8080/v1
    requiresApiKey: false
```

Do **not** set `apiKeyEnv` for an unauthenticated server: an explicitly configured `apiKeyEnv` is
required to exist.

## Listing models

```bash
openagent models
openagent models --json
openagent models openai --remote
openagent models --provider ollama --remote
```

`--remote` queries:

- Ollama: `GET <base>/api/tags`
- OpenCode: `GET <base>/api/model`
- OpenAI-compatible providers (including `openai-compatible`): `GET <base>/v1/models` (or the provider's base URL plus `/models`)

Anthropic and Google intentionally use the curated static list. Remote listing failures fall back to
the configured list and include a warning instead of failing the command.

## Troubleshooting provider errors

| Symptom | Likely cause |
| --- | --- |
| `MISSING_API_KEY` | Export the variable or set `apiKeyEnv` correctly. |
| HTTP 401 / 403 | Wrong key, missing scopes, or no access to the model. |
| HTTP 404 on a model | Model id typo or not enabled for the account. |
| HTTP 429 | Rate limited; retry, switch profile, or reduce `maxSteps`. |
| Context-length error | Enable compaction or start a new session. |
| Tool calls never happen | The model may not support tool calling. Try a larger/coding model. |
| Local server connection refused | The server is not running or `baseURL` is wrong. |

See [troubleshooting.md](troubleshooting.md) for more.
