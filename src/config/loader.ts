import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ErrorCodes, ShipwrightError } from '../core/errors.js';
import { assertAbsolutePath } from '../core/path-validator.js';
import { redactSecrets } from '../core/secret-redactor.js';
import { ShipwrightConfigSchema, type ShipwrightConfig } from './schema.js';

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SHIPWRIGHT_CONFIG?.trim();
  if (override) {
    return path.resolve(override);
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdgConfigHome ? path.resolve(xdgConfigHome) : path.join(os.homedir(), '.config');
  return path.join(baseDir, 'shipwright', 'config.json');
}

export function parseConfigJson(rawJson: string, sourceLabel: string): ShipwrightConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new ShipwrightError({
      code: ErrorCodes.CONFIG_INVALID,
      message: `Configuration file "${sourceLabel}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      recoverable: true,
      suggestion: 'Fix JSON syntax errors in the Shipwright configuration file.',
      cause: error
    });
  }

  // Reject any accidental secret-like keys even if Zod strictObject would also reject them.
  const result = ShipwrightConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const loc = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${loc}: ${redactSecrets(issue.message)}`;
    });

    const hasDuplicateId = result.error.issues.some((i) =>
      i.message.toLowerCase().includes('duplicate project id')
    );

    throw new ShipwrightError({
      code: hasDuplicateId ? ErrorCodes.DUPLICATE_PROJECT_ID : ErrorCodes.CONFIG_INVALID,
      message: `Invalid Shipwright configuration in "${sourceLabel}": ${issues.join('; ')}`,
      recoverable: true,
      suggestion: 'Check examples/shipwright.config.example.json and docs/CONFIGURATION.md.',
      details: { issues }
    });
  }

  return result.data;
}

export interface LoadConfigOptions {
  configPath?: string | undefined;
  allowMissing?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export interface LoadedConfig {
  configPath: string;
  config: ShipwrightConfig;
  exists: boolean;
}

export async function loadShipwrightConfig(options?: LoadConfigOptions): Promise<LoadedConfig> {
  const configPath = options?.configPath
    ? assertAbsolutePath(path.resolve(options.configPath), 'SHIPWRIGHT_CONFIG')
    : resolveConfigPath(options?.env);

  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT' && options?.allowMissing) {
      return {
        configPath,
        config: { version: 1, projects: [] },
        exists: false
      };
    }
    if (err.code === 'ENOENT') {
      throw new ShipwrightError({
        code: ErrorCodes.CONFIG_NOT_FOUND,
        message: `Shipwright configuration file not found at "${configPath}".`,
        recoverable: true,
        suggestion:
          'Create ~/.config/shipwright/config.json or set SHIPWRIGHT_CONFIG to a valid config file path.',
        details: { configPath },
        cause: error
      });
    }
    throw new ShipwrightError({
      code: ErrorCodes.CONFIG_INVALID,
      message: `Unable to read Shipwright configuration at "${configPath}": ${err.message}`,
      recoverable: true,
      details: { configPath },
      cause: error
    });
  }

  const config = parseConfigJson(raw, configPath);
  return {
    configPath,
    config,
    exists: true
  };
}
