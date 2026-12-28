import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRegistry } from '../config/project-registry.js';
import type { ProjectConfig, WorkspaceUnitConfig } from '../config/schema.js';
import { resolveExistingDirectory, resolvePathWithinRoot } from '../core/path-validator.js';
import { isSensitiveFilePath } from '../core/secret-redactor.js';
import type { GitClient } from '../integrations/git/git-client.js';
import type {
  DetectedWorkspaceUnit,
  ImpactConfidence,
  ImpactedWorkspace,
  ProjectChangesReport,
  ProjectImpactReport,
  ProjectStructureReport
} from './monorepo-types.js';

const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'target'
]);

const KNOWN_ROOT_CONFIG_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-workspace.yaml',
  'turbo.json',
  'nx.json',
  'lerna.json',
  'tsconfig.json',
  'tsconfig.base.json',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'vercel.json',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'astro.config.mjs',
  'astro.config.ts',
  'svelte.config.js'
]);

const LOCKFILE_GLOBAL_FILES: ReadonlySet<string> = new Set([
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'package-lock.json'
]);

const ROOT_GLOBAL_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  'turbo.json',
  'nx.json',
  'lerna.json',
  'tsconfig.json',
  'tsconfig.base.json'
]);

const DOCKER_COMPOSE_REGEX = /^(?:docker-)?compose\.(?:[a-z0-9_-]+\.)?ya?ml$/i;

const JS_DEP_STACK_MAP: ReadonlyArray<readonly [string, string]> = [
  ['next', 'nextjs'],
  ['react', 'react'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['astro', 'astro'],
  ['vite', 'vite'],
  ['typescript', 'typescript']
];

const WORKSPACE_MANIFEST_FILES: readonly string[] = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'go.mod',
  'Dockerfile'
];

const MAX_CHANGED_FILES = 500;
const MAX_DISCOVERED_WORKSPACES = 200;
const MAX_MANIFEST_BYTES = 512 * 1024;

interface ParsedPackageJson {
  name: string | null;
  packageManager: string | null;
  workspaces: string[];
  hasWorkspacesField: boolean;
  dependencies: string[];
  buildCommand: string | null;
  testCommand: string | null;
}

interface WorkspaceCandidate {
  path: string;
  source: 'config' | 'workspace_manifest' | 'directory_heuristic';
  config?: WorkspaceUnitConfig;
}

interface InternalWorkspaceInspection {
  unit: DetectedWorkspaceUnit;
  rawPackageName: string | null;
  unparsedManifest: boolean;
}

interface InternalStructureResult {
  report: ProjectStructureReport;
  unparsedWorkspaces: Set<string>;
}

function normalizeRelPath(input: string): string {
  let normalized = input.replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized === '.' ? '' : normalized;
}

function hasIgnoredSegment(relPath: string): boolean {
  return relPath.split('/').some((seg) => IGNORED_DIRS.has(seg));
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === quote && line[i - 1] !== '\\') {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePnpmWorkspaceYaml(content: string): string[] {
  const patterns: string[] = [];
  const lines = content.split(/\r?\n/);
  let inPackages = false;

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (line.trim().length === 0) {
      continue;
    }

    if (!inPackages) {
      const keyMatch = /^packages\s*:(.*)$/.exec(line);
      if (!keyMatch) {
        continue;
      }
      const remainder = (keyMatch[1] ?? '').trim();
      if (remainder.startsWith('[') && remainder.endsWith(']')) {
        const inner = remainder.slice(1, -1);
        for (const item of inner.split(',')) {
          const val = unquoteYamlValue(item);
          if (val.length > 0) {
            patterns.push(val);
          }
        }
        return patterns;
      }
      inPackages = true;
      continue;
    }

    // Exit packages block on next top-level key.
    if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
      break;
    }

    const itemMatch = /^\s*-\s+(.+)$/.exec(line);
    if (itemMatch) {
      const val = unquoteYamlValue(itemMatch[1] ?? '');
      if (val.length > 0) {
        patterns.push(val);
      }
    }
  }

  return patterns;
}

function parsePackageManagerField(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const name = raw.split('@')[0]?.trim().toLowerCase() ?? '';
  if (name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm') {
    return name;
  }
  return null;
}

async function readSafeTextFile(repoRoot: string, relPath: string): Promise<string | null> {
  if (isSensitiveFilePath(relPath)) {
    return null;
  }
  let resolved: { absolutePath: string; relativePath: string };
  try {
    resolved = await resolvePathWithinRoot(repoRoot, relPath);
  } catch {
    return null;
  }
  try {
    const stats = await fs.stat(resolved.absolutePath);
    if (!stats.isFile() || stats.size > MAX_MANIFEST_BYTES) {
      return null;
    }
    return await fs.readFile(resolved.absolutePath, 'utf8');
  } catch {
    return null;
  }
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    const stats = await fs.stat(absPath);
    return stats.isFile();
  } catch {
    return false;
  }
}

