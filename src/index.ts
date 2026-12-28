#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadShipwrightConfig } from './config/loader.js';
import { ProjectRegistry } from './config/project-registry.js';
import { StderrLogger, type LogLevel } from './core/types.js';
import { createShipwrightServer, SHIPWRIGHT_VERSION } from './server/create-server.js';
import { ReleaseStore, resolveStateDbPath } from './storage/release-store.js';

function resolveLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.SHIPWRIGHT_LOG_LEVEL?.toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') {
    return raw;
  }
  return 'info';
}

async function main(): Promise<void> {
  const logger = new StderrLogger('shipwright', resolveLogLevel(process.env));

  const loaded = await loadShipwrightConfig({ allowMissing: true });
  if (!loaded.exists) {
    logger.warn('Configuration file not found; starting with empty project registry.', {
      configPath: loaded.configPath
    });
  } else {
    logger.info('Loaded Shipwright configuration.', {
      configPath: loaded.configPath,
      projectCount: loaded.config.projects.length
    });
  }

  const registry = new ProjectRegistry(loaded.config, loaded.configPath, loaded.exists);
  const stateDbPath = resolveStateDbPath();
  const store = new ReleaseStore(stateDbPath);
  logger.info('Initialized Shipwright SQLite release store.', {
    dbPath: stateDbPath,
    schemaVersion: store.getSchemaVersion()
  });

  const runtime = createShipwrightServer({
    registry,
    logger,
    store,
    globalPolicies: loaded.config.policies,
    globalProfiles: loaded.config.releaseProfiles,
    globalNotifications: loaded.config.notifications
  });

  const handle = serveStdio(runtime.createMcpServer, {
    legacy: 'serve',
    onerror: (error) => {
      logger.error('MCP transport error', {
        message: error.message
      });
    }
  });

  logger.info('Shipwright MCP server listening on stdio.', {
    version: SHIPWRIGHT_VERSION
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}; shutting down Shipwright MCP server.`);
    try {
      await handle.close();
    } finally {
      runtime.close();
      process.exit(0);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'error', component: 'shipwright', message })}\n`);
  process.exit(1);
});
