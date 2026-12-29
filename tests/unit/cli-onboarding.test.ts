import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatHelpText,
  parseCliArgs,
  runCli
} from '../../src/cli/main.js';
import {
  buildShipwrightClientSnippet,
  getMcpClientAdapter,
  inspectAllMcpClientConfigs,
  installMcpClientConfig
} from '../../src/cli/mcp-clients.js';
import {
  discoverProject,
  parseGitHubOwnerRepo,
  sanitizeProjectId
} from '../../src/cli/project-discovery.js';
import { evaluateCliDoctorReadiness, runCliDoctor } from '../../src/cli/doctor-command.js';
import { runSetupWizard } from '../../src/cli/setup-wizard.js';
import {
  redactConfigForDisplay,
  removeProjectFromConfig,
  upsertProjectInConfig,
  writeShipwrightConfig
} from '../../src/config/config-writer.js';
import type { ProjectConfig, ShipwrightConfig } from '../../src/config/schema.js';
import { SafeCommandRunner, type CommandRequest, type CommandResult, type CommandRunner } from '../../src/core/command-runner.js';
import { ErrorCodes, ShipwrightError } from '../../src/core/errors.js';
import { SHIPWRIGHT_VERSION } from '../../src/server/create-server.js';
import { ReleaseStore } from '../../src/storage/release-store.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureStream(): { stream: Writable; read: () => string } {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString('utf8');
      cb();
    }
  });
  return { stream, read: () => buf };
}

class MockRunner implements CommandRunner {
  private readonly handler: (req: CommandRequest) => CommandResult | Promise<CommandResult>;
  constructor(handler: (req: CommandRequest) => CommandResult | Promise<CommandResult>) {
    this.handler = handler;
  }
  async run(req: CommandRequest): Promise<CommandResult> {
    return this.handler(req);
  }
}

function okCmd(req: CommandRequest, stdout = ''): CommandResult {
  return {
    executable: req.executable,
    args: [...req.args],
    cwd: req.cwd,
    exitCode: 0,
    signal: null,
    stdout,
    stderr: '',
    durationMs: 2,
    timedOut: false,
    truncatedStdout: false,
    truncatedStderr: false
  };
}

