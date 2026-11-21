# Plugins

Plugins add tools to openagent without modifying the CLI. A plugin is a JavaScript or TypeScript
module that exports a plugin object, an array of tools, or a factory function.

Plugins are loaded from `tools.plugins` at startup, validated at runtime, and executed with a
timeout. A broken plugin logs a warning and never prevents the CLI from starting.

## Configuration

```yaml
tools:
  plugins:
    - ./.openagent/plugins/word-count.mjs
    - ./tools/database-plugin.mjs
    - '@scope/openagent-plugin'
  pluginTimeoutMs: 60000
```

Specifiers:

- Relative paths (`./`, `../`) resolve against the **workspace**.
- Absolute paths and `~/...` are supported.
- Bare package names resolve from the workspace's `node_modules`, so project-local dependencies work.
- TypeScript modules work when running through `tsx` (`npm run dev`), but the built CLI imports
  JavaScript. Publish or compile plugins to `.mjs` / `.js` for normal use.

## Export shapes

### Plugin object

```js
export default {
  name: 'my-plugin',
  version: '1.0.0',
  tools: [
    /* ... */
  ],
};
```

### Array of tools

```js
export default [
  {
    name: 'hello',
    description: 'Say hello.',
    async execute() {
      return 'hello';
    },
  },
];
```

### Factory function

The factory can read configuration and return a plugin or a tool array. It may be async.

```js
export default function createPlugin(api) {
  const enabled = api.config.tools.plugins.includes('my-plugin');
  return {
    name: 'my-plugin',
    tools: enabled ? [makeTool(api.workspace)] : [],
  };
}
```

Factory API:

| Field | Type | Description |
| --- | --- | --- |
| `workspace` | string | Absolute workspace path. |
| `config` | object | Fully merged and validated config. |
| `logger` | object | Logger with `debug`, `info`, `warn`, `error`. |

## Tool definition

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | yes | `A-Za-z0-9_-`, max 64 chars. Must be unique. |
| `description` | string | yes | Non-empty; shown to the model. |
| `parameters` | Zod schema or JSON Schema | no | Defaults to a permissive object. |
| `category` | `read` / `write` / `execute` / `network` / `other` | no | Defaults to `other`. |
| `autoApprove` | boolean | no | Trust this tool; hard bash blocks still apply to `bash`. |
| `execute` | function | yes | `(input, context) => string | result`. |

Execution context:

| Field | Type | Description |
| --- | --- | --- |
| `workspace` | string | Absolute workspace path. |
| `toolCallId` | string | Unique call id. |
| `signal` | AbortSignal | Aborts on user interrupt or timeout. |
| `logger` | object | Plugin logger. |

Return value:

- A string, or
- `{ content: string, isError?: boolean, diff?: string, metadata?: object }`

`diff` is shown in the TUI and in headless tool events. Only `content` is sent to the model.

## JSON Schema example

```js
// examples/plugins/word-count.mjs
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export default {
  name: 'word-count',
  version: '1.0.0',
  tools: [
    {
      name: 'count_words',
      description: 'Count words and lines in a UTF-8 file inside the workspace.',
      category: 'read',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(input, context) {
        const target = path.resolve(context.workspace, String(input.path ?? ''));
        const relative = path.relative(context.workspace, target);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          return { content: 'Refusing to read outside the workspace.', isError: true };
        }
        if (!(await stat(target)).isFile()) {
          return { content: 'Not a regular file.', isError: true };
        }
        const text = await readFile(target, 'utf8');
        const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
        return { content: `${relative}: ${words} words` };
      },
    },
  ],
};
```

Enable it:

```yaml
tools:
  plugins:
    - ./examples/plugins/word-count.mjs
```

A complete file is in [../examples/plugins/word-count.mjs](../examples/plugins/word-count.mjs).

## Zod example

Zod gives runtime validation and better model-facing schemas, but `zod` must be resolvable from the
workspace (or the plugin must bundle it).

```js
import { z } from 'zod';

export default {
  name: 'math',
  tools: [
    {
      name: 'add',
      description: 'Add two integers.',
      category: 'read',
      parameters: z.object({
        a: z.number().int(),
        b: z.number().int(),
      }).strict(),
      async execute(input) {
        return String(input.a + input.b);
      },
    },
  ],
};
```

## Permissions

Plugin tools participate in the normal permission flow:

- `category` determines the risk and the mode behavior.
- `read` tools are allowed by default.
- `write`, `network`, and `other` tools prompt in `default` mode.
- `execute` tools always prompt unless trusted.
- `autoApprove: true` trusts the tool for the run.
- `--auto-approve <tool>` trusts it for one invocation.
- Plan mode denies non-read tools.
- `tools.deny` and `--disable-tool` remove it entirely.

Plugins run **in-process**. They are not sandboxed. Review plugin code before enabling it, and do not
run untrusted plugins.

## Safety guidance

- Validate every path against `context.workspace`; openagent does not force this for plugin code.
- Do not spawn long-running processes without honoring `context.signal`.
- Return concise output; it consumes model context.
- Use `isError: true` for expected failures instead of throwing.
- Do not log secrets. Logs may be written to disk.
- Keep `pluginTimeoutMs` low for fast tools.

## Lifecycle and errors

- Plugins load after built-ins and before the registry is finalized.
- Duplicate tool names are skipped with a warning; the first definition wins.
- Invalid tool definitions skip the whole plugin and log a warning.
- Exceptions thrown by `execute` become failed tool results.
- Execution is bounded by `tools.pluginTimeoutMs`; on timeout the signal is aborted and an error is
  returned.
- If a plugin module cannot be resolved, the CLI continues without it.

Run with `--debug` and inspect the log file to see plugin load messages.

## Testing plugins

Keep `execute` deterministic and independent of the TUI. A plugin can be tested with plain Node:

```js
import plugin from './my-plugin.mjs';

const result = await plugin.tools[0].execute(
  { path: 'README.md' },
  {
    workspace: process.cwd(),
    toolCallId: 'test',
    signal: new AbortController().signal,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  },
);

console.log(result);
```
