import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRegistry } from '../config/project-registry.js';
import type { ProjectConfig } from '../config/schema.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { resolveExistingDirectory, resolvePathWithinRoot } from '../core/path-validator.js';
import type { ProjectLockManager } from '../core/process-lock.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import { assertSafeGitRef, type GitClient } from '../integrations/git/git-client.js';
import type {
  GitHubCancelWorkflowRunResult,
  GitHubDispatchWorkflowResult,
  GitHubJobLogsResult,
  GitHubListWorkflowRunsResult,
  GitHubListWorkflowsResult,
  GitHubWorkflowJob,
  GitHubWorkflowRiskAssessment,
  GitHubWorkflowRunDetail
} from '../integrations/github/github-actions-types.js';
import {
  assertSafeWorkflowIdentifier,
  type GitHubClient,
  type GitHubListWorkflowRunsOptions,
  parseGitHubRemoteUrl
} from '../integrations/github/github-client.js';
import { PolicyService } from './policy-service.js';

const MAX_WORKFLOW_FILE_BYTES = 256 * 1024;

const CANCELLABLE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'in_progress',
  'waiting',
  'requested',
  'pending'
]);

const DEPLOYMENT_RISK_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'deploy', regex: /(?:^|[^a-z0-9])deploy(?:ment|s|ing|ed)?(?:$|[^a-z0-9])/i },
  { label: 'vercel', regex: /(?:^|[^a-z0-9])vercel(?:$|[^a-z0-9])/i },
  { label: 'supabase', regex: /(?:^|[^a-z0-9])supabase(?:$|[^a-z0-9])/i },
  { label: 'production', regex: /(?:^|[^a-z0-9])production(?:$|[^a-z0-9])/i },
  { label: 'prod', regex: /(?:^|[^a-z0-9])prod(?:$|[^a-z0-9])/i },
  { label: 'release', regex: /(?:^|[^a-z0-9])release(?:s|d|ing)?(?:$|[^a-z0-9])/i },
  { label: 'publish', regex: /(?:^|[^a-z0-9])publish(?:ed|ing|es)?(?:$|[^a-z0-9])/i },
  { label: 'migrate', regex: /(?:^|[^a-z0-9])migrat(?:e|es|ed|ing|ion|ions)(?:$|[^a-z0-9])/i },
  { label: 'aws', regex: /(?:^|[^a-z0-9])aws(?:$|[^a-z0-9])/i },
  { label: 'terraform', regex: /(?:^|[^a-z0-9])terraform(?:$|[^a-z0-9])/i },
  { label: 'kubectl', regex: /(?:^|[^a-z0-9])kubectl(?:$|[^a-z0-9])/i },
  { label: 'docker push', regex: /(?:^|[^a-z0-9])docker\s+push(?:$|[^a-z0-9])/i }
];

type DeclaredWorkflowInput = GitHubWorkflowRiskAssessment['declaredInputs'][number];

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1]!)) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  return trimmed;
}

function splitInlineYamlList(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) {
    return [];
  }
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === ',' && !inSingle && !inDouble) {
      const value = unquoteYamlScalar(current);
      if (value.length > 0) {
        items.push(value);
      }
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = unquoteYamlScalar(current);
  if (tail.length > 0) {
    items.push(tail);
  }
  return items;
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count += 1;
  }
  return count;
}

function parseKeyValue(trimmed: string): { key: string; rest: string } | null {
  const match = /^(?:'([^']+)'|"([^"]+)"|([a-zA-Z0-9_.-]+))\s*:(?:\s+(.*))?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const key = match[1] ?? match[2] ?? match[3];
  if (!key) {
    return null;
  }
  return { key, rest: (match[4] ?? '').trim() };
}

