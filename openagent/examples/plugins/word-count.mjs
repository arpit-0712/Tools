/**
 * Example openagent plugin.
 *
 * Enable it in .openagent.yaml:
 *
 *   tools:
 *     plugins:
 *       - ./examples/plugins/word-count.mjs
 *
 * Then ask the agent to count words, or call the tool directly from the model.
 * The CLI validates this module at startup; invalid tools are skipped with a
 * warning instead of crashing the process.
 */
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
      // A JSON Schema is optional. Without it, the tool accepts any object.
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace-relative or absolute file path.',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async execute(input, context) {
        const requested = String(input.path ?? '');
        if (requested.trim() === '') {
          return { content: 'A path is required.', isError: true };
        }

        const target = path.resolve(context.workspace, requested);
        const relative = path.relative(context.workspace, target);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          return { content: 'Refusing to read outside the workspace.', isError: true };
        }

        const info = await stat(target);
        if (!info.isFile()) {
          return { content: `Not a regular file: ${requested}`, isError: true };
        }

        const text = await readFile(target, 'utf8');
        const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
        const lines = text === '' ? 0 : text.split('\n').length;

        return {
          content: `${relative}: ${words} words, ${lines} lines`,
          metadata: { path: relative, words, lines },
        };
      },
    },
  ],
};
