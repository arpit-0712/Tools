import { describe, expect, it, vi } from 'vitest';
import { configSchema, type ConfigInput, type PermissionsConfig } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import {
  PermissionManager,
  categoryRisk,
  type ApprovalHandler,
  type ApprovalRequest,
  type ApprovalResponse,
  type ToolCategory,
} from '../src/tools/permissions.js';

const config = configSchema.parse(DEFAULT_CONFIG as ConfigInput);
const permissions = config.permissions;

function request(overrides: Partial<ApprovalRequest> & { category: ToolCategory }): ApprovalRequest {
  return {
    id: 'call-1',
    toolName: 'some_tool',
    summary: 'test request',
    risk: categoryRisk(overrides.category),
    reason: 'unit test',
    input: {},
    ...overrides,
  };
}

function handlerReturning(response: ApprovalResponse): ApprovalHandler & { mock: { calls: ApprovalRequest[][] } } {
  return vi.fn(async () => response) as unknown as ApprovalHandler & { mock: { calls: ApprovalRequest[][] } };
}

function withPermissions(overrides: Partial<PermissionsConfig>): PermissionsConfig {
  return { ...permissions, ...overrides };
}

describe('PermissionManager precedence', () => {
  it('allows read tools in default mode without an approver', async () => {
    const manager = new PermissionManager({ permissions, mode: 'default' });
    const decision = await manager.check(request({ toolName: 'read_file', category: 'read' }));

    expect(decision.allowed).toBe(true);
    expect(decision.reason).toMatch(/autoApprove|read/i);
  });

  it('denies mutating tools when no interactive approver exists', async () => {
    const manager = new PermissionManager({ permissions, mode: 'default' });
    const decision = await manager.check(request({ toolName: 'write_file', category: 'write' }));

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/no interactive approver/i);
  });

  it('prompts for writes and honors approve, deny, and always', async () => {
    const approve = handlerReturning('approve');
    const approved = await new PermissionManager({
      permissions,
      mode: 'default',
      handler: approve,
    }).check(request({ toolName: 'write_file', category: 'write' }));
    expect(approved.allowed).toBe(true);
    expect(approve.mock.calls).toHaveLength(1);

    const deny = handlerReturning('deny');
    const denied = await new PermissionManager({
      permissions,
      mode: 'default',
      handler: deny,
    }).check(request({ toolName: 'write_file', category: 'write' }));
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/denied/i);

    const always = handlerReturning('always');
    const manager = new PermissionManager({ permissions, mode: 'default', handler: always });
    const first = await manager.check(request({ toolName: 'write_file', category: 'write' }));
    const second = await manager.check(request({ toolName: 'write_file', category: 'write', id: 'call-2' }));

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(second.remembered).toBe(true);
    expect(always.mock.calls).toHaveLength(1);
    expect(manager.sessionAllowlist.has('write_file')).toBe(true);
  });

  it('denies every non-read tool in plan mode without prompting', async () => {
    const handler = handlerReturning('approve');
    const manager = new PermissionManager({ permissions, mode: 'plan', handler });

    const write = await manager.check(request({ toolName: 'write_file', category: 'write' }));
    const execute = await manager.check(request({ toolName: 'bash', category: 'execute', input: { command: 'echo hi' } }));
    const read = await manager.check(request({ toolName: 'read_file', category: 'read' }));

    expect(write.allowed).toBe(false);
    expect(write.reason).toMatch(/read-only/i);
    expect(execute.allowed).toBe(false);
    expect(read.allowed).toBe(true);
    expect(handler.mock.calls).toHaveLength(0);
  });

  it('allows writes in acceptEdits mode but still prompts for shell commands', async () => {
    const handler = handlerReturning('approve');
    const manager = new PermissionManager({ permissions, mode: 'acceptEdits', handler });

    const write = await manager.check(request({ toolName: 'write_file', category: 'write' }));
    const edit = await manager.check(request({ toolName: 'edit_file', category: 'write', id: 'call-2' }));
    const bash = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      id: 'call-3',
      input: { command: 'echo hello' },
    }));

    expect(write.allowed).toBe(true);
    expect(edit.allowed).toBe(true);
    expect(bash.allowed).toBe(true);
    expect(handler.mock.calls).toHaveLength(1);
  });

  it('bypass allows writes and shell commands but never the hard blocklist', async () => {
    const handler = handlerReturning('approve');
    const manager = new PermissionManager({ permissions, mode: 'bypass', handler });

    const write = await manager.check(request({ toolName: 'write_file', category: 'write' }));
    const safeBash = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      id: 'call-2',
      input: { command: 'ls -la' },
    }));
    const blocked = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      id: 'call-3',
      input: { command: 'rm -rf /' },
    }));

    expect(write.allowed).toBe(true);
    expect(safeBash.allowed).toBe(true);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toMatch(/blockedBashPatterns/);
    expect(handler.mock.calls).toHaveLength(0);
  });

  it('blocks dangerous commands in every mode before any other rule applies', async () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'bypass'] as const) {
      const manager = new PermissionManager({ permissions, mode, handler: handlerReturning('approve') });
      const decision = await manager.check(request({
        toolName: 'bash',
        category: 'execute',
        input: { command: 'sudo rm -rf /' },
      }));
      expect(decision.allowed).toBe(false);
    }
  });

  it('auto-approves matching bash patterns only after hard blocks and plan mode', async () => {
    const configured = withPermissions({ autoApproveBashPatterns: ['^git status\\b'] });
    const manager = new PermissionManager({ permissions: configured, mode: 'default' });

    const allowed = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      input: { command: 'git status --short' },
    }));
    const prompt = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      id: 'call-2',
      input: { command: 'git push' },
    }));

    expect(allowed.allowed).toBe(true);
    expect(allowed.reason).toMatch(/autoApproveBashPatterns/);
    expect(prompt.allowed).toBe(false);
  });

  it('lets requireApproval override autoApprove', async () => {
    const configured = withPermissions({
      autoApprove: [...permissions.autoApprove, 'bash', 'write_file'],
      requireApproval: ['bash', 'write_file'],
    });
    const handler = handlerReturning('deny');
    const manager = new PermissionManager({ permissions: configured, mode: 'default', handler });

    const bash = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      input: { command: 'echo hi' },
    }));
    const write = await manager.check(request({ toolName: 'write_file', category: 'write', id: 'call-2' }));

    expect(bash.allowed).toBe(false);
    expect(write.allowed).toBe(false);
    expect(handler.mock.calls).toHaveLength(2);
  });

  it('honors explicit --auto-approve extras over requireApproval', async () => {
    const handler = handlerReturning('deny');
    const manager = new PermissionManager({
      permissions,
      mode: 'default',
      handler,
      autoApproveExtras: ['bash', 'write_file'],
    });

    const bash = await manager.check(request({
      toolName: 'bash',
      category: 'execute',
      input: { command: 'echo hi' },
    }));
    const write = await manager.check(request({ toolName: 'write_file', category: 'write', id: 'call-2' }));

    expect(bash.allowed).toBe(true);
    expect(bash.reason).toMatch(/--auto-approve/);
    expect(write.allowed).toBe(true);
    expect(handler.mock.calls).toHaveLength(0);
  });

  it('honors per-tool autoApprove opt-ins from MCP and plugins', async () => {
    const manager = new PermissionManager({ permissions, mode: 'default' });
    const decision = await manager.check(request({
      toolName: 'mcp__docs__search',
      category: 'other',
      autoApprove: true,
    }));

    expect(decision.allowed).toBe(true);
    expect(decision.reason).toMatch(/server configuration/);
  });

  it('denies immediately when the signal is already aborted', async () => {
    const handler = handlerReturning('approve');
    const manager = new PermissionManager({ permissions, mode: 'default', handler });
    const controller = new AbortController();
    controller.abort();

    const decision = await manager.check(
      request({ toolName: 'write_file', category: 'write' }),
      controller.signal,
    );

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/aborted/i);
    expect(handler.mock.calls).toHaveLength(0);
  });

  it('returns low/medium/high risk for the UI', () => {
    expect(categoryRisk('read')).toBe('low');
    expect(categoryRisk('write')).toBe('medium');
    expect(categoryRisk('execute')).toBe('high');
    expect(categoryRisk('other')).toBe('medium');
  });
});