function parseWorkflowDispatchInputs(yamlContent: string): DeclaredWorkflowInput[] {
  const rawLines = yamlContent.split(/\r?\n/);
  const lines: Array<{ indent: number; trimmed: string }> = [];

  for (const rawLine of rawLines) {
    const withoutComment = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (withoutComment.trim().length === 0) {
      continue;
    }
    lines.push({
      indent: leadingSpaces(withoutComment),
      trimmed: withoutComment.trim()
    });
  }

  let onIndent = -1;
  let dispatchIndent = -1;
  let inputsIndent = -1;
  let currentInputIndent = -1;
  let currentInput: DeclaredWorkflowInput | null = null;
  let inOptionsIndent = -1;

  const declaredInputs: DeclaredWorkflowInput[] = [];

  for (const { indent, trimmed } of lines) {
    if (onIndent === -1) {
      if (indent === 0) {
        const kv = parseKeyValue(trimmed);
        if (kv?.key === 'on') {
          if (kv.rest.length === 0) {
            onIndent = indent;
          } else {
            // Inline `on: workflow_dispatch` or `on: [push, workflow_dispatch]` carries no inputs.
            onIndent = -1;
          }
        }
      }
      continue;
    }

    if (indent <= onIndent) {
      break;
    }

    if (dispatchIndent === -1) {
      const kv = parseKeyValue(trimmed);
      if (kv?.key === 'workflow_dispatch' && kv.rest.length === 0) {
        dispatchIndent = indent;
      }
      continue;
    }

    if (indent <= dispatchIndent) {
      break;
    }

    if (inputsIndent === -1) {
      const kv = parseKeyValue(trimmed);
      if (kv?.key === 'inputs' && kv.rest.length === 0) {
        inputsIndent = indent;
      }
      continue;
    }

    if (indent <= inputsIndent) {
      break;
    }

    if (currentInput !== null && inOptionsIndent !== -1) {
      if (indent >= inOptionsIndent && trimmed.startsWith('- ')) {
        const optionVal = unquoteYamlScalar(trimmed.slice(2));
        if (optionVal.length > 0) {
          if (!currentInput.options) {
            currentInput.options = [];
          }
          currentInput.options.push(optionVal);
        }
        continue;
      }
      if (indent < inOptionsIndent || !trimmed.startsWith('- ')) {
        inOptionsIndent = -1;
      }
    }

    if (currentInputIndent === -1 || indent <= currentInputIndent) {
      const kv = parseKeyValue(trimmed);
      if (kv && !trimmed.startsWith('- ')) {
        currentInputIndent = indent;
        currentInput = {
          name: kv.key,
          required: false,
          type: null
        };
        declaredInputs.push(currentInput);
        inOptionsIndent = -1;
      }
      continue;
    }

    if (currentInput !== null && indent > currentInputIndent) {
      const kv = parseKeyValue(trimmed);
      if (!kv) {
        continue;
      }
      if (kv.key === 'required') {
        const val = unquoteYamlScalar(kv.rest).toLowerCase();
        currentInput.required = val === 'true';
      } else if (kv.key === 'type') {
        const val = unquoteYamlScalar(kv.rest);
        currentInput.type = val.length > 0 ? val : null;
      } else if (kv.key === 'options') {
        if (kv.rest.startsWith('[') && kv.rest.endsWith(']')) {
          currentInput.options = splitInlineYamlList(kv.rest);
          inOptionsIndent = -1;
        } else if (kv.rest.length === 0) {
          currentInput.options = currentInput.options ?? [];
          inOptionsIndent = indent;
        }
      }
    }
  }

  return declaredInputs;
}

function findDeploymentKeywords(text: string): string[] {
  const matched: string[] = [];
  for (const { label, regex } of DEPLOYMENT_RISK_PATTERNS) {
    if (regex.test(text)) {
      matched.push(label);
    }
  }
  return matched;
}

function stripFullLineComments(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line) => stripYamlComment(line))
    .join('\n');
}

