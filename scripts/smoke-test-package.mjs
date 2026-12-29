#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_TARBALL_PATTERNS = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /\.db(?:-(?:wal|shm))?$/i,
  /\.sqlite3?$/i,
  /(?:^|\/)config\.json$/i,
  /(?:^|\/)\.github\//,
  /(?:^|\/)tests\//,
  /(?:^|\/)scripts\//,
  /(?:^|\/)src\//,
  /\.map$/i,
  /(?:^|\/)M1_SECURITY_AUDIT\.md$/i,
  /(?:^|\/)V0_4_RELEASE_READINESS\.md$/i,
  /(?:^|\/)V0_5_ROADMAP\.md$/i,
  /(?:^|\/)PROJECT_CONTEXT\.md$/i,
  /(?:^|\/)docs\/V0\.4_RELEASE_READINESS\.md$/i,
  /(?:^|\/)docs\/SECURITY_AUDIT_V0\.4\.md$/i
];

const EXPECTED_TOOL_COUNT = 60;
const EXPECTED_STATIC_RESOURCES = 1;
const EXPECTED_RESOURCE_TEMPLATES = 6;
const EXPECTED_PROMPT_COUNT = 4;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Package smoke test failed: ${message}`);
  }
}

async function inspectTarballEntries(tarballPath) {
  const { stdout } = await execFileAsync('tar', ['-tzf', tarballPath]);
  const entries = stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package\//, ''))
    .filter(Boolean);

  assert(entries.length > 0, 'Tarball contains no entries.');
  assert(entries.includes('package.json'), 'Tarball is missing package.json.');
  assert(entries.includes('dist/index.js'), 'Tarball is missing dist/index.js.');
  assert(entries.includes('LICENSE'), 'Tarball is missing LICENSE.');
  assert(entries.includes('README.md'), 'Tarball is missing README.md.');

  const forbidden = [];
  for (const entry of entries) {
    if (FORBIDDEN_TARBALL_PATTERNS.some((pattern) => pattern.test(entry))) {
      forbidden.push(entry);
    }
  }
  assert(
    forbidden.length === 0,
    `Tarball contains forbidden internal/sensitive file(s): ${forbidden.join(', ')}`
  );
  return entries;
}

async function runMcpStdioHandshake(binPath, env, expectedVersion) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const pending = new Map();
    const invalidStdoutLines = [];
    let stderrOutput = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error('MCP STDIO handshake timed out after 15s.'));
      }
    }, 15_000);

    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    child.stderr.on('data', (chunk) => {
      stderrOutput += chunk.toString('utf8');
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        invalidStdoutLines.push(line);
        return;
      }
      if (msg && msg.jsonrpc === '2.0' && msg.id !== undefined && pending.has(msg.id)) {
        const resolver = pending.get(msg.id);
        pending.delete(msg.id);
        resolver(msg);
      } else if (!msg || msg.jsonrpc !== '2.0') {
        invalidStdoutLines.push(line);
      }
    });

    const sendRequest = (id, method, params = {}) =>
      new Promise((res) => {
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    const sendNotification = (method, params = {}) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    };

    child.on('error', (err) => finish(err));

    (async () => {
      try {
        const initRes = await sendRequest(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'shipwright-package-smoke', version: '1.0.0' }
        });
        assert(!initRes.error, `initialize error: ${JSON.stringify(initRes.error)}`);
        assert(
          initRes.result?.serverInfo?.name === 'shipwright-mcp',
          `Unexpected serverInfo.name: ${initRes.result?.serverInfo?.name}`
        );
        assert(
          initRes.result?.serverInfo?.version === expectedVersion,
          `Unexpected serverInfo.version: ${initRes.result?.serverInfo?.version} (expected ${expectedVersion})`
        );

        sendNotification('notifications/initialized');

        const toolsRes = await sendRequest(2, 'tools/list');
        assert(!toolsRes.error, `tools/list error: ${JSON.stringify(toolsRes.error)}`);
        const toolsCount = toolsRes.result?.tools?.length ?? 0;
        assert(toolsCount === EXPECTED_TOOL_COUNT, `Expected ${EXPECTED_TOOL_COUNT} tools, got ${toolsCount}`);

        const resourcesRes = await sendRequest(3, 'resources/list');
        assert(!resourcesRes.error, `resources/list error: ${JSON.stringify(resourcesRes.error)}`);
        const staticResourcesCount = resourcesRes.result?.resources?.length ?? 0;
        assert(
          staticResourcesCount === EXPECTED_STATIC_RESOURCES,
          `Expected ${EXPECTED_STATIC_RESOURCES} static resource, got ${staticResourcesCount}`
        );

        const templatesRes = await sendRequest(4, 'resources/templates/list');
        assert(!templatesRes.error, `resources/templates/list error: ${JSON.stringify(templatesRes.error)}`);
        const templatesCount = templatesRes.result?.resourceTemplates?.length ?? 0;
        assert(
          templatesCount === EXPECTED_RESOURCE_TEMPLATES,
          `Expected ${EXPECTED_RESOURCE_TEMPLATES} resource templates, got ${templatesCount}`
        );

        const promptsRes = await sendRequest(5, 'prompts/list');
        assert(!promptsRes.error, `prompts/list error: ${JSON.stringify(promptsRes.error)}`);
        const promptsCount = promptsRes.result?.prompts?.length ?? 0;
        assert(promptsCount === EXPECTED_PROMPT_COUNT, `Expected ${EXPECTED_PROMPT_COUNT} prompts, got ${promptsCount}`);

        assert(
          invalidStdoutLines.length === 0,
          `Non-JSON-RPC output leaked to stdout: ${invalidStdoutLines.slice(0, 3).join(' | ')}`
        );
        assert(stderrOutput.trim().length > 0, 'Expected structured startup logs on stderr.');

        await new Promise((res) => {
          child.once('exit', (code, signal) => {
            assert(code === 0 || signal === 'SIGTERM', `Expected clean shutdown, got code=${code} signal=${signal}`);
            res();
          });
          child.kill('SIGTERM');
        });

        finish(null, {
          toolsCount,
          resourcesCount: staticResourcesCount + templatesCount,
          promptsCount,
          stderrLines: stderrOutput.trim().split(/\r?\n/).length
        });
      } catch (error) {
        child.kill('SIGKILL');
        finish(error);
      }
    })();
  });
}

function parseTarballArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--tarball' && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (token.startsWith('--tarball=')) {
      return path.resolve(token.slice('--tarball='.length));
    }
  }
  return null;
}

async function main() {
  const pkgJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const expectedVersion = pkgJson.version;
  const externalTarball = parseTarballArg(process.argv.slice(2));

  const packDir = externalTarball ? null : await fs.mkdtemp(path.join(os.tmpdir(), 'shipwright-pack-'));
  const consumerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shipwright-consumer-'));

  try {
    // 1. Use provided tarball artifact (e.g., min-runtime CI job) or pack a fresh tarball.
    let tarballPath;
    let filename;
    if (externalTarball) {
      await fs.access(externalTarball);
      tarballPath = externalTarball;
      filename = path.basename(externalTarball);
    } else {
      const { stdout: packOut } = await execFileAsync(
        'npm',
        ['pack', '--json', '--pack-destination', packDir],
        { cwd: REPO_ROOT }
      );
      const packMeta = JSON.parse(packOut);
      filename = Array.isArray(packMeta) ? packMeta[0]?.filename : packMeta?.filename;
      assert(typeof filename === 'string' && filename.endsWith('.tgz'), 'npm pack did not produce a .tgz filename.');
      tarballPath = path.join(packDir, filename);
    }

    // 2. Audit tarball entries strictly.
    const entries = await inspectTarballEntries(tarballPath);

    // 3. Install packed tarball (production dependencies only) into an isolated consumer directory.
    await fs.writeFile(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'shipwright-smoke-consumer', private: true, version: '1.0.0' }, null, 2)
    );
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    await execFileAsync(
      npmBin,
      ['install', '--omit=dev', '--no-audit', '--no-fund', '--silent', tarballPath],
      { cwd: consumerDir }
    );

    const installedBin = path.join(consumerDir, 'node_modules', 'shipwright-mcp', 'dist', 'index.js');
    const binShim = path.join(
      consumerDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'shipwright-mcp.cmd' : 'shipwright-mcp'
    );
    await fs.access(installedBin);
    await fs.access(binShim);

    const isolatedEnv = {
      ...process.env,
      SHIPWRIGHT_CONFIG: path.join(consumerDir, 'config', 'config.json'),
      SHIPWRIGHT_STATE_DIR: path.join(consumerDir, 'state'),
      SHIPWRIGHT_LOG_LEVEL: 'info'
    };

    // 4. Test --version and --help through the installed binary.
    const verRes = await execFileAsync(process.execPath, [installedBin, '--version'], {
      cwd: consumerDir,
      env: isolatedEnv
    });
    assert(
      verRes.stdout.trim() === expectedVersion,
      `--version returned "${verRes.stdout.trim()}", expected "${expectedVersion}"`
    );

    const helpRes = await execFileAsync(process.execPath, [installedBin, '--help'], {
      cwd: consumerDir,
      env: isolatedEnv
    });
    assert(helpRes.stdout.includes('shipwright-mcp setup'), '--help output missing setup command.');
    assert(helpRes.stdout.includes('shipwright-mcp doctor'), '--help output missing doctor command.');

    // 5. Validate a temporary config fixture via CLI.
    const fixtureConfigPath = path.join(consumerDir, 'fixture-config.json');
    await fs.writeFile(fixtureConfigPath, JSON.stringify({ version: 1, projects: [] }, null, 2));
    const valRes = await execFileAsync(
      process.execPath,
      [installedBin, 'config', 'validate', '--config', fixtureConfigPath, '--json'],
      { cwd: consumerDir, env: isolatedEnv }
    );
    const valJson = JSON.parse(valRes.stdout);
    assert(valJson.valid === true, 'config validate did not report valid: true.');

    // 6. Real MCP STDIO handshake against installed package artifact.
    const handshake = await runMcpStdioHandshake(installedBin, {
      ...isolatedEnv,
      SHIPWRIGHT_CONFIG: fixtureConfigPath
    }, expectedVersion);

    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          version: expectedVersion,
          tarball: filename,
          entryCount: entries.length,
          handshake
        },
        null,
        2
      )}\n`
    );
  } finally {
    if (packDir) {
      await fs.rm(packDir, { recursive: true, force: true });
    }
    await fs.rm(consumerDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
