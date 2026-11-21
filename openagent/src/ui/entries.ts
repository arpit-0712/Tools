export type ToolStatus = 'pending' | 'approved' | 'running' | 'done' | 'error' | 'denied';

export interface UserEntry {
  kind: 'user';
  id: string;
  text: string;
  timestamp: number;
}

export interface AssistantEntry {
  kind: 'assistant';
  id: string;
  text: string;
  timestamp: number;
  streaming: boolean;
  /** Streamed reasoning/thinking text, when the provider emits it. */
  reasoning?: string;
}

export interface ToolEntry {
  kind: 'tool';
  id: string;
  callId: string;
  name: string;
  summary: string;
  status: ToolStatus;
  output?: string;
  diff?: string;
  durationMs?: number;
  category?: string;
}

export interface StatusEntry {
  kind: 'status';
  id: string;
  text: string;
  level: 'info' | 'warn' | 'error' | 'success';
  timestamp: number;
}

export type Entry = UserEntry | AssistantEntry | ToolEntry | StatusEntry;
