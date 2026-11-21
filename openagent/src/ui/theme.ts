import chalk from 'chalk';
import type { OpenAgentConfig } from '../config/schema.js';

export interface Theme {
  accent: (text: string) => string;
  muted: (text: string) => string;
  success: (text: string) => string;
  danger: (text: string) => string;
  warning: (text: string) => string;
  user: (text: string) => string;
  assistant: (text: string) => string;
  tool: (text: string) => string;
  diffAdd: (text: string) => string;
  diffRemove: (text: string) => string;
  diffHunk: (text: string) => string;
  colors: {
    accent: string;
    muted: string;
    success: string;
    danger: string;
    warning: string;
    user: string;
    tool: string;
    diffAdd: string;
    diffRemove: string;
    diffHunk: string;
  };
}

export function createTheme(theme: OpenAgentConfig['ui']['theme']): Theme {
  if (theme === 'light') {
    return {
      accent: chalk.blue,
      muted: chalk.gray,
      success: chalk.green,
      danger: chalk.red,
      warning: chalk.yellow,
      user: chalk.blue,
      assistant: chalk.black,
      tool: chalk.magenta,
      diffAdd: chalk.green,
      diffRemove: chalk.red,
      diffHunk: chalk.cyan,
      colors: {
        accent: 'blue',
        muted: 'gray',
        success: 'green',
        danger: 'red',
        warning: 'yellow',
        user: 'blue',
        tool: 'magenta',
        diffAdd: 'green',
        diffRemove: 'red',
        diffHunk: 'cyan',
      },
    };
  }

  // `auto` follows the terminal. Dark is the sensible fallback for bright
  // colors on dark backgrounds.
  return {
    accent: chalk.cyan,
    muted: chalk.dim,
    success: chalk.green,
    danger: chalk.red,
    warning: chalk.yellow,
    user: chalk.cyan,
    assistant: chalk.white,
    tool: chalk.magenta,
    diffAdd: chalk.green,
    diffRemove: chalk.red,
    diffHunk: chalk.cyan,
    colors: {
      accent: 'cyan',
      muted: 'gray',
      success: 'green',
      danger: 'red',
      warning: 'yellow',
      user: 'cyan',
      tool: 'magenta',
      diffAdd: 'green',
      diffRemove: 'red',
      diffHunk: 'cyan',
    },
  };
}
