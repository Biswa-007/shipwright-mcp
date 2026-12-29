#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)$/;

const SECRET_SCAN_PATTERNS = [
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  /\b(sbp_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{16,})\b/,
  /\b(vcp_[A-Za-z0-9]{20,}|vca_[A-Za-z0-9]{20,})\b/,
  /\b(sk_(?:live|test)_[A-Za-z0-9]{16,})\b/,
  /\b(npm_[A-Za-z0-9]{20,})\b/
];

export function parseSemver(version) {
  const match = SEMVER_REGEX.exec(String(version).trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) {
      return pa[i] - pb[i];
    }
  }
  return 0;
}

export function parseReleaseArgs(argv) {
  let version = null;
  let dryRun = false;
  let nonInteractive = false;
  let yes = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--version') {
      version = argv[i + 1] ?? null;
      i += 1;
    } else if (token.startsWith('--version=')) {
      version = token.slice('--version='.length);
    } else if (token === '--dry-run') {
      dryRun = true;
    } else if (token === '--non-interactive') {
      nonInteractive = true;
    } else if (token === '--yes' || token === '-y') {
      yes = true;
    } else if (token === '--help' || token === '-h') {
      return { help: true, version: null, dryRun, nonInteractive, yes };
    } else {
      throw new Error(`Unknown option "${token}". Usage: npm run release -- --version <X.Y.Z> [--dry-run] [--non-interactive --yes]`);
    }
  }

  return { help: false, version, dryRun, nonInteractive, yes };
}

export function hasChangelogEntryOrUnreleased(changelogText, targetVersion) {
  const escaped = targetVersion.replace(/\./g, '\\.');
  const versionHeader = new RegExp(`^## \\[${escaped}\\].*$`, 'm');
  if (versionHeader.test(changelogText)) {
    return { ok: true, mode: 'existing_version' };
  }
  const unreleasedHeader = /^## \[Unreleased\].*$/m.exec(changelogText);
  if (unreleasedHeader) {
    const after = changelogText.slice(unreleasedHeader.index + unreleasedHeader[0].length);
    const nextIdx = after.search(/^## \[/m);
    const body = (nextIdx >= 0 ? after.slice(0, nextIdx) : after).trim();
    if (body.length > 0) {
      return { ok: true, mode: 'promote_unreleased' };
    }
    return { ok: false, mode: 'empty_unreleased', reason: 'CHANGELOG.md [Unreleased] section is empty.' };
  }
  return {
    ok: false,
    mode: 'missing',
    reason: `CHANGELOG.md has neither "## [${targetVersion}]" nor a populated "## [Unreleased]" section.`
  };
}

export function applyVersionUpdatesToText(relativePath, content, oldVersion, newVersion, releaseDate) {
  if (relativePath === 'package.json') {
    const pkg = JSON.parse(content);
    pkg.version = newVersion;
    return `${JSON.stringify(pkg, null, 2)}\n`;
  }
  if (relativePath === 'package-lock.json') {
    const lock = JSON.parse(content);
    lock.version = newVersion;
    if (lock.packages && lock.packages['']) {
      lock.packages[''].version = newVersion;
    }
    return `${JSON.stringify(lock, null, 2)}\n`;
  }
  if (relativePath === 'src/server/create-server.ts') {
    return content.replace(
      /export const SHIPWRIGHT_VERSION = '[^']+';/,
      `export const SHIPWRIGHT_VERSION = '${newVersion}';`
    );
  }
  if (relativePath === 'src/providers/notification-providers.ts') {
    return content.replace(
      /const USER_AGENT = 'shipwright-mcp\/[^']+';/,
      `const USER_AGENT = 'shipwright-mcp/${newVersion}';`
    );
  }
  if (relativePath === 'CHANGELOG.md') {
    const escaped = newVersion.replace(/\./g, '\\.');
    if (new RegExp(`^## \\[${escaped}\\]`, 'm').test(content)) {
      return content;
    }
    return content.replace(
      /^## \[Unreleased\].*$/m,
      `## [${newVersion}] — ${releaseDate}`
    );
  }
  if (relativePath === 'README.md') {
    return content
      .replace(`(\`shipwright-mcp@${oldVersion}\`)`, `(\`shipwright-mcp@${newVersion}\`)`)
      .replace(`## Key Capabilities (v${oldVersion})`, `## Key Capabilities (v${newVersion})`);
  }
  // Only update document title line headers (never rewrite historical entries).
  return content.replace(new RegExp(`^(# .+?)\\(\`v${oldVersion.replace(/\./g, '\\.')}\`\\)`, 'm'), `$1(\`v${newVersion}\`)`);
}

