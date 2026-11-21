import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import React from 'react';
import { stripAnsi } from '../utils/text.js';
import { DiffView } from './DiffView.js';
import { Markdown } from './Markdown.js';
import type { Entry, ToolEntry } from './entries.js';
import type { Theme } from './theme.js';

export interface MessageListProps {
  entries: readonly Entry[];
  theme: Theme;
  expandedTools: boolean;
  animations: boolean;
  maxVisible: number;
}

export function MessageList({
  entries,
  theme,
  expandedTools,
  animations,
  maxVisible,
}: MessageListProps): React.ReactElement {
  const visible = entries.length > maxVisible ? entries.slice(entries.length - maxVisible) : entries;
  const omitted = entries.length - visible.length;

  return (
    <Box flexDirection="column" paddingX={1}>
      {omitted > 0 ? (
        <Text color={theme.colors.muted}>{`… ${omitted} earlier message(s) hidden (ui.maxVisibleMessages)`}</Text>
      ) : null}
      {visible.map((entry) => renderEntry(entry, theme, expandedTools, animations))}
    </Box>
  );
}

function renderEntry(
  entry: Entry,
  theme: Theme,
  expandedTools: boolean,
  animations: boolean,
): React.ReactElement {
  switch (entry.kind) {
    case 'user':
      return (
        <Box key={entry.id} marginTop={1} flexDirection="column">
          <Text bold color={theme.colors.user}>❯ you</Text>
          <Text wrap="wrap">{entry.text}</Text>
        </Box>
      );
    case 'assistant':
      return (
        <Box key={entry.id} marginTop={1} flexDirection="column">
          <Text bold color={theme.colors.accent}>
            ● openagent
            {entry.streaming && animations ? <Text color={theme.colors.muted}>  streaming…</Text> : null}
          </Text>
          {entry.reasoning !== undefined && entry.reasoning.trim() !== '' ? (
            <Box flexDirection="column">
              <Text color={theme.colors.muted} dimColor>· reasoning</Text>
              <Text color={theme.colors.muted} dimColor wrap="wrap">
                {clipOutput(entry.reasoning, 12)}
              </Text>
            </Box>
          ) : null}
          {entry.text === '' ? (
            <Text color={theme.colors.muted}>{entry.streaming && animations ? 'thinking…' : ' '}</Text>
          ) : (
            <Markdown text={entry.text} theme={theme} />
          )}
        </Box>
      );
    case 'tool':
      return <ToolCard key={entry.id} entry={entry} theme={theme} expanded={expandedTools} animations={animations} />;
    case 'status': {
      const color = entry.level === 'error'
        ? theme.colors.danger
        : entry.level === 'warn'
          ? theme.colors.warning
          : entry.level === 'success'
            ? theme.colors.success
            : theme.colors.muted;
      const icon = entry.level === 'error' ? '✗' : entry.level === 'warn' ? '!' : entry.level === 'success' ? '✓' : '·';
      return (
        <Box key={entry.id} marginTop={0}>
          <Text color={color}>{`${icon} ${entry.text}`}</Text>
        </Box>
      );
    }
    default: {
      const exhaustive: never = entry;
      return <Text key="unknown">{String(exhaustive)}</Text>;
    }
  }
}

function ToolCard({
  entry,
  theme,
  expanded,
  animations,
}: {
  entry: ToolEntry;
  theme: Theme;
  expanded: boolean;
  animations: boolean;
}): React.ReactElement {
  const failed = entry.status === 'error' || entry.status === 'denied';
  const color = failed ? theme.colors.danger : entry.status === 'done' ? theme.colors.success : theme.colors.tool;
  const icon = failed ? '✗' : entry.status === 'done' ? '✓' : '⏺';
  const duration = entry.durationMs === undefined ? '' : `  ${formatDuration(entry.durationMs)}`;
  const status = statusLabel(entry.status);

  return (
    <Box key={entry.id} flexDirection="column" marginTop={0}>
      <Box>
        {entry.status === 'running' && animations ? (
          <Text color={color}>
            <Spinner type="dots" />
            {' '}
          </Text>
        ) : (
          <Text color={color}>{`${icon} `}</Text>
        )}
        <Text bold color={color}>{entry.name}</Text>
        <Text color={theme.colors.muted}>{`  ${entry.summary}`}</Text>
        <Text color={theme.colors.muted}>{`${status}${duration}`}</Text>
      </Box>
      {entry.diff !== undefined && !expanded ? (
        <Text color={theme.colors.muted}>
          {`  ${diffSummary(entry.diff)}  ·  ctrl+o to expand`}
        </Text>
      ) : null}
      {expanded ? (
        <Box flexDirection="column" paddingLeft={2} marginTop={0}>
          {entry.diff !== undefined ? <DiffView diff={entry.diff} theme={theme} maxLines={80} /> : null}
          {entry.output !== undefined && entry.diff === undefined ? (
            <Text color={failed ? theme.colors.danger : undefined} wrap="wrap">
              {clipOutput(entry.output, 80)}
            </Text>
          ) : null}
          {entry.output !== undefined && entry.diff !== undefined ? (
            <Text color={theme.colors.muted} wrap="wrap">
              {clipOutput(entry.output, 12)}
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}

function statusLabel(status: ToolEntry['status']): string {
  switch (status) {
    case 'pending':
      return 'awaiting approval';
    case 'approved':
      return 'approved';
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'error':
      return 'failed';
    case 'denied':
      return 'denied';
    default:
      return '';
  }
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function diffSummary(diff: string): string {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return `+${additions}/-${deletions}`;
}

function clipOutput(output: string, maxLines: number): string {
  const clean = stripAnsi(output).replace(/\r\n/g, '\n').trimEnd();
  const lines = clean.split('\n');
  if (lines.length <= maxLines) return clean;
  const shown = lines.slice(0, maxLines).join('\n');
  return `${shown}\n… ${lines.length - maxLines} line(s) omitted`;
}
