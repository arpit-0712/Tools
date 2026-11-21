import { Box, Text } from 'ink';
import React from 'react';
import type { Theme } from './theme.js';

export interface DiffViewProps {
  diff: string;
  theme: Theme;
  /** Maximum rendered lines; the remainder is summarized. */
  maxLines?: number;
  showLineNumbers?: boolean;
}

interface RenderedLine {
  kind: 'add' | 'remove' | 'context' | 'hunk' | 'header' | 'meta';
  oldLine: number | undefined;
  newLine: number | undefined;
  text: string;
}

export function DiffView({
  diff,
  theme,
  maxLines = 220,
  showLineNumbers = true,
}: DiffViewProps): React.ReactElement {
  const rendered = renderDiff(diff, maxLines);
  return (
    <Box flexDirection="column">
      {rendered.lines.map((line, index) => (
        <Text key={`${index}-${line.text}`} wrap="truncate">
          {showLineNumbers ? (
            <Text color="gray">
              {`${formatLineNumber(line.oldLine)} ${formatLineNumber(line.newLine)} `}
            </Text>
          ) : null}
          <Text {...colorFor(line.kind, theme)}>{prefixFor(line.kind)}</Text>
          <Text {...colorFor(line.kind, theme)}>{line.text}</Text>
        </Text>
      ))}
      {rendered.omitted > 0 ? (
        <Text color="gray">{`… ${rendered.omitted} diff line(s) omitted`}</Text>
      ) : null}
    </Box>
  );
}

export interface RenderDiffResult {
  lines: RenderedLine[];
  omitted: number;
}

export function renderDiff(diff: string, maxLines: number): RenderDiffResult {
  const rawLines = diff.split('\n');
  const lines: RenderedLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let omitted = 0;

  for (const raw of rawLines) {
    if (raw === '') continue;
    if (lines.length >= maxLines) {
      omitted += 1;
      continue;
    }

    if (raw.startsWith('@@')) {
      const hunk = parseHunkHeader(raw);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      lines.push({ kind: 'hunk', oldLine: undefined, newLine: undefined, text: raw });
      continue;
    }
    if (raw.startsWith('--- ') || raw.startsWith('+++ ')) {
      lines.push({ kind: 'header', oldLine: undefined, newLine: undefined, text: raw });
      continue;
    }
    if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('===')) {
      lines.push({ kind: 'meta', oldLine: undefined, newLine: undefined, text: raw });
      continue;
    }
    if (raw.startsWith('\\')) {
      lines.push({ kind: 'meta', oldLine: undefined, newLine: undefined, text: raw });
      continue;
    }

    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === '+') {
      lines.push({ kind: 'add', oldLine: undefined, newLine, text });
      newLine += 1;
    } else if (marker === '-') {
      lines.push({ kind: 'remove', oldLine, newLine: undefined, text });
      oldLine += 1;
    } else if (marker === ' ') {
      lines.push({ kind: 'context', oldLine, newLine, text });
      oldLine += 1;
      newLine += 1;
    } else {
      lines.push({ kind: 'context', oldLine: undefined, newLine: undefined, text: raw });
    }
  }

  return { lines, omitted };
}

function parseHunkHeader(header: string): { oldStart: number; newStart: number } {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
  if (match === null) return { oldStart: 0, newStart: 0 };
  return {
    oldStart: Number(match[1] ?? 0),
    newStart: Number(match[2] ?? 0),
  };
}

function formatLineNumber(line: number | undefined): string {
  return line === undefined ? '    ' : String(line).padStart(4, ' ');
}

function prefixFor(kind: RenderedLine['kind']): string {
  switch (kind) {
    case 'add':
      return '+';
    case 'remove':
      return '-';
    case 'context':
      return ' ';
    default:
      return ' ';
  }
}

function colorFor(kind: RenderedLine['kind'], theme: Theme): { color?: string; dimColor?: boolean; bold?: boolean } {
  switch (kind) {
    case 'add':
      return { color: theme.colors.diffAdd };
    case 'remove':
      return { color: theme.colors.diffRemove };
    case 'hunk':
      return { color: theme.colors.diffHunk };
    case 'header':
      return { dimColor: true };
    case 'meta':
      return { dimColor: true };
    case 'context':
      return { dimColor: false };
    default:
      return {};
  }
}

/** Quick statistics for tool cards without rendering the diff. */
export function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}
