import fs from 'node:fs/promises';
import path from 'node:path';
import { ErrorCodes, ShipwrightError } from './errors.js';

export function assertAbsolutePath(inputPath: string, label = 'path'): string {
  if (!inputPath || inputPath.trim().length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: `${label} must not be empty.`,
      recoverable: true
    });
  }
  if (inputPath.includes('\0')) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: `${label} contains a null byte.`,
      recoverable: false
    });
  }
  if (!path.isAbsolute(inputPath)) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: `${label} must be an absolute path: "${inputPath}".`,
      recoverable: true,
      suggestion: 'Provide a fully qualified absolute path starting with "/".'
    });
  }
  return path.normalize(inputPath);
}

/**
 * Checks whether `candidate` is equal to or strictly inside `root` (both normalized absolute paths).
 */
export function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verifies a directory exists and returns its canonical realpath (symlinks resolved).
 */
export async function resolveExistingDirectory(dirPath: string, label = 'directory'): Promise<string> {
  const abs = assertAbsolutePath(dirPath, label);
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (error) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_NOT_FOUND,
      message: `${label} does not exist or cannot be accessed: "${abs}".`,
      recoverable: true,
      suggestion: 'Verify the path exists and check filesystem permissions.',
      cause: error
    });
  }
  const stats = await fs.stat(real);
  if (!stats.isDirectory()) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: `${label} is not a directory: "${real}".`,
      recoverable: true
    });
  }
  return real;
}

/**
 * Resolves a user-supplied path relative to `repoRoot` (or absolute within `repoRoot`),
 * preventing `..` traversal and symlink escapes.
 *
 * When the target path does not exist (e.g., staging a deleted file), resolves the deepest
 * existing ancestor directory with `fs.realpath` and re-appends the remaining segments.
 */
export async function resolvePathWithinRoot(
  repoRoot: string,
  targetPath: string
): Promise<{ absolutePath: string; relativePath: string }> {
  if (!targetPath || targetPath.trim().length === 0) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: 'File path must not be empty.',
      recoverable: true
    });
  }
  if (targetPath.includes('\0')) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_INVALID,
      message: 'File path contains a null byte.',
      recoverable: false
    });
  }

  const realRoot = await resolveExistingDirectory(repoRoot, 'Repository root');
  const candidate = path.isAbsolute(targetPath)
    ? path.normalize(targetPath)
    : path.resolve(realRoot, targetPath);

  if (!isPathInside(realRoot, candidate)) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_TRAVERSAL,
      message: `Path "${targetPath}" escapes repository root.`,
      recoverable: false,
      suggestion: 'Provide a path strictly inside the registered repository.'
    });
  }

  // Resolve symlinks for the target itself or its deepest existing ancestor.
  const missingSegments: string[] = [];
  let cursor = candidate;
  let realCursor: string | undefined;

  while (true) {
    try {
      realCursor = await fs.realpath(cursor);
      break;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }

  if (!realCursor) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_NOT_FOUND,
      message: `Cannot resolve path "${targetPath}" inside repository.`,
      recoverable: true
    });
  }

  const resolvedFinal = missingSegments.length > 0
    ? path.join(realCursor, ...missingSegments)
    : realCursor;

  if (!isPathInside(realRoot, resolvedFinal)) {
    throw new ShipwrightError({
      code: ErrorCodes.PATH_TRAVERSAL,
      message: `Path "${targetPath}" resolves outside the repository root via symlink.`,
      recoverable: false,
      suggestion: 'Ensure the path and its parent directories stay within the repository.'
    });
  }

  const rel = path.relative(realRoot, resolvedFinal);
  return {
    absolutePath: resolvedFinal,
    relativePath: rel.split(path.sep).join(path.posix.sep)
  };
}
