import type { CallToolResult } from '@modelcontextprotocol/server';
import { toShipwrightError } from '../core/errors.js';
import { redactSecrets, redactValue } from '../core/secret-redactor.js';
import {
  createCorrelationId,
  errorResponse,
  okResponse,
  runWithCorrelationId,
  type Logger,
  type StructuredErrorPayload
} from '../core/types.js';

export async function runToolHandler<T>(
  toolName: string,
  logger: Logger,
  fn: () => Promise<T>,
  extractWarnings?: (data: T) => string[] | undefined
): Promise<CallToolResult> {
  const correlationId = createCorrelationId('mcp');
  return runWithCorrelationId(correlationId, async () => {
    const startedAt = Date.now();
    try {
      const data = await fn();
      const durationMs = Date.now() - startedAt;
      const warnings = extractWarnings?.(data);
      const payload = okResponse(redactValue(data), durationMs, warnings?.map(redactSecrets));
      logger.debug(`Tool succeeded: ${toolName}`, { durationMs, correlationId });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2)
          }
        ]
      };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const swError = toShipwrightError(error);
      const errPayload: StructuredErrorPayload = {
        code: swError.code,
        message: redactSecrets(swError.message),
        recoverable: swError.recoverable
      };
      if (swError.suggestion !== undefined) {
        errPayload.suggestion = redactSecrets(swError.suggestion);
      }
      if (swError.details !== undefined) {
        errPayload.details = redactValue(swError.details);
      }
      logger.warn(`Tool failed: ${toolName}`, {
        code: swError.code,
        durationMs,
        correlationId
      });
      const response = errorResponse(errPayload, durationMs);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(response, null, 2)
          }
        ]
      };
    }
  });
}
