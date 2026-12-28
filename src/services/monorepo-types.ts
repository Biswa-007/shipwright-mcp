export interface DetectedWorkspaceUnit {
  name: string;
  path: string;
  kind: 'app' | 'package' | 'service' | 'unknown';
  packageManager: string | null;
  frameworks: string[];
  dependencies: string[];
  internalDependencies: string[];
  source: 'config' | 'workspace_manifest' | 'directory_heuristic';
  buildCommand: string | null;
  testCommand: string | null;
  deploymentTarget: string | null;
}

export interface ProjectStructureReport {
  projectId: string;
  repoRoot: string;
  isMonorepo: boolean;
  monorepoTools: string[];
  packageManager: string | null;
  detectedStacks: string[];
  topLevelDirectories: string[];
  configFiles: string[];
  workspaces: DetectedWorkspaceUnit[];
  warnings: string[];
}

export interface ProjectChangesReport {
  projectId: string;
  baseRef: string;
  headRef: string;
  changedFiles: Array<{ path: string; status: string }>;
  untrackedFiles: string[];
  totalChanged: number;
  truncated: boolean;
}

export type ImpactConfidence = 'high' | 'medium' | 'low' | 'unknown';

export interface ImpactedWorkspace {
  name: string;
  path: string;
  kind: string;
  reason: string;
  confidence: ImpactConfidence;
  matchedFiles: string[];
  viaDependency?: string | undefined;
}

export interface ProjectImpactReport {
  projectId: string;
  baseRef: string;
  totalChangedFiles: number;
  impactedWorkspaces: ImpactedWorkspace[];
  unaffectedWorkspaces: Array<{ name: string; path: string }>;
  globalImpact: boolean;
  globalImpactReasons: string[];
  unknownImpactFiles: string[];
  overallConfidence: ImpactConfidence;
  warnings: string[];
}