function parsePackageJsonContent(raw: string): ParsedPackageJson {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const name = typeof parsed.name === 'string' && parsed.name.trim().length > 0 ? parsed.name.trim() : null;
  const packageManager = parsePackageManagerField(parsed.packageManager);

  const workspaces: string[] = [];
  let hasWorkspacesField = false;
  if (Array.isArray(parsed.workspaces)) {
    const entries = parsed.workspaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    if (entries.length > 0) {
      hasWorkspacesField = true;
      workspaces.push(...entries.map((v) => v.trim()));
    }
  } else if (parsed.workspaces !== null && typeof parsed.workspaces === 'object') {
    const pkgs = (parsed.workspaces as { packages?: unknown }).packages;
    if (Array.isArray(pkgs)) {
      const entries = pkgs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (entries.length > 0) {
        hasWorkspacesField = true;
        workspaces.push(...entries.map((v) => v.trim()));
      }
    }
  }

  const depSet = new Set<string>();
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    const block = parsed[field];
    if (block !== null && typeof block === 'object' && !Array.isArray(block)) {
      for (const depName of Object.keys(block as Record<string, unknown>)) {
        if (depName.trim().length > 0) {
          depSet.add(depName);
        }
      }
    }
  }

  let buildCommand: string | null = null;
  let testCommand: string | null = null;
  const scripts = parsed.scripts;
  if (scripts !== null && typeof scripts === 'object' && !Array.isArray(scripts)) {
    const rec = scripts as Record<string, unknown>;
    if (typeof rec.build === 'string' && rec.build.trim().length > 0) {
      buildCommand = rec.build.trim();
    }
    if (typeof rec.test === 'string' && rec.test.trim().length > 0) {
      testCommand = rec.test.trim();
    }
  }

  return {
    name,
    packageManager,
    workspaces,
    hasWorkspacesField,
    dependencies: Array.from(depSet).sort(),
    buildCommand,
    testCommand
  };
}

function extractDepNameFromRequirement(spec: string): string | null {
  const cleaned = spec.trim();
  if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('-')) {
    return null;
  }
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(cleaned);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function parseRequirementsTxtDeps(content: string): string[] {
  const deps = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const name = extractDepNameFromRequirement(line);
    if (name) {
      deps.add(name);
    }
  }
  return Array.from(deps).sort();
}

function parsePyprojectToml(content: string): { name: string | null; dependencies: string[] } {
  let name: string | null = null;
  const deps = new Set<string>();
  const lines = content.split(/\r?\n/);

  let section = '';
  let inArray = false;

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine).trim();
    if (!line) {
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = (sectionMatch[1] ?? '').trim().toLowerCase();
      inArray = false;
      continue;
    }

    if (inArray) {
      const endIdx = line.indexOf(']');
      const slice = endIdx >= 0 ? line.slice(0, endIdx) : line;
      for (const quoted of slice.matchAll(/["']([^"']+)["']/g)) {
        const dep = extractDepNameFromRequirement(quoted[1] ?? '');
        if (dep) {
          deps.add(dep);
        }
      }
      if (endIdx >= 0) {
        inArray = false;
      }
      continue;
    }

    if (section === 'project' && name === null) {
      const nameMatch = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (nameMatch?.[1]) {
        name = nameMatch[1].trim();
        continue;
      }
    }

    if (section === 'project' || section === 'project.optional-dependencies') {
      const eqIdx = line.indexOf('=');
      if (eqIdx > 0) {
        const key = line.slice(0, eqIdx).trim().toLowerCase();
        const value = line.slice(eqIdx + 1).trim();
        if (
          (section === 'project' && key === 'dependencies') ||
          section === 'project.optional-dependencies'
        ) {
          if (value.startsWith('[')) {
            const endIdx = value.indexOf(']');
            const slice = endIdx >= 0 ? value.slice(1, endIdx) : value.slice(1);
            for (const quoted of slice.matchAll(/["']([^"']+)["']/g)) {
              const dep = extractDepNameFromRequirement(quoted[1] ?? '');
              if (dep) {
                deps.add(dep);
              }
            }
            if (endIdx < 0) {
              inArray = true;
            }
          }
        }
      }
      continue;
    }

    if (
      section === 'tool.poetry.dependencies' ||
      (section.startsWith('tool.poetry.group.') && section.endsWith('.dependencies'))
    ) {
      const keyMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/.exec(line);
      if (keyMatch?.[1]) {
        const dep = keyMatch[1].toLowerCase();
        if (dep !== 'python') {
          deps.add(dep);
        }
      }
    }
  }

  return { name, dependencies: Array.from(deps).sort() };
}

function detectPackageManagerFromRootFiles(
  rootFiles: ReadonlySet<string>,
  rootPkg: ParsedPackageJson | null
): string | null {
  if (rootFiles.has('pnpm-lock.yaml')) return 'pnpm';
  if (rootFiles.has('yarn.lock')) return 'yarn';
  if (rootFiles.has('bun.lock') || rootFiles.has('bun.lockb')) return 'bun';
  if (rootFiles.has('package-lock.json')) return 'npm';
  if (rootPkg?.packageManager) return rootPkg.packageManager;
  if (rootFiles.has('pnpm-workspace.yaml')) return 'pnpm';
  if (rootFiles.has('package.json')) return 'npm';
  if (rootFiles.has('Cargo.toml')) return 'cargo';
  if (rootFiles.has('go.mod')) return 'go';
  return null;
}