async function initTempGitRepo(baseDir: string, pkgName = 'demo-app'): Promise<string> {
  const repoDir = path.join(baseDir, pkgName);
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: pkgName,
      scripts: {
        typecheck: 'tsc --noEmit',
        test: 'vitest run',
        build: 'tsc'
      }
    })
  );
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['add', 'package.json'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

describe('CLI argument parsing & dispatcher', () => {
  it('parses flags, inline values, and rejects unknown or incomplete options', () => {
    const parsed = parseCliArgs(['setup', '--project=/tmp/a', '--client', 'cursor', '--dry-run', '--json']);
    expect(parsed.positionals).toEqual(['setup']);
    expect(parsed.flags.get('project')).toBe('/tmp/a');
    expect(parsed.flags.get('client')).toBe('cursor');
    expect(parsed.flags.get('dry-run')).toBe(true);
    expect(parsed.flags.get('json')).toBe(true);

    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--client'])).toThrow(/requires a value/);
    expect(() => parseCliArgs(['--json=true'])).toThrow(/does not accept a value/);
  });

  it('handles --help, --version, unknown command, and invalid usage exit codes without stack traces', async () => {
    const out1 = captureStream();
    const err1 = captureStream();
    expect(await runCli(['--version'], { stdout: out1.stream, stderr: err1.stream })).toBe(0);
    expect(out1.read().trim()).toBe(SHIPWRIGHT_VERSION);
    expect(err1.read()).toBe('');

    const out2 = captureStream();
    const err2 = captureStream();
    expect(await runCli(['--help'], { stdout: out2.stream, stderr: err2.stream })).toBe(0);
    expect(out2.read()).toBe(formatHelpText());
    expect(err2.read()).toBe('');

    const out3 = captureStream();
    const err3 = captureStream();
    expect(await runCli(['bogus-cmd'], { stdout: out3.stream, stderr: err3.stream })).toBe(2);
    expect(err3.read()).toContain('Unknown command "bogus-cmd"');
    expect(err3.read()).not.toContain('\n    at ');

    const out4 = captureStream();
    const err4 = captureStream();
    expect(await runCli(['bogus-cmd', '--json'], { stdout: out4.stream, stderr: err4.stream })).toBe(2);
    const jsonErr = JSON.parse(out4.read());
    expect(jsonErr.ok).toBe(false);
    expect(jsonErr.error.code).toBe('INVALID_USAGE');
  });

  it('validates, shows redacted config, adds/lists/removes projects via CLI', async () => {
    const dir = await makeTempDir('sw-cli-cfg-');
    const configPath = path.join(dir, 'config', 'config.json');
    const stateDir = path.join(dir, 'state');
    const repoDir = await initTempGitRepo(dir, 'acme-web');
    const env = { ...process.env, SHIPWRIGHT_CONFIG: configPath, SHIPWRIGHT_STATE_DIR: stateDir };

    // Init creates config & DB.
    const initOut = captureStream();
    const initErr = captureStream();
    await runCli(['init', '--config', configPath, '--json'], { stdout: initOut.stream, stderr: initErr.stream, env });
    const initData = JSON.parse(initOut.read());
    expect(initData.configAction).toBe('created');
    expect(initData.stateDbSchemaVersion).toBe(3);

    // Add project.
    const addOut = captureStream();
    expect(
      await runCli(
        ['project', 'add', repoDir, '--config', configPath, '--production-branch', 'main', '--staging-branch', 'staging', '--json'],
        { stdout: addOut.stream, stderr: captureStream().stream, env }
      )
    ).toBe(0);
    expect(JSON.parse(addOut.read()).action).toBe('added');

    // Validate & show config.
    const valOut = captureStream();
    expect(await runCli(['config', 'validate', '--config', configPath, '--json'], { stdout: valOut.stream, stderr: captureStream().stream, env })).toBe(0);
    expect(JSON.parse(valOut.read()).projectCount).toBe(1);

    const showOut = captureStream();
    expect(await runCli(['config', 'show', '--config', configPath, '--json'], { stdout: showOut.stream, stderr: captureStream().stream, env })).toBe(0);
    expect(JSON.parse(showOut.read()).config.projects[0].id).toBe('acme-web');

    // List projects.
    const listOut = captureStream();
    expect(await runCli(['project', 'list', '--config', configPath, '--json'], { stdout: listOut.stream, stderr: captureStream().stream, env })).toBe(0);
    expect(JSON.parse(listOut.read()).projects).toHaveLength(1);

    // Remove registration only — repoDir and DB remain intact.
    const rmOut = captureStream();
    expect(await runCli(['project', 'remove', 'acme-web', '--config', configPath, '--json'], { stdout: rmOut.stream, stderr: captureStream().stream, env })).toBe(0);
    expect(JSON.parse(rmOut.read()).remainingCount).toBe(0);
    await expect(fs.access(repoDir)).resolves.toBeUndefined();
    await expect(fs.access(path.join(stateDir, 'shipwright.db'))).resolves.toBeUndefined();
  });
});

describe('Config writer safety & permissions', () => {
  it('writes atomically with 0700/0600 permissions, creates backups, stays idempotent, and rejects invalid/secret configs', async () => {
    const dir = await makeTempDir('sw-cfg-writer-');
    const cfgDir = path.join(dir, 'private-cfg');
    const configPath = path.join(cfgDir, 'config.json');
    const repoDir = path.join(dir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });

    const sample: ProjectConfig = {
      id: 'sample-app',
      name: 'Sample App',
      path: repoDir,
      git: {
        remote: 'origin',
        productionBranch: 'main',
        protectedBranches: ['main'],
        allowProtectedPush: false
      },
      checks: []
    };

    const written = await writeShipwrightConfig({ version: 1, projects: [sample] }, { configPath });
    expect(written.created).toBe(true);
    expect(written.backupPath).toBeNull();

    if (process.platform !== 'win32') {
      const dirMode = (await fs.stat(cfgDir)).mode & 0o777;
      const fileMode = (await fs.stat(configPath)).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    }

    // Identical upsert is a no-op with no backup.
    const same = await upsertProjectInConfig(sample, { configPath });
    expect(same.action).toBe('unchanged');
    expect(same.backupPath).toBeNull();

    // Update creates timestamped backup.
    const updated = await upsertProjectInConfig({ ...sample, name: 'Renamed App' }, { configPath });
    expect(updated.action).toBe('updated');
    expect(updated.backupPath).not.toBeNull();
    await expect(fs.access(updated.backupPath!)).resolves.toBeUndefined();

    // Rejects embedded synthetic token pattern constructed dynamically.
    const fakeToken = ['ghp', 'A'.repeat(24)].join('_');
    await expect(
      writeShipwrightConfig(
        {
          version: 1,
          projects: [
            {
              ...sample,
              checks: [{ id: 'bad', executable: 'node', args: [fakeToken], required: true, timeoutMs: 5000 }]
            }
          ]
        },
        { configPath }
      )
    ).rejects.toThrow(/Invalid|embedded secret/i);

    // removeProjectFromConfig throws PROJECT_NOT_FOUND cleanly.
    await expect(removeProjectFromConfig('missing', { configPath })).rejects.toThrow(/not registered/i);

    const display = redactConfigForDisplay(updated.config);
    expect((display.projects as Array<{ name: string }>)[0]?.name).toBe('Renamed App');
  });
});

