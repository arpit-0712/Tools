import { describe, expect, it } from 'vitest';
import { normalizeShellCommand } from '../src/utils/shell.js';
import { configSchema, type ConfigInput } from '../src/config/schema.js';
import { DEFAULT_CONFIG } from '../src/config/defaults.js';
import { PermissionManager, categoryRisk, type ApprovalRequest } from '../src/tools/permissions.js';

const config = configSchema.parse(DEFAULT_CONFIG as ConfigInput);
const permissions = config.permissions;

function bashRequest(command: string): ApprovalRequest {
  return {
    id: 'call-1',
    toolName: 'bash',
    category: 'execute',
    risk: categoryRisk('execute'),
    summary: command,
    reason: 'unit test',
    input: { command },
  };
}

describe('normalizeShellCommand', () => {
  it('removes backslash-newline continuations', () => {
    expect(normalizeShellCommand('rm \\\n -rf /')).toBe('rm -rf /');
    expect(normalizeShellCommand('rm \\\r\n -rf /')).toBe('rm -rf /');
    expect(normalizeShellCommand('rm \\\r -rf /')).toBe('rm -rf /');
  });

  it('collapses repeated whitespace', () => {
    expect(normalizeShellCommand('  sudo\t  ls   -la ')).toBe('sudo ls -la');
  });
});

describe('blocklist bypass resistance', () => {
  it('blocks a command split across lines in every permission mode', async () => {
    for (const mode of ['default', 'acceptEdits', 'plan', 'bypass'] as const) {
      const manager = new PermissionManager({ permissions, mode });
      const decision = await manager.check(bashRequest('rm \\\n -rf /'));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/blockedBashPatterns/);
    }
  });

  it('still allows harmless commands containing a continuation', async () => {
    const manager = new PermissionManager({ permissions, mode: 'bypass' });
    const decision = await manager.check(bashRequest('echo \\\n hello'));
    expect(decision.allowed).toBe(true);
  });
});
