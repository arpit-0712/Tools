import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getConfigPaths,
  loadConfig,
  renderDefaultConfig,
  writeDefaultConfig,
} from '../src/config/loader.js';
import { ConfigError } from '../src/utils/errors.js';

const created: string[] = [];

async function tempWorkspace(): Promise<{ root: string; home: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openagent-config-'));
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  created.push(root);
  return { root: path.join(root, 'workspace'), home };
}

afterEach(async () => {
  await Promise.all(created.splice(0).map(async (directory) => await rm(directory, { recursive: true, force: true })));
});

describe('configuration loading', () => {
  it('loads built-in defaults without any config files', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(root, { recursive: true });

    const loaded = await loadConfig({ cwd: root, homeDir: home, env: {} });

    expect(loaded.profile.name).toBe('default');
    expect(loaded.profile.providerId).toBe('anthropic');
    expect(loaded.profile.model).toBe('claude-sonnet-4-5');
    expect(loaded.profile.permissionMode).toBe('default');
    expect(loaded.sources).toEqual([]);
    expect(loaded.workspace).toBe(path.resolve(root));
    expect(loaded.config.agent.maxSteps).toBe(25);
  });

  it('merges global, project, root, and CLI layers in order', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(root, { recursive: true });
    await mkdir(path.join(home, '.openagent'), { recursive: true });
    await mkdir(path.join(root, '.openagent'), { recursive: true });

    await writeFile(
      path.join(home, '.openagent', 'config.yaml'),
      'agent:\n  maxSteps: 7\n',
      'utf8',
    );
    await writeFile(
      path.join(root, '.openagent', 'config.yaml'),
      'agent:\n  maxSteps: 11\n',
      'utf8',
    );
    await writeFile(path.join(root, '.openagent.yaml'), 'agent:\n  maxSteps: 13\n', 'utf8');

    const project = await loadConfig({ cwd: root, homeDir: home, env: {} });
    expect(project.config.agent.maxSteps).toBe(13);
    expect(project.sources).toHaveLength(3);

    const withCli = await loadConfig({
      cwd: root,
      homeDir: home,
      env: {},
      cli: { maxSteps: 21, permissionMode: 'plan' },
    });
    expect(withCli.config.agent.maxSteps).toBe(13);
    expect(withCli.profile.maxSteps).toBe(21);
    expect(withCli.profile.permissionMode).toBe('plan');
  });

  it('uses an explicit config instead of project layers but keeps global settings', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(path.join(home, '.openagent'), { recursive: true });
    await mkdir(root, { recursive: true });

    await writeFile(path.join(home, '.openagent', 'config.yaml'), 'agent:\n  maxSteps: 9\n', 'utf8');
    await writeFile(path.join(root, '.openagent.yaml'), 'agent:\n  maxSteps: 99\n', 'utf8');
    const explicit = path.join(root, 'custom.yaml');
    await writeFile(explicit, 'agent:\n  maxSteps: 4\n', 'utf8');

    const loaded = await loadConfig({ cwd: root, homeDir: home, env: {}, configPath: explicit });

    expect(loaded.config.agent.maxSteps).toBe(4);
    expect(loaded.sources).toContain(path.join(home, '.openagent', 'config.yaml'));
    expect(loaded.sources).toContain(explicit);
    expect(loaded.sources.some((source) => source.endsWith('.openagent.yaml'))).toBe(false);
  });

  it('expands environment placeholders and rejects missing variables', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(root, { recursive: true });
    await writeFile(
      path.join(root, '.openagent.yaml'),
      'prompts:\n  append: "Project: ${OPENAGENT_TEST_PROMPT}"\n',
      'utf8',
    );

    const loaded = await loadConfig({
      cwd: root,
      homeDir: home,
      env: { OPENAGENT_TEST_PROMPT: 'write tests first' },
    });
    expect(loaded.config.prompts.append).toBe('Project: write tests first');

    await expect(loadConfig({ cwd: root, homeDir: home, env: {} })).rejects.toThrow(ConfigError);
  });

  it('rejects unknown keys and invalid values', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(root, { recursive: true });

    await writeFile(path.join(root, '.openagent.yaml'), 'agent:\n  unknownKnob: true\n', 'utf8');
    await expect(loadConfig({ cwd: root, homeDir: home, env: {} })).rejects.toThrow(ConfigError);

    await writeFile(path.join(root, '.openagent.yaml'), 'agent:\n  maxSteps: 0\n', 'utf8');
    await expect(loadConfig({ cwd: root, homeDir: home, env: {} })).rejects.toThrow(ConfigError);
  });

  it('reports the config paths used for discovery', async () => {
    const { root, home } = await tempWorkspace();
    await mkdir(root, { recursive: true });
    const paths = getConfigPaths({ cwd: root, homeDir: home, env: {} });

    expect(paths.global).toBe(path.join(home, '.openagent', 'config.yaml'));
    expect(paths.projectNested).toBe(path.join(root, '.openagent', 'config.yaml'));
    expect(paths.projectRoot).toBe(path.join(root, '.openagent.yaml'));
    expect(paths.explicit).toBeUndefined();
  });

  it('writes a complete reference config and refuses to clobber it', async () => {
    const { root } = await tempWorkspace();
    await mkdir(root, { recursive: true });
    const target = path.join(root, '.openagent.yaml');

    await writeDefaultConfig(target);
    const written = await readFile(target, 'utf8');
    expect(written).toBe(renderDefaultConfig());
    expect(written).toContain('mcpServers');
    expect(written).toContain('permissions');

    await expect(writeDefaultConfig(target)).rejects.toThrow(ConfigError);
    await writeDefaultConfig(target, true);
    expect((await stat(target)).isFile()).toBe(true);

    const reloaded = await loadConfig({ cwd: root, homeDir: path.join(root, 'home'), env: {} });
    expect(reloaded.config.defaultProfile).toBe('default');
  });
});
