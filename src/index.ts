#!/usr/bin/env node
import { runCli } from './cli/main.js';

const args = process.argv.slice(2);

runCli(args)
  .then((exitCode) => {
    // When running the MCP STDIO server (`shipwright-mcp` or `shipwright-mcp serve`),
    // keep the event loop alive until SIGINT/SIGTERM handles shutdown.
    if (exitCode !== 0 || (args.length > 0 && args[0] !== 'serve')) {
      process.exit(exitCode);
    }
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', component: 'shipwright', message })}\n`
    );
    process.exit(1);
  });
