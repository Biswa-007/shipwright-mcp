export interface MigrationFinding {
  file: string;
  severity: 'info' | 'warning' | 'destructive';
  rule: string;
  snippet: string;
  line: number;
}

export interface SupabaseMigrationFile {
  filename: string;
  version: string;
  absolutePath: string;
  findings: MigrationFinding[];
  hasDestructive: boolean;
  hasWarning: boolean;
}

export interface SupabaseInspection {
  enabled: boolean;
  workdir: string;
  hasConfigToml: boolean;
  localProjectId: string | null;
  linkedProjectRef: string | null;
  cliAvailable: boolean;
  targets: Array<{
    name: string;
    projectRef: string;
    environment: string;
    allowDestructiveMigrations: boolean;
  }>;
  migrationFiles: string[];
  edgeFunctions: string[];
  warnings: string[];
}

export interface SupabaseMigrationListEntry {
  local: string | null;
  remote: string | null;
  applied: boolean;
  pending: boolean;
}

export interface SupabaseMigrationListParseResult {
  entries: SupabaseMigrationListEntry[];
  parserUsed: 'json' | 'table' | 'fallback';
  fallbackOccurred: boolean;
  fallbackReason: string | null;
}

export interface SupabaseRemoteMigrationListResult extends SupabaseMigrationListParseResult {
  preferredFormat: 'json' | 'text';
  cliVersion: string | null;
  stderrPresent: boolean;
}

export interface SupabaseMigrationPlan {
  target: string;
  projectRef: string;
  environment: string;
  pendingMigrations: string[];
  appliedMigrations: string[];
  findings: MigrationFinding[];
  hasDestructiveStatements: boolean;
  dryRunOutput: string;
  dryRunSucceeded: boolean;
  warnings: string[];
}

export interface SupabaseApplyResult {
  target: string;
  projectRef: string;
  appliedOutput: string;
  dryRunOutput: string;
}

export interface SupabaseFunctionDeployResult {
  target: string;
  projectRef: string;
  deployedFunctions: string[];
  output: string;
}