function detectWorkspaceKind(
  relPath: string,
  appRoots: readonly string[],
  packageRoots: readonly string[],
  source: 'config' | 'workspace_manifest' | 'directory_heuristic'
): DetectedWorkspaceUnit['kind'] {
  if (appRoots.some((root) => relPath === root || relPath.startsWith(`${root}/`))) {
    return 'app';
  }
  if (packageRoots.some((root) => relPath === root || relPath.startsWith(`${root}/`))) {
    return 'package';
  }
  if (relPath === 'services' || relPath.startsWith('services/')) {
    return 'service';
  }
  return source === 'directory_heuristic' ? 'service' : 'unknown';
}

function matchesNegationPattern(relPath: string, rawPattern: string): boolean {
  const pattern = normalizeRelPath(rawPattern);
  if (!pattern) {
    return false;
  }
  if (relPath === pattern || relPath.startsWith(`${pattern}/`)) {
    return true;
  }
  if (pattern.startsWith('**/') && pattern.endsWith('/**')) {
    const token = pattern.slice(3, -3);
    if (token && !token.includes('/') && !token.includes('*')) {
      return relPath.split('/').includes(token);
    }
  }
  if (pattern.startsWith('**/')) {
    const token = pattern.slice(3);
    if (token && !token.includes('/') && !token.includes('*')) {
      return relPath.split('/').includes(token);
    }
  }
  if (pattern.endsWith('/*')) {
    const dir = pattern.slice(0, -2);
    if (dir && relPath.startsWith(`${dir}/`)) {
      const rest = relPath.slice(dir.length + 1);
      return !rest.includes('/');
    }
  }
  return false;
}

function matchesSharedPath(filePath: string, rawSharedPath: string): boolean {
  const shared = normalizeRelPath(rawSharedPath);
  if (!shared) {
    return false;
  }
  if (shared.endsWith('/*')) {
    const dir = shared.slice(0, -2);
    if (!dir) {
      return false;
    }
    return filePath.startsWith(`${dir}/`);
  }
  return filePath === shared || filePath.startsWith(`${shared}/`);
}

function detectGlobalImpactReason(
  filePath: string,
  sharedPaths: readonly string[]
): string | null {
  if (LOCKFILE_GLOBAL_FILES.has(filePath)) {
    return `Root lockfile changed: ${filePath}`;
  }
  if (ROOT_GLOBAL_FILES.has(filePath)) {
    return `Root configuration/manifest changed: ${filePath}`;
  }
  if (!filePath.includes('/') && DOCKER_COMPOSE_REGEX.test(filePath)) {
    return `Root container orchestration changed: ${filePath}`;
  }
  for (const sharedPath of sharedPaths) {
    if (matchesSharedPath(filePath, sharedPath)) {
      return `Shared path modified: ${filePath} (matches "${sharedPath}")`;
    }
  }
  return null;
}

export class MonorepoService {
  private readonly registry: ProjectRegistry;
  private readonly git: GitClient;

  constructor(deps: { registry: ProjectRegistry; git: GitClient }) {
    this.registry = deps.registry;
    this.git = deps.git;
  }

  public async getProjectStructure(projectId: string): Promise<ProjectStructureReport> {
    const { report } = await this.analyzeStructure(projectId);
    return report;
  }

  public async getProjectChanges(
    projectId: string,
    options?: { baseRef?: string | undefined; includeWorkingTree?: boolean | undefined }
  ): Promise<ProjectChangesReport> {
    const project = this.registry.get(projectId);
    const repoRoot = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    const baseRef = options?.baseRef ?? project.git.productionBranch;
    const includeWorkingTree = options?.includeWorkingTree ?? true;

    const changedRaw = await this.git.getChangedFilesBetween(repoRoot, baseRef, includeWorkingTree);
    const changedFilesDedup = new Map<string, string>();
    for (const entry of changedRaw) {
      const normalized = normalizeRelPath(entry.path);
      if (normalized) {
        changedFilesDedup.set(normalized, entry.status);
      }
    }

    const untrackedRaw = includeWorkingTree ? (await this.git.getStatus(repoRoot)).untracked : [];
    const untrackedSet = new Set<string>();
    for (const rawPath of untrackedRaw) {
      const normalized = normalizeRelPath(rawPath);
      if (normalized && !changedFilesDedup.has(normalized)) {
        untrackedSet.add(normalized);
      }
    }

    const allChanged = Array.from(changedFilesDedup.entries(), ([filePath, status]) => ({
      path: filePath,
      status
    })).sort((a, b) => a.path.localeCompare(b.path));
    const allUntracked = Array.from(untrackedSet).sort((a, b) => a.localeCompare(b));

    const totalChanged = allChanged.length + allUntracked.length;
    const truncated = totalChanged > MAX_CHANGED_FILES;

    const changedFiles = allChanged.slice(0, MAX_CHANGED_FILES);
    const remainingBudget = Math.max(0, MAX_CHANGED_FILES - changedFiles.length);
    const untrackedFiles = allUntracked.slice(0, remainingBudget);

    return {
      projectId,
      baseRef,
      headRef: includeWorkingTree ? 'WORKTREE' : 'HEAD',
      changedFiles,
      untrackedFiles,
      totalChanged,
      truncated
    };
  }

