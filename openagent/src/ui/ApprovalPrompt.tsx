import { Box, Text, useInput } from 'ink';
import React, { useState } from 'react';
import type { ApprovalRequest, ApprovalResponse } from '../tools/permissions.js';
import { DiffView } from './DiffView.js';
import type { Theme } from './theme.js';

export interface ApprovalPromptProps {
  request: ApprovalRequest;
  theme: Theme;
  onDecision: (response: ApprovalResponse) => void;
}

const OPTIONS: Array<{ value: ApprovalResponse; label: string; hint: string }> = [
  { value: 'approve', label: 'Approve', hint: 'y' },
  { value: 'deny', label: 'Deny', hint: 'n' },
  { value: 'always', label: 'Always allow this tool in this session', hint: 'a' },
];

export function ApprovalPrompt({ request, theme, onDecision }: ApprovalPromptProps): React.ReactElement {
  const [selected, setSelected] = useState(0);
  const [decided, setDecided] = useState(false);

  useInput((input, key) => {
    if (decided) return;
    const lower = input.toLowerCase();
    if (lower === 'y') {
      setDecided(true);
      onDecision('approve');
      return;
    }
    if (lower === 'n') {
      setDecided(true);
      onDecision('deny');
      return;
    }
    if (lower === 'a') {
      setDecided(true);
      onDecision('always');
      return;
    }
    if (key.escape) {
      setDecided(true);
      onDecision('deny');
      return;
    }
    if (key.upArrow || (key.shift && key.tab)) {
      setSelected((value) => (value + OPTIONS.length - 1) % OPTIONS.length);
      return;
    }
    if (key.downArrow || key.tab) {
      setSelected((value) => (value + 1) % OPTIONS.length);
      return;
    }
    if (key.return) {
      const option = OPTIONS[selected] ?? OPTIONS[0];
      if (option !== undefined) {
        setDecided(true);
        onDecision(option.value);
      }
    }
  });

  const riskColor = request.risk === 'high'
    ? theme.colors.danger
    : request.risk === 'medium'
      ? theme.colors.warning
      : theme.colors.success;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={riskColor}
      paddingX={1}
      marginY={0}
    >
      <Box justifyContent="space-between">
        <Text>
          <Text bold color={riskColor}>{`⏸ approval required`}</Text>
          <Text color={theme.colors.muted}>{'  ·  '}</Text>
          <Text bold>{request.toolName}</Text>
          <Text color={theme.colors.muted}>{`  ·  risk ${request.risk}`}</Text>
        </Text>
        <Text color={theme.colors.muted}>{request.category}</Text>
      </Box>

      <Text>{request.summary}</Text>
      {request.details !== undefined ? (
        <Text color={theme.colors.muted}>{request.details}</Text>
      ) : null}

      {request.diff !== undefined && request.diff.trim() !== '' ? (
        <Box flexDirection="column" marginTop={1}>
          <DiffView diff={request.diff} theme={theme} maxLines={30} />
        </Box>
      ) : null}

      <Box marginTop={1}>
        {OPTIONS.map((option, index) => {
          const isSelected = index === selected;
          return (
            <Box key={option.value} marginRight={2}>
              <Text
                bold={isSelected}
                color={option.value === 'deny' ? theme.colors.danger : isSelected ? theme.colors.accent : undefined}
                inverse={isSelected}
              >
                {` ${option.label} `}
              </Text>
            </Box>
          );
        })}
      </Box>
      <Text color={theme.colors.muted}>
        [y] approve  [n] deny  [a] always allow this tool  ·  arrows + enter  ·  esc denies
      </Text>
    </Box>
  );
}