const VERSION_TARGET_FILES = [
  'package.json',
  'package-lock.json',
  'src/server/create-server.ts',
  'src/providers/notification-providers.ts',
  'README.md',
  'CHANGELOG.md',
  'docs/ARCHITECTURE.md',
  'docs/SECURITY.md',
  'docs/CONFIGURATION.md',
  'docs/PROVIDERS.md'
];

async function defaultRunCommand(cmd, args, cwd) {
  try {
    const { stdout: out, stderr: err } = await execFileAsync(cmd, args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });
    return { exitCode: 0, stdout: out, stderr: err };
  } catch (error) {
    return {
      exitCode: typeof error.code === 'number' ? error.code : 1,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr: typeof error.stderr === 'string' ? error.stderr : (error.message ?? String(error))
    };
  }
}

export async function runReleasePreflight(options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const targetVersion = options.targetVersion;
  const runCmd = options.runCommand ?? defaultRunCommand;
  const checks = [];
  const pushCheck = (id, status, message) => checks.push({ id, status, message });

  if (!parseSemver(targetVersion)) {
    pushCheck('version.semver', 'fail', `Version "${targetVersion}" is not valid stable semver (X.Y.Z).`);
    return { ok: false, checks, plannedFiles: [], currentVersion: null, headSha: null, tagName: `v${targetVersion}` };
  }
  pushCheck('version.semver', 'pass', `Target version ${targetVersion} is valid semver.`);

  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  const currentVersion = pkg.version;

  // Package metadata consistency.
  const metaIssues = [];
  if (!pkg.name) metaIssues.push('missing name');
  if (!pkg.bin?.['shipwright-mcp']) metaIssues.push('missing bin.shipwright-mcp');
  if (!pkg.license) metaIssues.push('missing license');
  if (!pkg.repository?.url) metaIssues.push('missing repository.url');
  if (!pkg.engines?.node) metaIssues.push('missing engines.node');
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) metaIssues.push('missing files allowlist');
  if (metaIssues.length > 0) {
    pushCheck('package.metadata', 'fail', `package.json metadata issues: ${metaIssues.join(', ')}`);
  } else {
    pushCheck('package.metadata', 'pass', `package.json metadata valid (${pkg.name}@${currentVersion}).`);
  }

  // Node & npm compatibility (unflagged node:sqlite + Vitest 5 + OIDC trusted publishing require >=22.14.0).
  const nodeParts = process.versions.node.split('.').map(Number);
  const nodeOk = nodeParts[0] > 22 || (nodeParts[0] === 22 && nodeParts[1] >= 14);
  const npmVerRes = await runCmd('npm', ['--version'], repoRoot);
  const npmVerStr = npmVerRes.exitCode === 0 ? npmVerRes.stdout.trim() : 'unknown';
  const npmParts = npmVerStr.split('.').map(Number);
  const npmOidc = npmParts.length >= 3 && (npmParts[0] > 11 || (npmParts[0] === 11 && (npmParts[1] > 5 || (npmParts[1] === 5 && npmParts[2] >= 1))));
  if (!nodeOk) {
    pushCheck('runtime.versions', 'fail', `Node ${process.versions.node} is below >=22.14.0.`);
  } else if (!npmOidc) {
    pushCheck('runtime.versions', 'warn', `Node ${process.versions.node} meets >=22.14.0; npm ${npmVerStr} is below >=11.5.1 required for OIDC trusted publishing.`);
  } else {
    pushCheck('runtime.versions', 'pass', `Node ${process.versions.node} / npm ${npmVerStr} support runtime and OIDC trusted publishing.`);
  }

  // Git branch, cleanliness, HEAD, and remote sync.
  const branchRes = await runCmd('git', ['branch', '--show-current'], repoRoot);
  const currentBranch = branchRes.stdout.trim();
  if (branchRes.exitCode !== 0 || currentBranch !== 'main') {
    pushCheck('git.branch', 'fail', `Current branch is "${currentBranch || 'detached'}" (expected "main").`);
  } else {
    pushCheck('git.branch', 'pass', 'Current branch is main.');
  }

  const statusRes = await runCmd('git', ['status', '--porcelain'], repoRoot);
  if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
    pushCheck('git.clean', 'fail', 'Working tree is not clean.');
  } else {
    pushCheck('git.clean', 'pass', 'Working tree is clean.');
  }

  const headRes = await runCmd('git', ['rev-parse', 'HEAD'], repoRoot);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : null;

  const remoteOriginRes = await runCmd('git', ['remote', 'get-url', 'origin'], repoRoot);
  if (remoteOriginRes.exitCode === 0 && remoteOriginRes.stdout.trim()) {
    const fetchRes = await runCmd('git', ['-c', 'credential.helper=!gh auth git-credential', 'fetch', 'origin', '--tags'], repoRoot);
    if (fetchRes.exitCode !== 0) {
      pushCheck('git.fetch', 'warn', 'Unable to fetch origin; remote parity unverified.');
    } else {
      const originMainRes = await runCmd('git', ['rev-parse', 'origin/main'], repoRoot);
      const originMainSha = originMainRes.exitCode === 0 ? originMainRes.stdout.trim() : null;
      if (headSha && originMainSha && headSha !== originMainSha) {
        pushCheck('git.remote_sync', 'fail', `Local HEAD (${headSha.slice(0, 7)}) differs from origin/main (${originMainSha.slice(0, 7)}).`);
      } else if (headSha && originMainSha) {
        pushCheck('git.remote_sync', 'pass', `Local HEAD matches origin/main (${headSha.slice(0, 7)}).`);
      } else {
        pushCheck('git.remote_sync', 'warn', 'origin/main ref not found.');
      }
    }
  } else {
    pushCheck('git.remote_sync', 'warn', 'No origin remote configured.');
  }

  // GitHub default branch check.
  const ghRepoRes = await runCmd('gh', ['repo', 'view', '--json', 'defaultBranchRef,visibility'], repoRoot);
  if (ghRepoRes.exitCode === 0) {
    try {
      const info = JSON.parse(ghRepoRes.stdout);
      const defaultBranch = info.defaultBranchRef?.name;
      if (defaultBranch === 'main') {
        pushCheck('github.default_branch', 'pass', `GitHub default branch is main (${info.visibility ?? 'unknown'}).`);
      } else {
        pushCheck('github.default_branch', 'fail', `GitHub default branch is "${defaultBranch}" (expected "main").`);
      }
    } catch {
      pushCheck('github.default_branch', 'warn', 'Could not parse GitHub repository metadata.');
    }
  } else {
    pushCheck('github.default_branch', 'warn', 'GitHub default branch check skipped (gh unavailable or unauthenticated).');
  }

  // Version monotonicity against package.json and existing tags.
  const cmpPkg = compareSemver(targetVersion, currentVersion);
  if (cmpPkg === null || cmpPkg <= 0) {
    pushCheck('version.greater_than_package', 'fail', `Target version ${targetVersion} must be greater than current package.json version ${currentVersion}.`);
  } else {
    pushCheck('version.greater_than_package', 'pass', `Target version ${targetVersion} > current package.json ${currentVersion}.`);
  }

  const tagsRes = await runCmd('git', ['tag', '-l', 'v*'], repoRoot);
  const existingTags = tagsRes.exitCode === 0
    ? tagsRes.stdout.split(/\r?\n/).map((t) => t.trim()).filter(Boolean)
    : [];
  const tagName = `v${targetVersion}`;
  if (existingTags.includes(tagName)) {
    pushCheck('git.tag_conflict', 'fail', `Tag ${tagName} already exists locally.`);
  } else {
    const stableTags = existingTags
      .map((t) => t.replace(/^v/, ''))
      .filter((v) => parseSemver(v) !== null)
      .sort((a, b) => compareSemver(b, a) ?? 0);
    const latestTag = stableTags[0];
    if (latestTag && (compareSemver(targetVersion, latestTag) ?? -1) <= 0) {
      pushCheck('git.tag_conflict', 'fail', `Target version ${targetVersion} is not greater than latest release tag v${latestTag}.`);
    } else {
      pushCheck('git.tag_conflict', 'pass', latestTag ? `No conflict; ${targetVersion} > latest tag v${latestTag}.` : `No conflict; tag ${tagName} does not exist.`);
    }
  }

  // Remote tag check.
  if (remoteOriginRes.exitCode === 0) {
    const lsRemoteRes = await runCmd('git', ['-c', 'credential.helper=!gh auth git-credential', 'ls-remote', '--tags', 'origin', `refs/tags/${tagName}`], repoRoot);
    if (lsRemoteRes.exitCode === 0 && lsRemoteRes.stdout.trim().length > 0) {
      pushCheck('git.remote_tag_conflict', 'fail', `Tag ${tagName} already exists on origin.`);
    } else if (lsRemoteRes.exitCode === 0) {
      pushCheck('git.remote_tag_conflict', 'pass', `Remote tag ${tagName} does not exist.`);
    } else {
      pushCheck('git.remote_tag_conflict', 'warn', `Could not verify remote tag ${tagName}.`);
    }
  }

  // npm registry conflict & trusted publishing readiness check.
  const npmViewRes = await runCmd('npm', ['view', `${pkg.name}@${targetVersion}`, 'version'], repoRoot);
  if (npmViewRes.exitCode === 0 && npmViewRes.stdout.trim() === targetVersion) {
    pushCheck('npm.version_conflict', 'fail', `${pkg.name}@${targetVersion} is already published on npm.`);
  } else if (/E404|404 Not Found/i.test(`${npmViewRes.stdout}\n${npmViewRes.stderr}`)) {
    pushCheck('npm.version_conflict', 'pass', `${pkg.name}@${targetVersion} is not published on npm (404).`);
  } else {
    pushCheck('npm.version_conflict', 'warn', 'npm registry version check could not be verified (offline or registry error).');
  }

  const npmTrustRes = await runCmd('npm', ['trust', 'list', pkg.name], repoRoot);
  if (npmTrustRes.exitCode === 0 && npmTrustRes.stdout.includes('publish.yml')) {
    pushCheck('npm.trusted_publishing', 'pass', 'npm Trusted Publishing relationship references publish.yml.');
  } else {
    pushCheck('npm.trusted_publishing', 'warn', 'npm Trusted Publishing not yet confirmed (requires initial bootstrap + `npm trust github`).');
  }

  // CHANGELOG readiness.
  try {
    const changelog = await fs.readFile(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
    const clCheck = hasChangelogEntryOrUnreleased(changelog, targetVersion);
    if (clCheck.ok) {
      pushCheck('changelog.entry', 'pass', clCheck.mode === 'existing_version' ? `CHANGELOG.md has ## [${targetVersion}].` : `CHANGELOG.md has populated ## [Unreleased] ready to promote to [${targetVersion}].`);
    } else {
      pushCheck('changelog.entry', 'fail', clCheck.reason);
    }
  } catch {
    pushCheck('changelog.entry', 'fail', 'CHANGELOG.md could not be read.');
  }

  const plannedFiles = [];
  for (const rel of VERSION_TARGET_FILES) {
    try {
      await fs.access(path.join(repoRoot, rel));
      plannedFiles.push(rel);
    } catch {
      // Optional docs may be absent in minimal test fixtures.
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks, plannedFiles, currentVersion, headSha, tagName };
}

async function scanDiffForSecrets(repoRoot, runCmd) {
  const diffRes = await runCmd('git', ['diff', '--unified=0'], repoRoot);
  if (diffRes.exitCode !== 0) {
    return { ok: false, message: 'Failed to inspect git diff for secrets.' };
  }
  const addedLines = diffRes.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'));
  for (const line of addedLines) {
    if (SECRET_SCAN_PATTERNS.some((re) => re.test(line))) {
      return { ok: false, message: 'Potential credential pattern detected in staged/modified release diff.' };
    }
  }
  return { ok: true, message: 'No credential patterns detected in release diff.' };
}

function formatPreflightReport(preflight, targetVersion, dryRun) {
  const lines = [];
  lines.push(`Shipwright Release Orchestrator — v${targetVersion}${dryRun ? ' (DRY RUN)' : ''}`);
  lines.push('');
  for (const check of preflight.checks) {
    const badge = check.status === 'pass' ? '[PASS]' : check.status === 'warn' ? '[WARN]' : '[FAIL]';
    lines.push(`${badge} ${check.id.padEnd(28)} ${check.message}`);
  }
  lines.push('');
  lines.push('Planned version-updated files:');
  for (const file of preflight.plannedFiles) {
    lines.push(`  - ${file}`);
  }
  lines.push('');
  lines.push('Release execution plan:');
  lines.push(`  1. Update version references (${preflight.currentVersion ?? '?'} -> ${targetVersion})`);
  lines.push('  2. Run typecheck, build, schema:check, test, npm pack --dry-run, test:package, and diff secret scan');
  lines.push(`  3. Commit: chore(release): v${targetVersion}`);
  lines.push(`  4. Create annotated tag: ${preflight.tagName}`);
  lines.push(`  5. Push main and refs/tags/${preflight.tagName} (no force-push)`);
  lines.push('  6. GitHub Actions CI, GitHub Release (release.yml), and npm OIDC publish (publish.yml) run automatically');
  return `${lines.join('\n')}\n`;
}

export async function runReleaseWorkflow(options) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const targetVersion = options.targetVersion;
  const dryRun = Boolean(options.dryRun);
  const nonInteractive = Boolean(options.nonInteractive);
  const yes = Boolean(options.yes);
  const runCmd = options.runCommand ?? defaultRunCommand;
  const write = options.write ?? ((text) => stdout.write(text));

  if (nonInteractive && !yes && !dryRun) {
    throw new Error('Non-interactive release execution requires explicit --yes confirmation.');
  }

  const preflight = await runReleasePreflight({ repoRoot, targetVersion, runCommand: runCmd });
  write(formatPreflightReport(preflight, targetVersion, dryRun));

  if (dryRun) {
    write(preflight.ok ? 'DRY RUN COMPLETE: All mandatory preflight checks passed. No files or Git state modified.\n' : 'DRY RUN BLOCKED: Resolve [FAIL] items before running a real release. No files or Git state modified.\n');
    return { ok: preflight.ok, dryRun: true, failedStage: preflight.ok ? null : 'preflight', preflight };
  }

  if (!preflight.ok) {
    return { ok: false, dryRun: false, failedStage: 'preflight', preflight };
  }

  if (!nonInteractive) {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await rl.question(`Proceed to release v${targetVersion} from ${preflight.headSha?.slice(0, 7) ?? 'HEAD'}? [y/N]: `)).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        write('Release cancelled by user. No files or Git state modified.\n');
        return { ok: false, dryRun: false, failedStage: 'confirmation', preflight };
      }
    } finally {
      rl.close();
    }
  }

  const releaseDate = new Date().toISOString().slice(0, 10);
  const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), `shipwright-release-backup-${targetVersion}-`));

  try {
    for (const rel of preflight.plannedFiles) {
      const absPath = path.join(repoRoot, rel);
      const original = await fs.readFile(absPath, 'utf8');
      const backupFile = path.join(backupDir, rel);
      await fs.mkdir(path.dirname(backupFile), { recursive: true });
      await fs.writeFile(backupFile, original, 'utf8');
      const updated = applyVersionUpdatesToText(rel, original, preflight.currentVersion, targetVersion, releaseDate);
      if (updated !== original) {
        await fs.writeFile(absPath, updated, 'utf8');
      }
    }
  } catch (error) {
    write(`Failed during version preparation: ${error instanceof Error ? error.message : String(error)}\n`);
    write(`Original file backups preserved at: ${backupDir}\n`);
    return { ok: false, dryRun: false, failedStage: 'version_prepare', backupDir, preflight };
  }

  const gateCommands = options.gateCommands ?? [
    ['typecheck', 'npm', ['run', 'typecheck']],
    ['build', 'npm', ['run', 'build']],
    ['schema:check', 'npm', ['run', 'schema:check']],
    ['test', 'npm', ['test']],
    ['pack:dry-run', 'npm', ['pack', '--dry-run']],
    ['test:package', 'npm', ['run', 'test:package']]
  ];

  for (const [stage, cmd, args] of gateCommands) {
    write(`Running gate: ${stage}...\n`);
    const res = await runCmd(cmd, args, repoRoot);
    if (res.exitCode !== 0) {
      write(`GATE FAILED [${stage}]: ${res.stderr.trim() || res.stdout.trim()}\n`);
      write(`Stopping immediately before commit, tag, or push. Original backups: ${backupDir}\n`);
      return { ok: false, dryRun: false, failedStage: stage, backupDir, preflight };
    }
  }

  const secretCheck = await scanDiffForSecrets(repoRoot, runCmd);
  if (!secretCheck.ok) {
    write(`SECURITY CHECK FAILED: ${secretCheck.message}\n`);
    write(`Original backups preserved at: ${backupDir}\n`);
    return { ok: false, dryRun: false, failedStage: 'secret_scan', backupDir, preflight };
  }

  // Stage, commit, annotate tag, push main and tag (never force-push).
  const addRes = await runCmd('git', ['add', ...preflight.plannedFiles], repoRoot);
  if (addRes.exitCode !== 0) {
    write(`GIT ADD FAILED: ${addRes.stderr.trim() || addRes.stdout.trim()}\nOriginal backups: ${backupDir}\n`);
    return { ok: false, dryRun: false, failedStage: 'git_add', backupDir, preflight };
  }
  const commitRes = await runCmd('git', ['commit', '-m', `chore(release): v${targetVersion}`], repoRoot);
  if (commitRes.exitCode !== 0) {
    write(`GIT COMMIT FAILED: ${commitRes.stderr.trim() || commitRes.stdout.trim()}\nOriginal backups: ${backupDir}\n`);
    return { ok: false, dryRun: false, failedStage: 'git_commit', backupDir, preflight };
  }
  const tagRes = await runCmd('git', ['tag', '-a', preflight.tagName, '-m', `Shipwright MCP ${preflight.tagName}`], repoRoot);
  if (tagRes.exitCode !== 0) {
    write(`GIT TAG FAILED: ${tagRes.stderr.trim() || tagRes.stdout.trim()}\nCommit exists locally; inspect git log before retrying.\n`);
    return { ok: false, dryRun: false, failedStage: 'git_tag', backupDir, preflight };
  }
  const pushMainRes = await runCmd('git', ['-c', 'credential.helper=!gh auth git-credential', 'push', 'origin', 'main'], repoRoot);
  if (pushMainRes.exitCode !== 0) {
    write(
      `GIT PUSH MAIN FAILED: ${pushMainRes.stderr.trim() || pushMainRes.stdout.trim()}\n` +
      `Recovery: Local commit and annotated tag ${preflight.tagName} exist. Do not re-run release script or force-push; resolve auth/remote divergence and push main + refs/tags/${preflight.tagName} manually.\n`
    );
    return { ok: false, dryRun: false, failedStage: 'git_push_main', backupDir, preflight };
  }
  const pushTagRes = await runCmd('git', ['-c', 'credential.helper=!gh auth git-credential', 'push', 'origin', `refs/tags/${preflight.tagName}`], repoRoot);
  if (pushTagRes.exitCode !== 0) {
    write(
      `GIT PUSH TAG FAILED: ${pushTagRes.stderr.trim() || pushTagRes.stdout.trim()}\n` +
      `Recovery: main is pushed and local tag ${preflight.tagName} exists. Do not recreate the tag; retry strictly with: git push origin refs/tags/${preflight.tagName}\n`
    );
    return { ok: false, dryRun: false, failedStage: 'git_push_tag', backupDir, preflight };
  }

  await fs.rm(backupDir, { recursive: true, force: true });
  write(`Release ${preflight.tagName} pushed! Monitor GitHub Actions:\n`);
  write(`  gh run list --limit 5\n`);
  write(`  https://github.com/Biswa-007/shipwright-mcp/releases/tag/${preflight.tagName}\n`);
  return { ok: true, dryRun: false, failedStage: null, preflight };
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  (async () => {
    const parsed = parseReleaseArgs(process.argv.slice(2));
    if (parsed.help) {
      stdout.write('Usage: npm run release -- --version <X.Y.Z> [--dry-run] [--non-interactive --yes]\n');
      process.exit(0);
    }
    if (!parsed.version) {
      throw new Error('Missing required flag --version <X.Y.Z>.');
    }
    const result = await runReleaseWorkflow({
      targetVersion: parsed.version,
      dryRun: parsed.dryRun,
      nonInteractive: parsed.nonInteractive,
      yes: parsed.yes
    });
    process.exit(result.ok ? 0 : 1);
  })().catch((error) => {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