  public async analyzeImpact(
    projectId: string,
    options?: { baseRef?: string | undefined; includeWorkingTree?: boolean | undefined }
  ): Promise<ProjectImpactReport> {
    const project = this.registry.get(projectId);
    const [{ report: structure, unparsedWorkspaces }, changes] = await Promise.all([
      this.analyzeStructure(projectId),
      this.getProjectChanges(projectId, options)
    ]);

    const warnings = [...structure.warnings];
    if (changes.truncated) {
      warnings.push(
        `Changed file list was truncated at ${MAX_CHANGED_FILES} of ${changes.totalChanged} entries; impact analysis may be incomplete.`
      );
    }

    const sharedPaths = project.monorepo?.sharedPaths ?? [];
    const allChangedFiles = Array.from(
      new Set([
        ...changes.changedFiles.map((f) => normalizeRelPath(f.path)),
        ...changes.untrackedFiles.map((p) => normalizeRelPath(p))
      ])
    )
      .filter((p) => p.length > 0)
      .sort((a, b) => a.localeCompare(b));

    const globalReasonSet = new Set<string>();
    const globalFiles: string[] = [];
    const directMatches = new Map<string, string[]>();
    const unknownImpactFiles: string[] = [];

    // Pre-sort workspaces by descending path length for longest-prefix matching.
    const workspacesByPathLen = [...structure.workspaces].sort(
      (a, b) => b.path.length - a.path.length
    );
    const workspaceByName = new Map(structure.workspaces.map((ws) => [ws.name, ws]));

    for (const filePath of allChangedFiles) {
      const globalReason = detectGlobalImpactReason(filePath, sharedPaths);
      if (globalReason !== null) {
        globalReasonSet.add(globalReason);
        globalFiles.push(filePath);
      }

      const matchedWs = workspacesByPathLen.find(
        (ws) => filePath === ws.path || filePath.startsWith(`${ws.path}/`)
      );
      if (matchedWs) {
        const list = directMatches.get(matchedWs.name) ?? [];
        list.push(filePath);
        directMatches.set(matchedWs.name, list);
      } else if (globalReason === null) {
        unknownImpactFiles.push(filePath);
      }
    }

    const globalImpact = globalReasonSet.size > 0;
    const globalImpactReasons = Array.from(globalReasonSet);

    const impactedMap = new Map<string, ImpactedWorkspace>();

    // 1. Direct workspace changes (high confidence).
    for (const [wsName, files] of directMatches.entries()) {
      const ws = workspaceByName.get(wsName);
      if (!ws) continue;
      impactedMap.set(wsName, {
        name: ws.name,
        path: ws.path,
        kind: ws.kind,
        reason: `Direct file change in workspace (${files.length} file${files.length === 1 ? '' : 's'}).`,
        confidence: 'high',
        matchedFiles: [...files]
      });
    }

    // 2. Build reverse internal dependency graph and propagate transitively (medium confidence).
    const reverseDeps = new Map<string, string[]>();
    for (const ws of structure.workspaces) {
      for (const dep of ws.internalDependencies) {
        if (!workspaceByName.has(dep)) continue;
        const list = reverseDeps.get(dep) ?? [];
        list.push(ws.name);
        reverseDeps.set(dep, list);
      }
    }

    for (const [originName, originFiles] of directMatches.entries()) {
      const visited = new Set<string>([originName]);
      const queue: string[] = [originName];

      while (queue.length > 0) {
        const current = queue.shift()!;
        const dependents = reverseDeps.get(current) ?? [];
        for (const depName of dependents) {
          if (visited.has(depName)) {
            continue;
          }
          visited.add(depName);
          queue.push(depName);

          if (impactedMap.has(depName)) {
            continue;
          }
          const ws = workspaceByName.get(depName);
          if (!ws) {
            continue;
          }
          const reason =
            current === originName
              ? `Depends on impacted workspace "${originName}".`
              : `Depends transitively on impacted workspace "${originName}" via "${current}".`;

          impactedMap.set(depName, {
            name: ws.name,
            path: ws.path,
            kind: ws.kind,
            reason,
            confidence: 'medium',
            matchedFiles: [...originFiles],
            viaDependency: current
          });
        }
      }
    }

    // 3. Global root/shared file impact affects all remaining workspaces (low confidence).
    if (globalImpact) {
      for (const ws of structure.workspaces) {
        if (impactedMap.has(ws.name)) {
          continue;
        }
        impactedMap.set(ws.name, {
          name: ws.name,
          path: ws.path,
          kind: ws.kind,
          reason: `Affected by global change: ${globalImpactReasons.join('; ')}.`,
          confidence: 'low',
          matchedFiles: [...globalFiles]
        });
      }
    }

    const impactedWorkspaces = Array.from(impactedMap.values()).sort((a, b) =>
      a.path.localeCompare(b.path)
    );

    const hasUnknownScope = unknownImpactFiles.length > 0 || changes.truncated;
    if (unknownImpactFiles.length > 0) {
      warnings.push(
        `${unknownImpactFiles.length} changed file(s) could not be mapped to a workspace or known global config; refusing to mark other workspaces unaffected.`
      );
    }
    if (unparsedWorkspaces.size > 0 && allChangedFiles.length > 0) {
      warnings.push(
        `Dependency manifests could not be parsed for workspace(s): ${Array.from(unparsedWorkspaces).sort().join(', ')}; refusing to mark them unaffected.`
      );
    }

    const unaffectedWorkspaces =
      hasUnknownScope || globalImpact
        ? []
        : structure.workspaces
            .filter((ws) => !impactedMap.has(ws.name) && !unparsedWorkspaces.has(ws.name))
            .map((ws) => ({ name: ws.name, path: ws.path }))
            .sort((a, b) => a.path.localeCompare(b.path));

    let overallConfidence: ImpactConfidence;
    if (allChangedFiles.length === 0) {
      overallConfidence = 'high';
    } else if (hasUnknownScope || unparsedWorkspaces.size > 0) {
      overallConfidence = 'unknown';
    } else if (globalImpact) {
      overallConfidence = 'low';
    } else if (impactedWorkspaces.some((ws) => ws.confidence === 'medium')) {
      overallConfidence = 'medium';
    } else if (impactedWorkspaces.length > 0) {
      overallConfidence = 'high';
    } else {
      overallConfidence = 'unknown';
    }

    return {
      projectId,
      baseRef: changes.baseRef,
      totalChangedFiles: changes.totalChanged,
      impactedWorkspaces,
      unaffectedWorkspaces,
      globalImpact,
      globalImpactReasons,
      unknownImpactFiles,
      overallConfidence,
      warnings
    };
  }

