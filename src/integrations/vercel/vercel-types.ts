export type VercelDeploymentState = 'queued' | 'building' | 'ready' | 'failed' | 'canceled' | 'unknown';

export interface VercelLocalLink {
  linked: boolean;
  projectId: string | null;
  orgId: string | null;
  projectName: string | null;
  source: 'dot-vercel' | 'config' | 'both' | 'none';
}

export interface VercelProjectInspection {
  enabled: boolean;
  mode: 'git' | 'cli';
  productionBranch: string;
  cliAvailable: boolean;
  authenticated: boolean;
  localLink: VercelLocalLink;
  hasVercelJson: boolean;
  existingDeploymentCount: number | null;
  isFirstDeploymentRisk: boolean;
  warnings: string[];
  remoteInfo?: Record<string, unknown> | undefined;
}

export interface VercelDeploymentSummary {
  id: string;
  url: string | null;
  state: VercelDeploymentState;
  rawState: string | null;
  target: 'production' | 'preview' | 'unknown';
  createdAt: string | null;
  completedAt?: string | null;
  branch?: string | null;
  commitSha?: string | null;
  raw?: Record<string, unknown> | undefined;
}

export interface VercelDeployResult {
  id: string;
  url: string | null;
  target: 'preview' | 'production';
  state: VercelDeploymentState;
  rawOutput: string;
}

export interface VercelLogsResult {
  deploymentRef: string;
  logType: 'build' | 'runtime';
  content: string;
  truncated: boolean;
}