function normalizeWorkflowRelativePath(workflowPath: string): string {
  const trimmed = workflowPath.trim();
  if (trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return `.github/workflows/${trimmed}`;
}

export async function assessWorkflowRisk(
  repoRoot: string,
  workflowPath: string | null,
  workflowIdOrFile: string,
  workflowName?: string | null
): Promise<GitHubWorkflowRiskAssessment> {
  const riskReasons: string[] = [];
  const keywordSet = new Set<string>();
  let resolvedWorkflowPath: string | null = workflowPath;
  let declaredInputs: DeclaredWorkflowInput[] = [];

  const metaMatches = findDeploymentKeywords(
    [workflowName ?? '', workflowPath ?? '', workflowIdOrFile].join(' ')
  );
  if (metaMatches.length > 0) {
    for (const kw of metaMatches) {
      keywordSet.add(kw);
    }
    riskReasons.push(`Workflow name or path contains deployment/production keyword(s): ${metaMatches.join(', ')}.`);
  }

  const candidate = workflowPath ?? (workflowIdOrFile.endsWith('.yml') || workflowIdOrFile.endsWith('.yaml') ? workflowIdOrFile : null);
  if (candidate) {
    const relCandidate = normalizeWorkflowRelativePath(candidate);
    const resolved = await resolvePathWithinRoot(repoRoot, relCandidate);
    if (!resolved.relativePath.startsWith('.github/workflows/')) {
      throw new ShipwrightError({
        code: ErrorCodes.PATH_TRAVERSAL,
        message: `Workflow path "${candidate}" must stay inside ".github/workflows/".`,
        recoverable: false,
        suggestion: 'Specify a workflow file located under ".github/workflows/".'
      });
    }
    resolvedWorkflowPath = resolved.relativePath;

    let fileContent: string | null = null;
    try {
      const stats = await fs.stat(resolved.absolutePath);
      if (stats.isFile()) {
        const handle = await fs.open(resolved.absolutePath, 'r');
        try {
          const readLen = Math.min(stats.size, MAX_WORKFLOW_FILE_BYTES);
          const buf = Buffer.alloc(readLen);
          const { bytesRead } = await handle.read(buf, 0, readLen, 0);
          fileContent = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException | undefined)?.code;
      if (errno !== 'ENOENT' && errno !== 'ENOTDIR') {
        throw error;
      }
      fileContent = null;
    }

    if (fileContent === null) {
      riskReasons.push(
        `Local workflow file "${resolvedWorkflowPath}" was not found; static input and content inspection skipped.`
      );
    } else {
      declaredInputs = parseWorkflowDispatchInputs(fileContent);
      const nonCommentContent = stripFullLineComments(fileContent);
      const contentMatches = findDeploymentKeywords(nonCommentContent);
      if (contentMatches.length > 0) {
        for (const kw of contentMatches) {
          keywordSet.add(kw);
        }
        riskReasons.push(
          `Workflow file "${resolvedWorkflowPath}" contains deployment/production keyword(s): ${contentMatches.join(', ')}.`
        );
      }
    }
  }

  const isLikelyDeployment = keywordSet.size > 0;
  const triggersProductionRisk = isLikelyDeployment;

  return {
    workflowIdOrFile,
    workflowPath: resolvedWorkflowPath,
    isLikelyDeployment,
    triggersProductionRisk,
    declaredInputs,
    riskReasons
  };
}

export interface GitHubServiceDispatchWorkflowInput {
  workflow: string;
  ref: string;
  inputs?: Record<string, string | number | boolean> | undefined;
  approvalPhrase?: string | undefined;
}

export interface GitHubActionsServiceDeps {
  registry: ProjectRegistry;
  github: GitHubClient;
  git: GitClient;
  locks: ProjectLockManager;
  policies?: PolicyService | undefined;
}

export class GitHubActionsService {
  private readonly registry: ProjectRegistry;
  private readonly github: GitHubClient;
  private readonly git: GitClient;
  private readonly locks: ProjectLockManager;
  private readonly policies: PolicyService;

  constructor(deps: GitHubActionsServiceDeps) {
    this.registry = deps.registry;
    this.github = deps.github;
    this.git = deps.git;
    this.locks = deps.locks;
    this.policies = deps.policies ?? new PolicyService({ registry: deps.registry });
  }

  private async resolveProject(projectId: string): Promise<{ project: ProjectConfig; root: string }> {
    const project = this.registry.get(projectId);
    if (project.github?.enabled === false) {
      throw new ShipwrightError({
        code: ErrorCodes.GITHUB_OPERATION_FAILED,
        message: `GitHub integration is disabled for project "${projectId}".`,
        recoverable: true,
        suggestion: 'Set `github.enabled` to true in your Shipwright project configuration.'
      });
    }
    const root = await resolveExistingDirectory(project.path, `Project "${projectId}" path`);
    return { project, root };
  }

  private async resolveOwnerRepo(root: string, project: ProjectConfig): Promise<string> {
    if (project.github?.owner && project.github?.repo) {
      return `${project.github.owner}/${project.github.repo}`;
    }

    try {
      const remotes = await this.git.getRemotes(root);
      const preferred =
        remotes.find((r) => r.name === project.git.remote) ??
        remotes.find((r) => r.name === 'origin') ??
        remotes.find((r) => parseGitHubRemoteUrl(r.fetchUrl ?? r.pushUrl) !== null);
      const remoteUrl = preferred?.fetchUrl ?? preferred?.pushUrl ?? null;
      const parsed = parseGitHubRemoteUrl(remoteUrl);
      if (parsed) {
        return parsed.nameWithOwner;
      }
    } catch {
      // Directory may not be a Git repo or may have no remotes configured.
    }

    throw new ShipwrightError({
      code: ErrorCodes.GITHUB_OPERATION_FAILED,
      message: `Unable to resolve GitHub owner/repo for project "${project.id}".`,
      recoverable: true,
      suggestion: 'Configure `github.owner` and `github.repo` or add a GitHub Git remote.'
    });
  }

  public async listWorkflows(projectId: string): Promise<GitHubListWorkflowsResult> {
    const { project, root } = await this.resolveProject(projectId);
    const ownerRepo = await this.resolveOwnerRepo(root, project);
    return redactValue(await this.github.listWorkflows(root, ownerRepo));
  }

  public async listWorkflowRuns(
    projectId: string,
    options?: GitHubListWorkflowRunsOptions
  ): Promise<GitHubListWorkflowRunsResult> {
    const { project, root } = await this.resolveProject(projectId);
    const ownerRepo = await this.resolveOwnerRepo(root, project);
    return redactValue(await this.github.listWorkflowRuns(root, ownerRepo, options));
  }

  public async getWorkflowRun(
    projectId: string,
    runId: number
  ): Promise<GitHubWorkflowRunDetail> {
    const { project, root } = await this.resolveProject(projectId);
    const ownerRepo = await this.resolveOwnerRepo(root, project);
    return redactValue(await this.github.getWorkflowRun(root, ownerRepo, runId));
  }

  public async getWorkflowJobs(
    projectId: string,
    runId: number
  ): Promise<GitHubWorkflowJob[]> {
    const { project, root } = await this.resolveProject(projectId);
    const ownerRepo = await this.resolveOwnerRepo(root, project);
    return redactValue(await this.github.getWorkflowJobs(root, ownerRepo, runId));
  }

  public async getJobLogs(
    projectId: string,
    jobId: number
  ): Promise<GitHubJobLogsResult> {
    const { project, root } = await this.resolveProject(projectId);
    const ownerRepo = await this.resolveOwnerRepo(root, project);
    return redactValue(await this.github.getJobLogs(root, ownerRepo, jobId));
  }

  private validateWorkflowInputs(
    declaredInputs: readonly DeclaredWorkflowInput[],
    supplied: Record<string, string | number | boolean> | undefined
  ): void {
    for (const declared of declaredInputs) {
      const value = supplied?.[declared.name];
      if (declared.required && (value === undefined || value === '')) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Missing required workflow input "${declared.name}".`,
          recoverable: true,
          suggestion:
            declared.options && declared.options.length > 0
              ? `Provide "${declared.name}" with one of: ${declared.options.join(', ')}.`
              : `Provide a value for required input "${declared.name}".`,
          details: { input: declared.name, declared }
        });
      }

      if (value === undefined) {
        continue;
      }

      if (declared.type === 'choice' && declared.options && declared.options.length > 0) {
        const stringVal = String(value);
        if (!declared.options.includes(stringVal)) {
          throw new ShipwrightError({
            code: ErrorCodes.VALIDATION_ERROR,
            message: `Invalid value "${stringVal}" for choice input "${declared.name}". Allowed options: ${declared.options.join(', ')}.`,
            recoverable: true,
            suggestion: `Use one of the allowed options: ${declared.options.join(', ')}.`,
            details: { input: declared.name, allowedOptions: declared.options }
          });
        }
      } else if (declared.type === 'boolean') {
        const validBool =
          typeof value === 'boolean' || value === 'true' || value === 'false';
        if (!validBool) {
          throw new ShipwrightError({
            code: ErrorCodes.VALIDATION_ERROR,
            message: `Invalid boolean value "${String(value)}" for workflow input "${declared.name}".`,
            recoverable: true
          });
        }
      } else if (declared.type === 'number') {
        const numeric = typeof value === 'number' ? value : Number(value);
        if (!Number.isFinite(numeric) || value === '') {
          throw new ShipwrightError({
            code: ErrorCodes.VALIDATION_ERROR,
            message: `Invalid numeric value "${String(value)}" for workflow input "${declared.name}".`,
            recoverable: true
          });
        }
      }
    }
  }

  public async dispatchWorkflow(
    projectId: string,
    input: GitHubServiceDispatchWorkflowInput
  ): Promise<GitHubDispatchWorkflowResult> {
    const { project, root } = await this.resolveProject(projectId);

    return this.locks.withLock(projectId, 'github_dispatch_workflow', async () => {
      const ownerRepo = await this.resolveOwnerRepo(root, project);
      const safeWorkflow = assertSafeWorkflowIdentifier(input.workflow);
      const safeRef = assertSafeGitRef(input.ref.trim(), 'ref');

      const { workflows } = await this.github.listWorkflows(root, ownerRepo);
      const matched = workflows.find((w) => {
        if (String(w.id) === safeWorkflow) {
          return true;
        }
        if (w.path === safeWorkflow) {
          return true;
        }
        if (w.path.length > 0 && path.posix.basename(w.path) === safeWorkflow) {
          return true;
        }
        return w.path === `.github/workflows/${safeWorkflow}`;
      });

      if (!matched) {
        const available = workflows.map((w) => `${w.path || w.name} (id=${w.id})`).slice(0, 10);
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_WORKFLOW_NOT_FOUND,
          message: `Workflow "${safeWorkflow}" was not found in repository "${ownerRepo}".`,
          recoverable: true,
          suggestion:
            available.length > 0
              ? `Available workflows include: ${available.join(', ')}.`
              : 'List workflows with github_list_workflows to verify the workflow ID or filename.'
        });
      }

      const riskAssessment = await assessWorkflowRisk(
        root,
        matched.path || null,
        safeWorkflow,
        matched.name
      );

      if (input.inputs) {
        const inputValues = Object.values(input.inputs).map(String).join(' ');
        if (/(?:^|[^a-z0-9])(production|prod)(?:$|[^a-z0-9])/i.test(inputValues)) {
          riskAssessment.isLikelyDeployment = true;
          riskAssessment.triggersProductionRisk = true;
          const reason = 'Supplied workflow inputs reference a production target.';
          if (!riskAssessment.riskReasons.includes(reason)) {
            riskAssessment.riskReasons.push(reason);
          }
        }
      }

      this.validateWorkflowInputs(riskAssessment.declaredInputs, input.inputs);

      const expectedApprovalPhrase = riskAssessment.triggersProductionRisk
        ? `DISPATCH WORKFLOW ${projectId} ${safeWorkflow} ${safeRef} PRODUCTION`
        : `DISPATCH WORKFLOW ${projectId} ${safeWorkflow} ${safeRef}`;

      if (input.approvalPhrase !== expectedApprovalPhrase) {
        throw new ShipwrightError({
          code: ErrorCodes.GITHUB_WORKFLOW_DISPATCH_GUARD,
          message: riskAssessment.triggersProductionRisk
            ? `Workflow "${safeWorkflow}" carries production/deployment risk and requires explicit production approval.`
            : `Workflow dispatch for "${safeWorkflow}" requires explicit human approval.`,
          recoverable: true,
          suggestion: `Present the workflow risk assessment to the user and retry with exact approval_phrase: "${expectedApprovalPhrase}".`,
          details: {
            expectedApprovalPhrase,
            riskAssessment
          }
        });
      }

      if (riskAssessment.triggersProductionRisk) {
        const isProtectedBranch = project.git.protectedBranches.includes(safeRef);
        const policyResult = this.policies.evaluatePolicy(projectId, {
          target: 'production',
          branch: safeRef,
          isProtectedBranch,
          hasApproval: true
        });
        if (!policyResult.allowed) {
          throw new ShipwrightError({
            code: ErrorCodes.POLICY_VIOLATION,
            message: `Production policy blocks dispatching workflow "${safeWorkflow}" on ref "${safeRef}": ${policyResult.blockers.join(' ')}`,
            recoverable: true,
            suggestion: 'Adjust the target branch or satisfy the configured production policy rules.',
            details: {
              blockers: policyResult.blockers,
              warnings: policyResult.warnings,
              rules: policyResult.rules
            }
          });
        }
      }

      const dispatchRes = await this.github.dispatchWorkflow(root, ownerRepo, {
        workflow: safeWorkflow,
        ref: safeRef,
        inputs: input.inputs
      });

      return redactValue({
        workflow: safeWorkflow,
        ref: safeRef,
        dispatched: true,
        output: redactSecrets(dispatchRes.output),
        riskAssessment
      });
    });
  }

  public async cancelWorkflowRun(
    projectId: string,
    runId: number,
    approvalPhrase?: string | undefined
  ): Promise<GitHubCancelWorkflowRunResult> {
    const { project, root } = await this.resolveProject(projectId);

    return this.locks.withLock(projectId, 'github_cancel_workflow_run', async () => {
      const ownerRepo = await this.resolveOwnerRepo(root, project);
      const run = await this.github.getWorkflowRun(root, ownerRepo, runId);

      if (!CANCELLABLE_RUN_STATUSES.has(run.status.toLowerCase())) {
        throw new ShipwrightError({
          code: ErrorCodes.VALIDATION_ERROR,
          message: `Workflow run #${runId} cannot be cancelled because its status is "${run.status}".`,
          recoverable: false,
          suggestion: `Only runs in status ${Array.from(CANCELLABLE_RUN_STATUSES).join(', ')} can be cancelled.`
        });
      }

      const expectedApprovalPhrase = `CANCEL RUN ${projectId} ${runId}`;
      if (approvalPhrase !== expectedApprovalPhrase) {
        throw new ShipwrightError({
          code: ErrorCodes.APPROVAL_INVALID,
          message: `Cancelling workflow run #${runId} requires explicit human approval.`,
          recoverable: true,
          suggestion: `Retry with exact approval_phrase: "${expectedApprovalPhrase}".`,
          details: {
            expectedApprovalPhrase,
            runId,
            status: run.status
          }
        });
      }

      const cancelRes = await this.github.cancelWorkflowRun(root, ownerRepo, runId);
      return redactValue({
        runId,
        canceled: true,
        previousStatus: run.status,
        output: redactSecrets(cancelRes.output)
      });
    });
  }
}