  private async analyzeStructure(projectId: string): Promise<InternalStructureResult> {
    const project = this.registry.get(projectId);
    const repoRoot = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    const warnings: string[] = [];
    const monorepoTools = new Set<string>();
    const detectedStacks = new Set<string>();
    const topLevelDirectories: string[] = [];
    const rootFiles = new Set<string>();
    const configFiles = new Set<string>();

    const entries = await fs.readdir(repoRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        topLevelDirectories.push(entry.name);
        continue;
      }
      if (entry.isFile()) {
        if (isSensitiveFilePath(entry.name)) {
          continue;
        }
        rootFiles.add(entry.name);
        if (KNOWN_ROOT_CONFIG_FILES.has(entry.name) || DOCKER_COMPOSE_REGEX.test(entry.name)) {
          configFiles.add(entry.name);
        }
      }
    }

    topLevelDirectories.sort((a, b) => a.localeCompare(b));

    // Read root package.json if present.
    let rootPkg: ParsedPackageJson | null = null;
    if (rootFiles.has('package.json')) {
      detectedStacks.add('node');
      const rawPkg = await readSafeTextFile(repoRoot, 'package.json');
      if (rawPkg !== null) {
        try {
          rootPkg = parsePackageJsonContent(rawPkg);
          this.addStacksFromJsDeps(rootPkg.dependencies, detectedStacks);
        } catch {
          warnings.push('Failed to parse root package.json.');
        }
      }
    }

    const packageManager = detectPackageManagerFromRootFiles(rootFiles, rootPkg);
    if (
      packageManager === 'npm' ||
      packageManager === 'pnpm' ||
      packageManager === 'yarn' ||
      packageManager === 'bun'
    ) {
      detectedStacks.add(packageManager);
    }

    // Detect monorepo tooling from root config/manifest files.
    if (rootFiles.has('turbo.json')) {
      monorepoTools.add('turborepo');
      detectedStacks.add('turborepo');
    }
    if (rootFiles.has('nx.json')) {
      monorepoTools.add('nx');
      detectedStacks.add('nx');
    }
    if (rootFiles.has('pnpm-workspace.yaml')) {
      monorepoTools.add('pnpm-workspaces');
    }
    if (rootPkg?.hasWorkspacesField) {
      monorepoTools.add('npm-workspaces');
    }
    if (rootFiles.has('lerna.json')) {
      monorepoTools.add('lerna');
    }

    // Detect remaining root stacks strictly from config/manifest files.
    if (rootFiles.has('tsconfig.json') || rootFiles.has('tsconfig.base.json')) {
      detectedStacks.add('typescript');
    }
    if (rootFiles.has('Cargo.toml')) {
      detectedStacks.add('rust');
    }
    if (rootFiles.has('go.mod')) {
      detectedStacks.add('go');
    }
    if (rootFiles.has('Dockerfile')) {
      detectedStacks.add('docker');
    }
    for (const fileName of rootFiles) {
      if (DOCKER_COMPOSE_REGEX.test(fileName)) {
        detectedStacks.add('docker-compose');
      }
    }
    await this.detectPythonStacks(repoRoot, '', rootFiles, detectedStacks, new Set<string>());

    // Gather workspace glob patterns from pnpm-workspace.yaml and package.json#workspaces.
    const workspacePatterns: string[] = [];
    if (rootFiles.has('pnpm-workspace.yaml')) {
      const yaml = await readSafeTextFile(repoRoot, 'pnpm-workspace.yaml');
      if (yaml !== null) {
        workspacePatterns.push(...parsePnpmWorkspaceYaml(yaml));
      }
    }
    if (rootPkg?.workspaces.length) {
      workspacePatterns.push(...rootPkg.workspaces);
    }

