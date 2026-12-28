import type { ProjectRegistry } from '../config/project-registry.js';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import type { GitClient } from '../integrations/git/git-client.js';
import type {
  PersistedReleaseDetail,
  PersistedReleaseRecord,
  ReleaseComparisonResult,
  ReleaseHistoryFilter
} from '../storage/release-store-types.js';
import type { ReleaseStore } from '../storage/release-store.js';

export interface ReleaseHistoryServiceDeps {
  store: ReleaseStore;
  registry: ProjectRegistry;
  git: GitClient;
}

export interface ReleaseExportResult {
  releaseId: string;
  format: 'json' | 'markdown';
  content: string;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatReleaseMarkdown(detail: PersistedReleaseDetail): string {
  const lines: string[] = [
    `# Release ${detail.releaseId}`,
    '',
    '## Overview',
    '',
    `- **Project:** ${detail.projectId}`,
    `- **Target:** ${detail.target}`,
    `- **Status:** ${detail.status}`,
    `- **Source Branch:** ${detail.sourceBranch ?? 'N/A'}`,
    `- **Commit SHA:** ${detail.commitSha ?? 'N/A'}`,
    `- **Profile:** ${detail.profileName ?? 'N/A'}`,
    `- **Started At:** ${detail.startedAt}`,
    `- **Finished At:** ${detail.finishedAt ?? 'N/A'}`,
    `- **Duration (ms):** ${detail.durationMs !== null ? String(detail.durationMs) : 'N/A'}`,
    `- **Correlation ID:** ${detail.correlationId ?? 'N/A'}`,
    `- **Requested Operations:** ${detail.requestedOperations.length > 0 ? detail.requestedOperations.join(', ') : 'None'}`,
    '',
    '## Deployment',
    '',
    `- **Deployment ID:** ${detail.deploymentId ?? 'N/A'}`,
    `- **Deployment URL:** ${detail.deploymentUrl ?? 'N/A'}`,
    `- **Deployment State:** ${detail.deploymentState ?? 'N/A'}`,
    '',
    '## Supabase & Migrations',
    '',
    `- **Supabase Target:** ${detail.supabaseTarget ?? 'N/A'}`,
    `- **Applied Migrations (${detail.appliedMigrations.length}):** ${
      detail.appliedMigrations.length > 0 ? detail.appliedMigrations.join(', ') : 'None'
    }`,
    '',
    '## Verification',
    '',
    `- **Healthy:** ${
      detail.verificationHealthy === null ? 'N/A' : detail.verificationHealthy ? 'yes' : 'no'
    }`,
    `- **Summary:** ${detail.verificationSummary ?? 'N/A'}`
  ];

  if (detail.errorCode || detail.errorMessage || detail.failureCategory || detail.failureIntegration) {
    lines.push(
      '',
      '## Failure Details',
      '',
      `- **Error Code:** ${detail.errorCode ?? 'N/A'}`,
      `- **Failure Category:** ${detail.failureCategory ?? 'N/A'}`,
      `- **Failure Integration:** ${detail.failureIntegration ?? 'N/A'}`,
      `- **Error Message:** ${detail.errorMessage ?? 'N/A'}`
    );
  }

  lines.push('', '## Steps', '');
  if (detail.steps.length === 0) {
    lines.push('No steps recorded.');
  } else {
    lines.push(
      '| Order | Operation | Status | Duration (ms) | Summary |',
      '| --- | --- | --- | --- | --- |'
    );
    for (const step of detail.steps) {
      lines.push(
        `| ${step.stepOrder} | ${escapeMarkdownCell(step.operation)} | ${step.status} | ${step.durationMs} | ${escapeMarkdownCell(step.summary)} |`
      );
    }
  }

  lines.push('', '## Events', '');
  if (detail.events.length === 0) {
    lines.push('No events recorded.');
  } else {
    for (const event of detail.events) {
      lines.push(
        `- [${event.createdAt}] [${event.severity.toUpperCase()}] ${event.eventType}: ${event.message.replace(/\r?\n/g, ' ')}`
      );
    }
  }

  lines.push('', '## Health Checks', '');
  if (detail.healthChecks.length === 0) {
    lines.push('No health checks recorded.');
  } else {
    lines.push(
      '| Checked At | Healthy | Status Code | Duration (ms) | Attempts | URL | Error |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const check of detail.healthChecks) {
      lines.push(
        `| ${check.checkedAt} | ${check.healthy ? 'yes' : 'no'} | ${
          check.statusCode !== null ? String(check.statusCode) : 'N/A'
        } | ${check.durationMs} | ${check.attempts} | ${escapeMarkdownCell(check.url)} | ${escapeMarkdownCell(
          check.errorSummary ?? ''
        )} |`
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

export class ReleaseHistoryService {
  private readonly store: ReleaseStore;
  private readonly registry: ProjectRegistry;
  private readonly git: GitClient;

  constructor(deps: ReleaseHistoryServiceDeps) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.git = deps.git;
  }

  public getHistory(filter?: ReleaseHistoryFilter): PersistedReleaseRecord[] {
    return redactValue(this.store.listReleases(filter));
  }

  public getDetails(releaseId: string): PersistedReleaseDetail {
    const detail = this.store.getRelease(releaseId);
    if (!detail) {
      throw new ShipwrightError({
        code: ErrorCodes.RELEASE_NOT_FOUND,
        message: `Release "${releaseId}" was not found.`,
        recoverable: true,
        suggestion: 'Run release_history to inspect available release identifiers.'
      });
    }
    return redactValue(detail);
  }

  public async compareReleases(leftReleaseId: string, rightReleaseId: string): Promise<ReleaseComparisonResult> {
    const left = this.getDetails(leftReleaseId);
    const right = this.getDetails(rightReleaseId);
    const sameProject = left.projectId === right.projectId;

    const commitDiff: ReleaseComparisonResult['commitDiff'] = {
      leftCommit: left.commitSha,
      rightCommit: right.commitSha,
      available: false,
      commits: [],
      changedFiles: []
    };

    if (sameProject && left.commitSha && right.commitSha && this.registry.has(left.projectId)) {
      if (left.commitSha === right.commitSha) {
        commitDiff.available = true;
      } else {
        try {
          const project = this.registry.get(left.projectId);
          const diff = await this.git.compareRefs(project.path, left.commitSha, right.commitSha);
          commitDiff.available = true;
          commitDiff.commits = diff.commits.map((commit) => ({
            hash: commit.hash,
            subject: redactSecrets(commit.subject)
          }));
          commitDiff.changedFiles = diff.files.map((file) => redactSecrets(file.path));
        } catch {
          commitDiff.available = false;
          commitDiff.commits = [];
          commitDiff.changedFiles = [];
        }
      }
    }

    const leftMigrations = new Set(left.appliedMigrations);
    const rightMigrations = new Set(right.appliedMigrations);
    const addedInRight = Array.from(rightMigrations)
      .filter((m) => !leftMigrations.has(m))
      .sort();
    const onlyInLeft = Array.from(leftMigrations)
      .filter((m) => !rightMigrations.has(m))
      .sort();
    const common = Array.from(leftMigrations)
      .filter((m) => rightMigrations.has(m))
      .sort();

    return redactValue({
      leftReleaseId: left.releaseId,
      rightReleaseId: right.releaseId,
      projectId: left.projectId,
      sameProject,
      commitDiff,
      deploymentComparison: {
        leftDeploymentId: left.deploymentId,
        rightDeploymentId: right.deploymentId,
        leftUrl: left.deploymentUrl,
        rightUrl: right.deploymentUrl,
        leftState: left.deploymentState,
        rightState: right.deploymentState
      },
      migrationDiff: {
        addedInRight,
        onlyInLeft,
        common
      },
      executionOutcomes: {
        leftStatus: left.status,
        rightStatus: right.status,
        leftDurationMs: left.durationMs,
        rightDurationMs: right.durationMs,
        leftSteps: left.steps.map((step) => ({
          operation: step.operation,
          status: step.status
        })),
        rightSteps: right.steps.map((step) => ({
          operation: step.operation,
          status: step.status
        }))
      }
    });
  }

  public exportRelease(releaseId: string, format: 'json' | 'markdown'): ReleaseExportResult {
    const detail = this.getDetails(releaseId);
    const content =
      format === 'json'
        ? redactSecrets(JSON.stringify(detail, null, 2))
        : redactSecrets(formatReleaseMarkdown(detail));

    return {
      releaseId: detail.releaseId,
      format,
      content
    };
  }
}
