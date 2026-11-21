import { Box, Text } from 'ink';
import React from 'react';
import type { Theme } from './theme.js';

export interface MarkdownProps {
  text: string;
  theme: Theme;
}

interface Block {
  kind: 'paragraph' | 'code' | 'heading' | 'list' | 'quote' | 'rule' | 'blank';
  content: string;
  language?: string;
  level?: number;
  marker?: string;
  indent?: number;
}

/**
 * Small Markdown renderer for Ink. It intentionally supports the subset a
 * coding assistant produces in a terminal: headings, paragraphs, fenced code,
 * lists, quotes, rules, inline code, bold, italic, strikethrough, and links.
 */
export function Markdown({ text, theme }: MarkdownProps): React.ReactElement {
  const blocks = parseMarkdown(text);
  return (
    <Box flexDirection="column">
      {blocks.map((block, index) => renderBlock(block, index, theme))}
    </Box>
  );
}

export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';

    if (line.trim() === '') {
      blocks.push({ kind: 'blank', content: '' });
      index += 1;
      continue;
    }

    const fence = /^\s*```([A-Za-z0-9_+.-]*)\s*$/.exec(line);
    if (fence !== null) {
      const language = fence[1] ?? '';
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? '';
        if (/^\s*```\s*$/.test(candidate)) {
          index += 1;
          break;
        }
        code.push(candidate);
        index += 1;
      }
      blocks.push({ kind: 'code', content: code.join('\n'), language });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      blocks.push({
        kind: 'heading',
        level: heading[1]?.length ?? 1,
        content: heading[2] ?? '',
      });
      index += 1;
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push({ kind: 'rule', content: '' });
      index += 1;
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote !== null) {
      const parts: string[] = [quote[1] ?? ''];
      index += 1;
      while (index < lines.length) {
        const candidate = lines[index] ?? '';
        const next = /^\s*>\s?(.*)$/.exec(candidate);
        if (next === null) break;
        parts.push(next[1] ?? '');
        index += 1;
      }
      blocks.push({ kind: 'quote', content: parts.join('\n') });
      continue;
    }

    const list = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (list !== null) {
      const indent = Math.min(8, Math.floor((list[1]?.length ?? 0) / 2));
      const markerRaw = list[2] ?? '-';
      const marker = /^\d/.test(markerRaw) ? markerRaw.slice(0, -1) : '•';
      blocks.push({
        kind: 'list',
        indent,
        marker,
        content: list[3] ?? '',
      });
      index += 1;
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index] ?? '';
      if (candidate.trim() === '') break;
      if (/^\s*```/.test(candidate)) break;
      if (/^#{1,6}\s+/.test(candidate)) break;
      if (/^\s*([-*_])\1{2,}\s*$/.test(candidate)) break;
      if (/^\s*>/.test(candidate)) break;
      if (/^(\s*)([-*+]|\d+[.)])\s+/.test(candidate)) break;
      paragraph.push(candidate.trim());
      index += 1;
    }
    blocks.push({ kind: 'paragraph', content: paragraph.join(' ') });
  }

  return blocks;
}

function renderBlock(block: Block, index: number, theme: Theme): React.ReactElement {
  switch (block.kind) {
    case 'blank':
      return <Text key={index}> </Text>;
    case 'rule':
      return (
        <Text key={index} color={theme.colors.muted}>
          {'─'.repeat(40)}
        </Text>
      );
    case 'heading': {
      const content = inline(block.content, theme, `h-${index}`);
      const prefix = block.level !== undefined && block.level <= 2 ? '▌ ' : '';
      return (
        <Box key={index} marginTop={index === 0 ? 0 : 1}>
          <Text bold color={theme.colors.accent}>
            {prefix}
            {content}
          </Text>
        </Box>
      );
    }
    case 'code':
      return (
        <Box
          key={index}
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
          marginY={1}
        >
          {block.language !== undefined && block.language !== '' ? (
            <Text color={theme.colors.muted}>{block.language}</Text>
          ) : null}
          <Text>{block.content === '' ? ' ' : block.content}</Text>
        </Box>
      );
    case 'quote':
      return (
        <Box key={index} flexDirection="column" paddingLeft={1}>
          {block.content.split('\n').map((line, lineIndex) => (
            <Text key={lineIndex} color={theme.colors.muted}>
              │ {inline(line, theme, `q-${index}-${lineIndex}`)}
            </Text>
          ))}
        </Box>
      );
    case 'list':
      return (
        <Box key={index} paddingLeft={(block.indent ?? 0) * 2}>
          <Text color={theme.colors.accent}>{`${block.marker ?? '•'} `}</Text>
          <Text>{inline(block.content, theme, `l-${index}`)}</Text>
        </Box>
      );
    case 'paragraph':
    default:
      return (
        <Text key={index} wrap="wrap">
          {inline(block.content, theme, `p-${index}`)}
        </Text>
      );
  }
}

function inline(text: string, theme: Theme, keyPrefix: string): React.ReactNode[] {
  const pattern = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\))/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let counter = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${counter}`;
    counter += 1;

    if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push(<Text key={key} bold>{token.slice(2, -2)}</Text>);
    } else if (token.startsWith('`')) {
      nodes.push(<Text key={key} color={theme.colors.accent}>{token.slice(1, -1)}</Text>);
    } else if (token.startsWith('~~')) {
      nodes.push(<Text key={key} strikethrough>{token.slice(2, -2)}</Text>);
    } else if (token.startsWith('[')) {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      if (link !== null) {
        nodes.push(
          <Text key={key}>
            {link[1]}
            <Text color={theme.colors.muted}>{` (${link[2]})`}</Text>
          </Text>,
        );
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(<Text key={key} italic>{token.slice(1, -1)}</Text>);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}
