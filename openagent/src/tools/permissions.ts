import type { PermissionsConfig, PermissionMode } from '../config/schema.js';
import { normalizeShellCommand } from '../utils/shell.js';
import { compileRegExp } from '../utils/text.js';
import type { Logger } from '../utils/logger.js';

export type ToolCategory = 'read' | 'write' | 'execute' | 'network' | 'other';

export type RiskLevel = 'low' | 'medium' | 'high';

export interface ApprovalRequest {
  /** Unique per tool call, used by the UI to correlate prompts. */
  id: string;
  toolName: string;
  category: ToolCategory;
  summary: string;
  risk: RiskLevel;
  /** Human-readable explanation used by the approval prompt. */
  reason: string;
  /** Unified diff preview for file mutations. */
  diff?: string;
  /** Extra details (for example, the shell command). */
  details?: string;
  input: Record<string, unknown>;
  /** Configuration-level opt-in, used by MCP servers and plugins. */
  autoApprove?: boolean;
}

export type ApprovalResponse = 'approve' | 'deny' | 'always';

export type ApprovalHandler = (
  request: ApprovalRequest,
  signal?: AbortSignal,
) => Promise<ApprovalResponse>;

export interface PermissionDecision {
  allowed: boolean;
  reason: string;
  /** True when the decision came from a persistent session allowlist. */
  remembered?: boolean;
}

export interface PermissionManagerOptions {
  permissions: PermissionsConfig;
  mode: PermissionMode;
  autoApproveExtras?: readonly string[];
  /** Absent in headless mode unless the user opted into auto-approval. */
  handler?: ApprovalHandler;
  logger?: Logger;
}

/**
 * Central permission interceptor. Every tool call passes through `check` before
 * its implementation runs. Semantics, in strict precedence order:
 *
 *   1. blockedBashPatterns always deny (all modes, including bypass).
 *   2. plan mode denies every non-read tool before any prompt is attempted.
 *   3. bypass allows everything not covered by the hard blocklist.
 *   4. acceptEdits allows write-category tools without prompting.
 *   5. per-server/per-tool autoApprove opt-ins allow.
 *   6. tools passed via --auto-approve allow (explicit CLI opt-in).
 *   7. session "always allow" entries allow.
 *   8. autoApproveBashPatterns allow matching shell commands.
 *   9. `requireApproval` and execute-category tools force a prompt.
 *  10. `autoApprove` allows without prompting.
 *  11. otherwise read tools are allowed and mutating tools prompt.
 *
 * A prompt with no interactive handler is denied, so headless runs are safe by
 * default. `bypass` skips prompts but still honors the hard blocklist.
 */
export class PermissionManager {
  readonly mode: PermissionMode;
  private readonly autoApprove: Set<string>;
  private readonly autoApproveExtras: Set<string>;
  private readonly requireApproval: Set<string>;
  private readonly blockedPatterns: RegExp[];
  private readonly autoApproveBashPatterns: RegExp[];
  private readonly handler: ApprovalHandler | undefined;
  private readonly logger: Logger | undefined;
  private readonly sessionAllowed = new Set<string>();

  constructor(options: PermissionManagerOptions) {
    this.mode = options.mode;
    this.autoApprove = new Set(options.permissions.autoApprove);
    this.autoApproveExtras = new Set(options.autoApproveExtras ?? []);
    this.requireApproval = new Set(options.permissions.requireApproval);
    this.blockedPatterns = options.permissions.blockedBashPatterns.map((pattern) => compileRegExp(pattern));
    this.autoApproveBashPatterns = options.permissions.autoApproveBashPatterns.map((pattern) => compileRegExp(pattern));
    this.handler = options.handler;
    this.logger = options.logger;
  }

  /** Tool names explicitly trusted for the rest of this process/session. */
  get sessionAllowlist(): ReadonlySet<string> {
    return this.sessionAllowed;
  }

  remember(toolName: string): void {
    this.sessionAllowed.add(toolName);
  }

  forgetAll(): void {
    this.sessionAllowed.clear();
  }

