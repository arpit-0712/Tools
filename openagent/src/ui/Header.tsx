import { Box, Text } from 'ink';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import type { ResolvedProfile } from '../config/loader.js';
import type { LanguageModelUsage } from 'ai';
import type { Theme } from './theme.js';

export interface HeaderProps {
  workspace: string;
  profile: ResolvedProfile;
  tokens: LanguageModelUsage;
  contextTokens: number;
  sessionId?: string;
  permissionMode: string;
  mcpServers: readonly string[];
  showTokenUsage: boolean;
  theme: Theme;
}

export function Header(props: HeaderProps): React.ReactElement {
  const { theme } = props;
  const workspace = compactHome(props.workspace);
  const contextPercent = props.profile.contextWindow > 0
    ? Math.min(999, Math.round((props.contextTokens / props.profile.contextWindow) * 100))
    : 0;
  const session = props.sessionId === undefined ? 'no session' : `session ${props.sessionId.slice(-12)}`;
  const mcp = props.mcpServers.length > 0 ? `mcp ${props.mcpServers.length}` : 'mcp off';

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box justifyContent="space-between">
        <Text>
          <Text bold color={theme.colors.accent}>openagent</Text>
          <Text color={theme.colors.muted}> v0.1.0</Text>
          <Text color={theme.colors.muted}>  ·  </Text>
          <Text bold>{props.profile.name}</Text>
          <Text color={theme.colors.muted}>  {props.profile.provider.type}/{props.profile.model}</Text>
        </Text>
        <Text color={theme.colors.muted}>{path.basename(props.workspace) || props.workspace}</Text>
      </Box>
      <Box justifyContent="space-between">
        <Text color={theme.colors.muted} wrap="truncate">
          {workspace}
        </Text>
        <Text color={theme.colors.muted}>
          <Text color={modeColor(props.permissionMode, theme)}>{props.permissionMode}</Text>
          {props.showTokenUsage ? (
            <>
              <Text>  ·  </Text>
              <Text>ctx {contextPercent}%</Text>
              <Text>  ·  </Text>
              <Text>tok {formatTokens(props.tokens.totalTokens ?? 0)}</Text>
            </>
          ) : null}
          <Text>  ·  </Text>
          <Text>{session}</Text>
          {props.mcpServers.length > 0 ? <Text>  ·  {mcp}</Text> : null}
        </Text>
      </Box>
      <Text color={theme.colors.muted}>{'─'.repeat(80)}</Text>
    </Box>
  );
}

function compactHome(target: string): string {
  const home = os.homedir();
  if (target === home) return '~';
  if (target.startsWith(`${home}${path.sep}`)) return `~${target.slice(home.length)}`;
  return target;
}

function formatTokens(value: number): string {
  if (value < 1_000) return String(value);
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}m`;
}

function modeColor(mode: string, theme: Theme): string {
  if (mode === 'bypass') return theme.colors.danger;
  if (mode === 'plan') return theme.colors.warning;
  if (mode === 'acceptEdits') return theme.colors.success;
  return theme.colors.accent;
}
