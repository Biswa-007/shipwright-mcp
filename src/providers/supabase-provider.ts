import type { MigrationService } from '../services/migration-service.js';
import type { DatabaseProvider } from './types.js';

export class SupabaseDatabaseProvider implements DatabaseProvider {
  public readonly id = 'supabase';
  private readonly migrationService: MigrationService;

  constructor(deps: { migrationService: MigrationService }) {
    this.migrationService = deps.migrationService;
  }

  public inspect(projectId: string) {
    return this.migrationService.inspect(projectId);
  }

  public planMigrations(projectId: string, targetName: string) {
    return this.migrationService.planMigrations(projectId, targetName);
  }

  public applyMigrations(
    projectId: string,
    targetName: string,
    options: {
      expectedProjectRef: string;
      approvalPhrase: string;
      allowDestructive?: boolean | undefined;
    }
  ) {
    return this.migrationService.applyMigrations(projectId, targetName, options);
  }

  public deployFunctions(
    projectId: string,
    targetName: string,
    functionNames: readonly string[],
    options: {
      expectedProjectRef: string;
      approvalPhrase?: string | undefined;
    }
  ) {
    return this.migrationService.deployFunctions(projectId, targetName, functionNames, options);
  }
}