describe('Project discovery', () => {
  it('discovers Git metadata, strips embedded remote URL creds, detects manifests & checks safely', async () => {
    const dir = await makeTempDir('sw-disc-');
    const repoDir = await initTempGitRepo(dir, 'My Cool App');
    await fs.writeFile(path.join(repoDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    await fs.mkdir(path.join(repoDir, 'supabase', 'migrations'), { recursive: true });
    await execFileAsync(
      'git',
      ['remote', 'add', 'origin', 'https://user:secretpass@github.com/AcmeOrg/my-cool-app.git'],
      { cwd: repoDir }
    );

    const info = await discoverProject(repoDir, new SafeCommandRunner());
    expect(info.isGitRepo).toBe(true);
    expect(info.gitRemoteName).toBe('origin');
    expect(info.gitRemoteUrlRedacted).not.toContain('secretpass');
    expect(info.githubOwner).toBe('AcmeOrg');
    expect(info.githubRepo).toBe('my-cool-app');
    expect(info.isMonorepo).toBe(true);
    expect(info.hasSupabaseDir).toBe(true);
    expect(info.suggestedChecks.map((c) => c.id)).toEqual(['typecheck', 'test', 'build']);
    expect(sanitizeProjectId('@scope/Weird Name!!')).toBe('scope-weird-name');
    expect(parseGitHubOwnerRepo('git@github.com:Biswa-007/shipwright-mcp.git')).toEqual({
      owner: 'Biswa-007',
      repo: 'shipwright-mcp'
    });
  });
});

describe('MCP client auto-configuration adapters', () => {
  it('resolves official paths for all 4 clients across linux/darwin/win32', () => {
    const home = '/home/tester';
    const ctxLinux = { platform: 'linux' as const, homeDir: home, env: {} };
    expect(getMcpClientAdapter('claude-desktop').resolveConfigPath(ctxLinux)).toBe(
      `${home}/.config/Claude/claude_desktop_config.json`
    );
    expect(getMcpClientAdapter('cursor').resolveConfigPath(ctxLinux)).toBe(`${home}/.cursor/mcp.json`);
    expect(getMcpClientAdapter('vscode').resolveConfigPath(ctxLinux)).toBe(`${home}/.config/Code/User/mcp.json`);
    expect(getMcpClientAdapter('windsurf').resolveConfigPath(ctxLinux)).toBe(
      `${home}/.codeium/windsurf/mcp_config.json`
    );

    const ctxMac = { platform: 'darwin' as const, homeDir: '/Users/t', env: {} };
    expect(getMcpClientAdapter('claude-desktop').resolveConfigPath(ctxMac)).toContain('Library/Application Support/Claude');
    expect(getMcpClientAdapter('vscode').resolveConfigPath(ctxMac)).toContain('Library/Application Support/Code/User');

    const ctxWin = { platform: 'win32' as const, homeDir: 'C:\\Users\\t', env: { APPDATA: 'C:\\Users\\t\\AppData\\Roaming' } };
    expect(getMcpClientAdapter('claude-desktop').resolveConfigPath(ctxWin)).toContain('Claude');
    expect(getMcpClientAdapter('windsurf').resolveConfigPath(ctxWin)).toContain('windsurf');
  });

  it('avoids ephemeral _npx cache paths by emitting pinned npx execution', () => {
    const cursor = getMcpClientAdapter('cursor');
    const snippet = buildShipwrightClientSnippet(
      cursor,
      { platform: 'linux', homeDir: '/home/u', env: {} },
      { packageRoot: '/home/u/.npm/_npx/deadbeef/node_modules/shipwright-mcp', version: '0.5.0' }
    );
    expect(snippet.mode).toBe('package');
    expect(snippet.entry.command).toBe('npx');
    expect(snippet.entry.args).toEqual(['-y', 'shipwright-mcp@0.5.0']);
  });

  it('creates, merges, updates with backup, respects dry-run, prevents duplicates, and refuses to corrupt JSONC', async () => {
    const dir = await makeTempDir('sw-client-');
    const ctx = { platform: 'linux' as const, homeDir: dir, env: {} };
    const cursor = getMcpClientAdapter('cursor');
    const cursorPath = cursor.resolveConfigPath(ctx);

    // Dry-run does not create file.
    const dry = await installMcpClientConfig(cursor, ctx, { dryRun: true, mode: 'local', packageRoot: '/opt/sw' });
    expect(dry.action).toBe('dry_run');
    await expect(fs.access(cursorPath)).rejects.toThrow();

    // Seed existing config with another server & custom key.
    await fs.mkdir(path.dirname(cursorPath), { recursive: true });
    await fs.writeFile(
      cursorPath,
      JSON.stringify({
        mcpServers: { existing: { command: 'echo', args: ['hi'] } },
        customKey: true
      }, null, 2)
    );

    const added = await installMcpClientConfig(cursor, ctx, { mode: 'local', packageRoot: '/opt/sw' });
    expect(added.action).toBe('added');
    expect(added.backupPath).not.toBeNull();

    const parsed1 = JSON.parse(await fs.readFile(cursorPath, 'utf8'));
    expect(parsed1.customKey).toBe(true);
    expect(parsed1.mcpServers.existing).toEqual({ command: 'echo', args: ['hi'] });
    expect(Object.keys(parsed1.mcpServers).filter((k) => k === 'shipwright')).toHaveLength(1);

    // Idempotent repeat.
    const repeat = await installMcpClientConfig(cursor, ctx, { mode: 'local', packageRoot: '/opt/sw' });
    expect(repeat.action).toBe('unchanged');
    expect(repeat.backupPath).toBeNull();

    // Update existing shipwright entry creates backup.
    const updated = await installMcpClientConfig(cursor, ctx, { mode: 'package', version: '0.6.0' });
    expect(updated.action).toBe('updated');
    expect(updated.backupPath).not.toBeNull();

    // VS Code uses "servers" + type: "stdio".
    const vscode = getMcpClientAdapter('vscode');
    const vscodeRes = await installMcpClientConfig(vscode, ctx, { mode: 'package', version: '0.5.0' });
    expect(vscodeRes.action).toBe('created');
    const vscodeJson = JSON.parse(await fs.readFile(vscode.resolveConfigPath(ctx), 'utf8'));
    expect(vscodeJson.servers.shipwright.type).toBe('stdio');

    // JSONC file left untouched with ready-to-paste snippet returned.
    const windsurf = getMcpClientAdapter('windsurf');
    const wsPath = windsurf.resolveConfigPath(ctx);
    await fs.mkdir(path.dirname(wsPath), { recursive: true });
    const jsonc = '{\n  // comment\n  "mcpServers": {}\n}\n';
    await fs.writeFile(wsPath, jsonc);
    const wsRes = await installMcpClientConfig(windsurf, ctx, { mode: 'package', version: '0.5.0' });
    expect(wsRes.action).toBe('unsupported_format');
    expect(await fs.readFile(wsPath, 'utf8')).toBe(jsonc);
    expect(wsRes.snippetJson).toContain('"shipwright"');

    const inspections = await inspectAllMcpClientConfigs(ctx, { mode: 'package', version: '0.5.0' });
    expect(inspections.find((i) => i.clientId === 'vscode')?.status).toBe('configured');
    expect(inspections.find((i) => i.clientId === 'windsurf')?.status).toBe('unsupported_format');
  });
});

describe('Setup wizard & CLI doctor', () => {
  it('runs non-interactive setup idempotently, rejects supabase without ref, and reports healthy minimal install', async () => {
    const dir = await makeTempDir('sw-setup-');
    const home = path.join(dir, 'home');
    const configPath = path.join(home, '.config', 'shipwright', 'config.json');
    const stateDir = path.join(home, '.local', 'state', 'shipwright');
    const repoDir = await initTempGitRepo(dir, 'demo-service');
    await fs.mkdir(path.join(home, '.cursor'), { recursive: true });

    const env = { ...process.env, SHIPWRIGHT_CONFIG: configPath, SHIPWRIGHT_STATE_DIR: stateDir };
    const clientCtx = { platform: 'linux' as const, homeDir: home, env };

    const runner = new MockRunner((req) => {
      if (req.executable === 'git' && req.args[0] === '--version') return okCmd(req, 'git version 2.43.0');
      if (req.executable === 'npm' && req.args[0] === '--version') return okCmd(req, '11.19.1');
      if (req.executable === 'git') {
        const sub = req.args.at(-1);
        if (sub === 'HEAD') return okCmd(req, 'main');
        return okCmd(req, '');
      }
      throw new ShipwrightError({ code: ErrorCodes.COMMAND_NOT_FOUND, message: 'missing', recoverable: true });
    });

    // Rejects --enable-supabase without explicit target ref and leaves no stray config file.
    await expect(
      runSetupWizard({
        configPath,
        projectPath: repoDir,
        enableSupabase: true,
        nonInteractive: true,
        env,
        clientCtx,
        runner
      })
    ).rejects.toThrow(/requires at least one explicit target/i);
    await expect(fs.access(configPath)).rejects.toThrow();

    const repoRoot = path.resolve(import.meta.dirname, '..', '..');
    const first = await runSetupWizard({
      configPath,
      projectPath: repoDir,
      productionBranch: 'main',
      client: 'auto',
      mode: 'local',
      packageRoot: repoRoot,
      nonInteractive: true,
      env,
      clientCtx,
      runner
    });
    expect(first.configAction).toBe('created');
    expect(first.registeredProjects).toEqual(['demo-service']);
    expect(first.clientResults).toHaveLength(1);
    expect(first.clientResults[0]?.clientId).toBe('cursor');
    expect(first.stateDbSchemaVersion).toBe(3);
    // Missing optional CLIs (gh, vercel, supabase) must NOT break minimal setup.
    expect(first.doctor.coreReady).toBe(true);
    expect(first.doctor.optionalIssues.length).toBeGreaterThanOrEqual(3);

    // Repeat setup is idempotent.
    const second = await runSetupWizard({
      configPath,
      projectPath: repoDir,
      productionBranch: 'main',
      client: 'cursor',
      mode: 'local',
      packageRoot: repoRoot,
      nonInteractive: true,
      env,
      clientCtx,
      runner
    });
    expect(second.configAction).toBe('unchanged');
    expect(second.clientResults[0]?.action).toBe('unchanged');
    expect(second.backupPath).toBeNull();
  });

  it('doctor distinguishes unused optional CLIs from enabled-but-missing CLIs and checks DB schema', async () => {
    const dir = await makeTempDir('sw-doc-');
    const configPath = path.join(dir, 'config.json');
    const stateDir = path.join(dir, 'state');
    const repoDir = await initTempGitRepo(dir, 'app');
    const store = new ReleaseStore(path.join(stateDir, 'shipwright.db'));
    store.close();

    const baseConfig: ShipwrightConfig = {
      version: 1,
      projects: [
        {
          id: 'app',
          name: 'App',
          path: repoDir,
          git: { remote: 'origin', productionBranch: 'main', protectedBranches: ['main'], allowProtectedPush: false },
          checks: [],
          vercel: { enabled: true, mode: 'git' }
        }
      ]
    };
    await writeShipwrightConfig(baseConfig, { configPath });

    const checks = [
      { id: 'cli.vercel', category: 'cli' as const, label: 'Vercel', status: 'missing' as const, message: 'missing' },
      { id: 'cli.gh', category: 'cli' as const, label: 'GH', status: 'missing' as const, message: 'missing' }
    ];
    // Enabled vercel missing => coreReady false; unused gh missing => optionalIssues.
    const evalWithVercel = evaluateCliDoctorReadiness(checks, baseConfig);
    expect(evalWithVercel.coreReady).toBe(false);
    expect(evalWithVercel.coreIssuesCount).toBe(1);
    expect(evalWithVercel.optionalIssues.map((i) => i.id)).toEqual(['cli.gh']);

    const minimalConfig: ShipwrightConfig = {
      version: 1,
      projects: [{ ...baseConfig.projects[0]!, vercel: { enabled: false, mode: 'git' } }]
    };
    const evalMinimal = evaluateCliDoctorReadiness(checks, minimalConfig);
    expect(evalMinimal.coreReady).toBe(true);
    expect(evalMinimal.optionalIssues).toHaveLength(2);

    const report = await runCliDoctor({
      configPath,
      env: { ...process.env, SHIPWRIGHT_CONFIG: configPath, SHIPWRIGHT_STATE_DIR: stateDir },
      clientCtx: { platform: 'linux', homeDir: dir, env: {} },
      runner: new MockRunner((req) => {
        if (req.executable === 'git' && req.args[0] === '--version') return okCmd(req, 'git version 2.43.0');
        throw new ShipwrightError({ code: ErrorCodes.COMMAND_NOT_FOUND, message: 'missing', recoverable: true });
      })
    });
    expect(report.coreReady).toBe(false);
    expect(report.checks.find((c) => c.id === 'storage.integrity')?.details?.schemaVersion).toBe(3);
  });
});
