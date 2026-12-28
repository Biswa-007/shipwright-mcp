import type { NotificationEvent, NotificationProvider } from './types.js';

/**
 * Extension point implementation that records notification events without performing
 * external network calls. Replace or compose with webhook/Slack/email adapters in future releases.
 */
export class NoopNotificationProvider implements NotificationProvider {
  public readonly id = 'noop';

  public async notify(_event: NotificationEvent): Promise<{ delivered: boolean; note?: string }> {
    return {
      delivered: false,
      note: 'No external notification provider is configured.'
    };
  }
}