  async check(request: ApprovalRequest, signal?: AbortSignal): Promise<PermissionDecision> {
    const blocked = this.checkBlockedCommand(request);
    if (blocked !== undefined) {
      this.logger?.debug(`Denied ${request.toolName}: ${blocked}`);
      return { allowed: false, reason: blocked };
    }

    if (this.mode === 'plan' && request.category !== 'read') {
      return {
        allowed: false,
        reason: 'Plan mode is read-only. Switch permission mode to make changes.',
      };
    }

    if (this.mode === 'bypass') {
      return { allowed: true, reason: 'Permission mode is bypass.' };
    }

    if (this.mode === 'acceptEdits' && request.category === 'write') {
      return { allowed: true, reason: 'Edits are auto-approved in acceptEdits mode.' };
    }

    if (request.autoApprove === true) {
      return { allowed: true, reason: 'Tool is auto-approved by server configuration.' };
    }

    if (this.autoApproveExtras.has(request.toolName)) {
      return { allowed: true, reason: 'Tool was approved explicitly with --auto-approve.' };
    }

    if (this.sessionAllowed.has(request.toolName)) {
      return { allowed: true, reason: 'Tool was allowed for this session.', remembered: true };
    }

    if (request.toolName === 'bash' && this.matchesAutoApproveBash(request)) {
      return { allowed: true, reason: 'Command matches permissions.autoApproveBashPatterns.' };
    }

    if (this.requireApproval.has(request.toolName) || request.category === 'execute') {
      return await this.prompt(request, signal);
    }

    if (this.autoApprove.has(request.toolName)) {
      return { allowed: true, reason: 'Tool is in permissions.autoApprove.' };
    }

    switch (request.category) {
      case 'read':
        return { allowed: true, reason: 'Read-only tool.' };
      case 'write':
        if (this.mode === 'acceptEdits') {
          return { allowed: true, reason: 'Edits are auto-approved in acceptEdits mode.' };
        }
        return await this.prompt(request, signal);
      case 'network':
      case 'other':
        return await this.prompt(request, signal);
      default: {
        const exhaustive: never = request.category;
        return { allowed: false, reason: `Unhandled tool category: ${String(exhaustive)}` };
      }
    }
  }

  private checkBlockedCommand(request: ApprovalRequest): string | undefined {
    if (request.toolName !== 'bash') return undefined;
    const command = request.input.command;
    if (typeof command !== 'string') return undefined;
    const normalized = normalizeShellCommand(command);
    for (const pattern of this.blockedPatterns) {
      if (pattern.test(command) || pattern.test(normalized)) {
        return `Command blocked by permissions.blockedBashPatterns (matched /${pattern.source}/).`;
      }
    }
    return undefined;
  }

  private matchesAutoApproveBash(request: ApprovalRequest): boolean {
    if (request.toolName !== 'bash') return false;
    const command = request.input.command;
    if (typeof command !== 'string') return false;
    return this.autoApproveBashPatterns.some((pattern) => pattern.test(command));
  }

  private async prompt(request: ApprovalRequest, signal?: AbortSignal): Promise<PermissionDecision> {
    if (signal?.aborted === true) {
      return { allowed: false, reason: 'Request aborted before approval.' };
    }
    if (this.handler === undefined) {
      return {
        allowed: false,
        reason:
          'Approval required, but no interactive approver is available. '
          + 'Use --auto-approve <tool>, --permission-mode acceptEdits, or --permission-mode bypass.',
      };
    }

    this.logger?.debug(`Requesting approval for ${request.toolName}`);
    const response = await this.handler(request, signal);
    if (response === 'always') {
      this.sessionAllowed.add(request.toolName);
      return { allowed: true, reason: 'Approved for the rest of this session.' };
    }
    if (response === 'approve') {
      return { allowed: true, reason: 'Approved for this call.' };
    }
    return { allowed: false, reason: 'Denied by user.' };
  }
}

export function categoryRisk(category: ToolCategory): RiskLevel {
  switch (category) {
    case 'read':
      return 'low';
    case 'write':
      return 'medium';
    case 'execute':
      return 'high';
    case 'network':
      return 'medium';
    case 'other':
      return 'medium';
    default:
      return 'high';
  }
}
