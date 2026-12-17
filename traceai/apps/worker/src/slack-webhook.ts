import type { CredentialKeyring } from '@traceai/crypto';
import type { SlackAlertDetails } from '@traceai/db';
import { workspaceCredentials } from './credentials';
import { NodeExecutionError } from './execution-error';

export type SlackAlert = {
  workspaceId: string;
  credentialId: string;
  status: 'firing' | 'resolved';
  observedAt: Date;
  details: SlackAlertDetails;
};

export type SendSlackAlert = (alert: SlackAlert, signal: AbortSignal) => Promise<void>;

export class SlackDeliveryError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly retryAfterMs = 0) {
    super(message);
  }
}

const metricLabels = {
  error_rate: 'Error rate',
  p95_latency_ms: 'p95 latency',
  cost_usd: 'LLM cost',
  failed_runs: 'Failed runs',
};

function formatValue(metric: SlackAlertDetails['metric'], value: string) {
  if (metric === 'error_rate') {
    return new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 6 }).format(Number(value));
  }
  if (metric === 'p95_latency_ms') return `${value} ms`;
  if (metric === 'cost_usd') return `$${value}`;
  return value;
}

function escapeSlack(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function runsLink(origin: string, alert: SlackAlert) {
  if (!URL.canParse(origin)) throw new SlackDeliveryError('WEB_ORIGIN is invalid.', false);
  const url = new URL('/runs', origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new SlackDeliveryError('WEB_ORIGIN must be an HTTP or HTTPS origin without credentials.', false);
  }
  const { details, observedAt, workspaceId } = alert;
  url.searchParams.set('workspaceId', workspaceId);
  if (details.workflowId) url.searchParams.set('workflowId', details.workflowId);
  if (details.metric === 'error_rate' || details.metric === 'failed_runs') {
    url.searchParams.set('status', 'failed');
  }
  url.searchParams.set('from', new Date(observedAt.getTime() - details.windowMinutes * 60_000).toISOString());
  url.searchParams.set('to', observedAt.toISOString());
  return url;
}

function buildMessage(origin: string, alert: SlackAlert) {
  const { status, details, observedAt } = alert;
  const title = `${status === 'firing' ? 'Alert firing' : 'Alert resolved'} — ${details.name}`;
  const amount = formatValue(details.metric, details.value);
  const threshold = formatValue(details.metric, details.threshold);
  const link = runsLink(origin, alert);
  const summary = `${metricLabels[details.metric]} ${amount} • Threshold ${details.operator} ${threshold}\n`
    + `${details.windowMinutes}-minute window ending ${observedAt.toISOString()}`;
  return {
    text: escapeSlack(`${title}\n${summary}\n${link.href}`),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: `${title}\n${summary}` } },
      { type: 'section', text: { type: 'mrkdwn', verbatim: true, text: `<${escapeSlack(link.href)}|Open filtered runs>` } },
    ],
  };
}

function readWebhook(secret: Buffer) {
  const value = secret.toString('utf8').trim();
  if (!URL.canParse(value)) throw new SlackDeliveryError('Invalid Slack webhook URL.', false);
  const url = new URL(value);
  if (
    url.origin !== 'https://hooks.slack.com' || url.username || url.password || url.search || url.hash ||
    !/^\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9_-]+$/.test(url.pathname)
  ) throw new SlackDeliveryError('Invalid Slack webhook URL.', false);
  return url;
}

export function createSlackSender(webOrigin: string, keyring: CredentialKeyring): SendSlackAlert {
  return async (alert, signal) => {
    const body = JSON.stringify(buildMessage(webOrigin, alert));
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    try {
      await workspaceCredentials(alert.workspaceId, keyring)(
        alert.credentialId, 'slack', deadline, async (plaintext) => {
          const response = await fetch(readWebhook(plaintext), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: deadline,
            redirect: 'manual',
          });
          await response.body?.cancel().catch(() => undefined);
          if (response.ok) return;
          const retryAfter = response.headers.get('Retry-After') ?? '';
          const seconds = /^\d{1,8}$/.test(retryAfter) ? Number(retryAfter) : 0;
          throw new SlackDeliveryError(
            `Slack webhook returned HTTP ${response.status}.`,
            response.status === 429 || response.status >= 500,
            response.status === 429 ? seconds * 1000 : 0,
          );
        },
      );
    } catch (error) {
      if (error instanceof SlackDeliveryError) throw error;
      if (error instanceof NodeExecutionError && error.code === 'invalid-config') {
        throw new SlackDeliveryError('Slack credential is unavailable.', false);
      }
      // Fetch failures can contain the credential URL. Keep the original error out of logs.
      throw new SlackDeliveryError('Could not reach the Slack webhook.', true);
    }
  };
}
