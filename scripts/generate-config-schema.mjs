import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DIST_SCHEMA_PATH = path.join(REPO_ROOT, 'dist', 'config', 'schema.js');
const OUTPUT_PATH = path.join(REPO_ROOT, 'docs', 'schemas', 'shipwright.config.schema.json');

const DEFAULT_SCHEMA_URI = 'https://json-schema.org/draft/2020-12/schema';
const DEFAULT_SCHEMA_ID = 'https://shipwright-mcp.dev/schemas/shipwright.config.schema.json';
const DEFAULT_TITLE = 'Shipwright MCP Configuration';
const DEFAULT_DESCRIPTION =
  'JSON Schema for Shipwright MCP configuration files defining registered repositories, quality checks, Git/GitHub/Vercel/Supabase integrations, policies, release profiles, and notifications.';

async function loadShipwrightConfigSchema() {
  try {
    await fs.access(DIST_SCHEMA_PATH);
  } catch {
    const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    execFileSync(process.execPath, [tscBin, '-p', path.join(REPO_ROOT, 'tsconfig.json')], {
      cwd: REPO_ROOT,
      stdio: 'inherit'
    });
  }
  const mod = await import(pathToFileURL(DIST_SCHEMA_PATH).href);
  return mod.ShipwrightConfigSchema;
}

function buildSchemaJson(ShipwrightConfigSchema) {
  const generated = z.toJSONSchema(ShipwrightConfigSchema, { target: 'draft-2020-12' });

  const schemaValue = typeof generated.$schema === 'string' && generated.$schema.length > 0
    ? generated.$schema
    : DEFAULT_SCHEMA_URI;
  const idValue = typeof generated.$id === 'string' && generated.$id.length > 0
    ? generated.$id
    : DEFAULT_SCHEMA_ID;
  const titleValue = typeof generated.title === 'string' && generated.title.length > 0
    ? generated.title
    : DEFAULT_TITLE;
  const descriptionValue = typeof generated.description === 'string' && generated.description.length > 0
    ? generated.description
    : DEFAULT_DESCRIPTION;

  const { $schema: _s, $id: _i, title: _t, description: _d, ...rest } = generated;
  const ordered = {
    $schema: schemaValue,
    $id: idValue,
    title: titleValue,
    description: descriptionValue,
    ...rest
  };

  return `${JSON.stringify(ordered, null, 2)}\n`;
}

async function main() {
  const checkMode = process.argv.includes('--check');
  const ShipwrightConfigSchema = await loadShipwrightConfigSchema();
  const expected = buildSchemaJson(ShipwrightConfigSchema);
  const expectedBuf = Buffer.from(expected, 'utf8');

  if (checkMode) {
    let existingBuf;
    try {
      existingBuf = await fs.readFile(OUTPUT_PATH);
    } catch (error) {
      const err = error;
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        console.error(
          `Schema file is missing: ${path.relative(REPO_ROOT, OUTPUT_PATH)}. Run: node scripts/generate-config-schema.mjs`
        );
        process.exit(1);
      }
      throw error;
    }

    if (!existingBuf.equals(expectedBuf)) {
      console.error(
        `Schema file is out of date: ${path.relative(REPO_ROOT, OUTPUT_PATH)}. Run: node scripts/generate-config-schema.mjs`
      );
      process.exit(1);
    }

    console.log(`Schema is up to date: ${path.relative(REPO_ROOT, OUTPUT_PATH)}`);
    return;
  }

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, expectedBuf);
  console.log(`Wrote schema: ${path.relative(REPO_ROOT, OUTPUT_PATH)} (${expectedBuf.byteLength} bytes)`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