    const negations: string[] = [];
    const positivePatterns: string[] = [];
    for (const raw of workspacePatterns) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('!')) {
        negations.push(trimmed.slice(1));
      } else {
        positivePatterns.push(trimmed);
      }
    }

    const appRoots = (project.monorepo?.appRoots ?? ['apps']).map(normalizeRelPath).filter(Boolean);
    const packageRoots = (project.monorepo?.packageRoots ?? ['packages'])
      .map(normalizeRelPath)
      .filter(Boolean);

    const candidateMap = new Map<string, WorkspaceCandidate>();

    // 1. Expand bounded workspace globs from manifests.
    for (const pattern of positivePatterns) {
      await this.expandWorkspacePattern(
        repoRoot,
        pattern,
        negations,
        candidateMap,
        warnings
      );
    }

    // 2. Bounded heuristic discovery under appRoots, packageRoots, and "services".
    const heuristicRoots = Array.from(new Set([...appRoots, ...packageRoots, 'services']));
    for (const heuristicRoot of heuristicRoots) {
      if (candidateMap.size >= MAX_DISCOVERED_WORKSPACES) {
        break;
      }
      if (!topLevelDirectories.includes(heuristicRoot) && !heuristicRoot.includes('/')) {
        continue;
      }
      if (hasIgnoredSegment(heuristicRoot)) {
        continue;
      }
      await this.discoverHeuristicWorkspaces(
        repoRoot,
        heuristicRoot,
        negations,
        candidateMap
      );
    }

    // 3. Merge explicit project.monorepo.workspaces config (explicit config takes precedence).
    for (const wsConfig of project.monorepo?.workspaces ?? []) {
      const normalized = normalizeRelPath(wsConfig.path);
      if (!normalized) {
        warnings.push(`Ignoring explicit workspace "${wsConfig.name}" with empty path.`);
        continue;
      }
      if (hasIgnoredSegment(normalized)) {
        warnings.push(
          `Ignoring explicit workspace "${wsConfig.name}" at "${normalized}" inside an excluded directory.`
        );
        continue;
      }
      try {
        await resolvePathWithinRoot(repoRoot, normalized);
      } catch {
        warnings.push(
          `Ignoring explicit workspace "${wsConfig.name}" at "${wsConfig.path}": path escapes repository root.`
        );
        continue;
      }
      candidateMap.set(normalized, {
        path: normalized,
        source: 'config',
        config: wsConfig
      });
    }

    // Inspect each workspace candidate (direct manifest files only).
    const inspections: InternalWorkspaceInspection[] = [];
    const unparsedWorkspaces = new Set<string>();
    const sortedCandidates = Array.from(candidateMap.values()).sort((a, b) =>
      a.path.localeCompare(b.path)
    );

    for (const candidate of sortedCandidates) {
      const inspection = await this.inspectWorkspace(
        repoRoot,
        candidate,
        packageManager,
        appRoots,
        packageRoots,
        detectedStacks,
        warnings
      );
      inspections.push(inspection);
      if (inspection.unparsedManifest) {
        unparsedWorkspaces.add(inspection.unit.name);
      }
    }

    // Resolve internal workspace dependencies using canonical name, raw package.json name, and path.
    const aliasToCanonical = new Map<string, string>();
    for (const item of inspections) {
      aliasToCanonical.set(item.unit.name, item.unit.name);
      aliasToCanonical.set(item.unit.path, item.unit.name);
      if (item.rawPackageName) {
        aliasToCanonical.set(item.rawPackageName, item.unit.name);
      }
    }

    for (const item of inspections) {
      const internalDeps = new Set<string>();
      for (const depName of item.unit.dependencies) {
        const target = aliasToCanonical.get(depName);
        if (target && target !== item.unit.name) {
          internalDeps.add(target);
        }
      }

      const candidate = candidateMap.get(item.unit.path);
      if (candidate?.config?.dependsOn.length) {
        for (const explicitDep of candidate.config.dependsOn) {
          const normalizedDep = normalizeRelPath(explicitDep);
          const target = aliasToCanonical.get(explicitDep) ?? aliasToCanonical.get(normalizedDep);
          if (target && target !== item.unit.name) {
            internalDeps.add(target);
          } else if (target !== item.unit.name) {
            internalDeps.add(explicitDep);
            warnings.push(
              `Workspace "${item.unit.name}" declares dependsOn "${explicitDep}", which does not match any known workspace.`
            );
          }
        }
      }

      item.unit.internalDependencies = Array.from(internalDeps).sort((a, b) => a.localeCompare(b));
    }

    const workspaces = inspections
      .map((item) => item.unit)
      .sort((a, b) => a.path.localeCompare(b.path));

    const isMonorepo =
      monorepoTools.size > 0 ||
      workspaces.length > 1 ||
      (project.monorepo?.workspaces.length ?? 0) > 1;

    return {
      report: {
        projectId,
        repoRoot,
        isMonorepo,
        monorepoTools: Array.from(monorepoTools).sort((a, b) => a.localeCompare(b)),
        packageManager,
        detectedStacks: Array.from(detectedStacks).sort((a, b) => a.localeCompare(b)),
        topLevelDirectories,
        configFiles: Array.from(configFiles).sort((a, b) => a.localeCompare(b)),
        workspaces,
        warnings
      },
      unparsedWorkspaces
    };
  }

  private addStacksFromJsDeps(deps: readonly string[], target: Set<string>): void {
    const depSet = new Set(deps);
    for (const [pkgName, stackName] of JS_DEP_STACK_MAP) {
      if (depSet.has(pkgName)) {
        target.add(stackName);
      }
    }
  }

  private async detectPythonStacks(
    repoRoot: string,
    wsRelPath: string,
    fileNames: ReadonlySet<string>,
    stacks: Set<string>,
    deps: Set<string>
  ): Promise<string | null> {
    let projectName: string | null = null;
    const prefix = wsRelPath ? `${wsRelPath}/` : '';

    if (fileNames.has('pyproject.toml')) {
      stacks.add('python');
      const content = await readSafeTextFile(repoRoot, `${prefix}pyproject.toml`);
      if (content !== null) {
        const parsed = parsePyprojectToml(content);
        projectName = parsed.name;
        for (const dep of parsed.dependencies) {
          deps.add(dep);
        }
        if (parsed.dependencies.includes('fastapi')) {
          stacks.add('fastapi');
        }
      }
    }

    if (fileNames.has('requirements.txt')) {
      stacks.add('python');
      const content = await readSafeTextFile(repoRoot, `${prefix}requirements.txt`);
      if (content !== null) {
        const reqDeps = parseRequirementsTxtDeps(content);
        for (const dep of reqDeps) {
          deps.add(dep);
        }
        if (reqDeps.includes('fastapi')) {
          stacks.add('fastapi');
        }
      }
    }

    return projectName;
  }

  private async expandWorkspacePattern(
    repoRoot: string,
    rawPattern: string,
    negations: readonly string[],
    candidateMap: Map<string, WorkspaceCandidate>,
    warnings: string[]
  ): Promise<void> {
    const pattern = normalizeRelPath(rawPattern);
    if (!pattern) {
      return;
    }

    const segments = pattern.split('/');
    if (segments.some((seg) => seg === '..')) {
      warnings.push(`Ignoring workspace pattern "${rawPattern}": path traversal is not allowed.`);
      return;
    }
    if (hasIgnoredSegment(pattern)) {
      warnings.push(`Ignoring workspace pattern "${rawPattern}": references an excluded directory.`);
      return;
    }

    if (pattern.includes('*')) {
      const hasDoubleStar = pattern.includes('**');
      const lastSegment = segments[segments.length - 1];
      const earlierWildcard = segments.slice(0, -1).some((seg) => seg.includes('*'));
      if (hasDoubleStar || lastSegment !== '*' || earlierWildcard) {
        warnings.push(
          `Skipping unsupported workspace glob "${rawPattern}"; only single-level "<dir>/*" and explicit relative paths are expanded.`
        );
        return;
      }

      const parentRel = segments.slice(0, -1).join('/');
      if (!parentRel) {
        warnings.push(
          `Skipping root-level wildcard workspace pattern "${rawPattern}" to avoid scanning the entire repository.`
        );
        return;
      }

      let resolvedParent: { absolutePath: string; relativePath: string };
      try {
        resolvedParent = await resolvePathWithinRoot(repoRoot, parentRel);
      } catch {
        warnings.push(`Ignoring workspace pattern "${rawPattern}": parent path escapes repository root.`);
        return;
      }

      let dirEntries: import('node:fs').Dirent[];
      try {
        dirEntries = await fs.readdir(resolvedParent.absolutePath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of dirEntries) {
        if (candidateMap.size >= MAX_DISCOVERED_WORKSPACES) {
          warnings.push(`Workspace discovery capped at ${MAX_DISCOVERED_WORKSPACES} entries.`);
          return;
        }
        if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const childRel = normalizeRelPath(`${parentRel}/${entry.name}`);
        if (negations.some((neg) => matchesNegationPattern(childRel, neg))) {
          continue;
        }
        if (!candidateMap.has(childRel)) {
          candidateMap.set(childRel, { path: childRel, source: 'workspace_manifest' });
        }
      }
      return;
    }

    // Explicit relative path.
    if (negations.some((neg) => matchesNegationPattern(pattern, neg))) {
      return;
    }

    let resolved: { absolutePath: string; relativePath: string };
    try {
      resolved = await resolvePathWithinRoot(repoRoot, pattern);
    } catch {
      warnings.push(`Ignoring workspace path "${rawPattern}": escapes repository root.`);
      return;
    }

    try {
      const stats = await fs.stat(resolved.absolutePath);
      if (!stats.isDirectory()) {
        return;
      }
    } catch {
      return;
    }

    if (candidateMap.size >= MAX_DISCOVERED_WORKSPACES) {
      warnings.push(`Workspace discovery capped at ${MAX_DISCOVERED_WORKSPACES} entries.`);
      return;
    }

    if (!candidateMap.has(resolved.relativePath)) {
      candidateMap.set(resolved.relativePath, {
        path: resolved.relativePath,
        source: 'workspace_manifest'
      });
    }
  }

  private async discoverHeuristicWorkspaces(
    repoRoot: string,
    parentRel: string,
    negations: readonly string[],
    candidateMap: Map<string, WorkspaceCandidate>
  ): Promise<void> {
    let resolvedParent: { absolutePath: string; relativePath: string };
    try {
      resolvedParent = await resolvePathWithinRoot(repoRoot, parentRel);
    } catch {
      return;
    }

    let dirEntries: import('node:fs').Dirent[];
    try {
      dirEntries = await fs.readdir(resolvedParent.absolutePath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of dirEntries) {
      if (candidateMap.size >= MAX_DISCOVERED_WORKSPACES) {
        return;
      }
      if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const childRel = normalizeRelPath(`${parentRel}/${entry.name}`);
      if (candidateMap.has(childRel)) {
        continue;
      }
      if (negations.some((neg) => matchesNegationPattern(childRel, neg))) {
        continue;
      }

      const childAbs = path.join(resolvedParent.absolutePath, entry.name);
      let hasManifest = false;
      for (const manifest of WORKSPACE_MANIFEST_FILES) {
        if (await fileExists(path.join(childAbs, manifest))) {
          hasManifest = true;
          break;
        }
      }
      if (hasManifest) {
        candidateMap.set(childRel, { path: childRel, source: 'directory_heuristic' });
      }
    }
  }

  private async inspectWorkspace(
    repoRoot: string,
    candidate: WorkspaceCandidate,
    rootPackageManager: string | null,
    appRoots: readonly string[],
    packageRoots: readonly string[],
    rootDetectedStacks: Set<string>,
    warnings: string[]
  ): Promise<InternalWorkspaceInspection> {
    const frameworks = new Set<string>();
    const dependencies = new Set<string>();
    let rawPackageName: string | null = null;
    let wsPackageManager: string | null = null;
    let buildCommand: string | null = null;
    let testCommand: string | null = null;
    let unparsedManifest = false;

    const dirFiles = new Set<string>();
    let dirExists = false;

    try {
      const resolved = await resolvePathWithinRoot(repoRoot, candidate.path);
      const stats = await fs.stat(resolved.absolutePath);
      if (stats.isDirectory()) {
        dirExists = true;
        const entries = await fs.readdir(resolved.absolutePath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && !isSensitiveFilePath(entry.name)) {
            dirFiles.add(entry.name);
          }
        }
      }
    } catch {
      dirExists = false;
    }

    if (!dirExists) {
      warnings.push(
        `Configured workspace "${candidate.config?.name ?? candidate.path}" directory "${candidate.path}" does not exist.`
      );
    } else {
      if (dirFiles.has('package.json')) {
        frameworks.add('node');
        rootDetectedStacks.add('node');
        const rawPkg = await readSafeTextFile(repoRoot, `${candidate.path}/package.json`);
        if (rawPkg !== null) {
          try {
            const parsed = parsePackageJsonContent(rawPkg);
            rawPackageName = parsed.name;
            wsPackageManager = parsed.packageManager ?? rootPackageManager;
            buildCommand = parsed.buildCommand;
            testCommand = parsed.testCommand;
            for (const dep of parsed.dependencies) {
              dependencies.add(dep);
            }
            this.addStacksFromJsDeps(parsed.dependencies, frameworks);
            this.addStacksFromJsDeps(parsed.dependencies, rootDetectedStacks);
          } catch {
            unparsedManifest = true;
            warnings.push(`Failed to parse package.json in workspace "${candidate.path}".`);
          }
        } else {
          unparsedManifest = true;
        }
      }

      if (dirFiles.has('tsconfig.json')) {
        frameworks.add('typescript');
        rootDetectedStacks.add('typescript');
      }

      const pyName = await this.detectPythonStacks(
        repoRoot,
        candidate.path,
        dirFiles,
        frameworks,
        dependencies
      );
      if (pyName && !rawPackageName) {
        rawPackageName = pyName;
      }
      if (frameworks.has('python')) {
        rootDetectedStacks.add('python');
      }
      if (frameworks.has('fastapi')) {
        rootDetectedStacks.add('fastapi');
      }
      if (!dirFiles.has('package.json')) {
        if (dirFiles.has('uv.lock')) {
          wsPackageManager = 'uv';
        } else if (dirFiles.has('poetry.lock')) {
          wsPackageManager = 'poetry';
        }
      }

      if (dirFiles.has('Cargo.toml')) {
        frameworks.add('rust');
        rootDetectedStacks.add('rust');
        wsPackageManager ??= 'cargo';
      }
      if (dirFiles.has('go.mod')) {
        frameworks.add('go');
        rootDetectedStacks.add('go');
        wsPackageManager ??= 'go';
      }
      if (dirFiles.has('Dockerfile')) {
        frameworks.add('docker');
        rootDetectedStacks.add('docker');
      }
    }

    const fallbackName = path.posix.basename(candidate.path);
    const config: WorkspaceUnitConfig | undefined = candidate.config;
    const name = config?.name ?? rawPackageName ?? fallbackName;
    const kind =
      config?.kind ??
      detectWorkspaceKind(candidate.path, appRoots, packageRoots, candidate.source);

    return {
      unit: {
        name,
        path: candidate.path,
        kind,
        packageManager: wsPackageManager,
        frameworks: Array.from(frameworks).sort((a, b) => a.localeCompare(b)),
        dependencies: Array.from(dependencies).sort((a, b) => a.localeCompare(b)),
        internalDependencies: [],
        source: candidate.source,
        buildCommand: config?.buildCommand ?? buildCommand,
        testCommand: config?.testCommand ?? testCommand,
        deploymentTarget: config?.deploymentTarget ?? null
      },
      rawPackageName,
      unparsedManifest
    };
  }
}

export function getProjectSharedPaths(project: ProjectConfig): string[] {
  return [...(project.monorepo?.sharedPaths ?? [])];
}
