import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCodes, ShipwrightError } from './errors.js';

interface LockEntry {
  operation: string;
  acquiredAt: string;
}

/**
 * In-process per-project mutex to prevent concurrent mutating operations or releases
 * against the same repository.
 *
 * Uses AsyncLocalStorage so a parent orchestrator (e.g., execute_ship_plan) can invoke
 * child service methods on the same project within the same async execution chain while
 * still rejecting all concurrent external callers with LOCK_CONFLICT.
 */
export class ProjectLockManager {
  private readonly locks = new Map<string, LockEntry>();
  private readonly heldContext = new AsyncLocalStorage<Set<string>>();

  public isLocked(projectId: string): boolean {
    return this.locks.has(projectId);
  }

  public getLock(projectId: string): LockEntry | undefined {
    return this.locks.get(projectId);
  }

  public async withLock<T>(projectId: string, operation: string, fn: () => Promise<T>): Promise<T> {
    const heldInCurrentChain = this.heldContext.getStore();
    if (heldInCurrentChain?.has(projectId)) {
      return fn();
    }

    const existing = this.locks.get(projectId);
    if (existing) {
      throw new ShipwrightError({
        code: ErrorCodes.LOCK_CONFLICT,
        message: `Project "${projectId}" is currently locked by operation "${existing.operation}" (started at ${existing.acquiredAt}).`,
        recoverable: true,
        suggestion: 'Wait for the active operation to complete before retrying.',
        details: {
          projectId,
          activeOperation: existing.operation,
          acquiredAt: existing.acquiredAt
        }
      });
    }

    const entry: LockEntry = {
      operation,
      acquiredAt: new Date().toISOString()
    };
    this.locks.set(projectId, entry);

    const nextHeld = new Set(heldInCurrentChain);
    nextHeld.add(projectId);

    try {
      return await this.heldContext.run(nextHeld, fn);
    } finally {
      this.locks.delete(projectId);
    }
  }
}
