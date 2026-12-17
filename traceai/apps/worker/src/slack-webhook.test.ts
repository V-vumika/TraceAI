import { createLocalCredentialKeyring } from '@traceai/crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { workspaceCredentials } from './credentials';
import { createSlackSender, type SlackAlert } from './slack-webhook';

vi.mock('./credentials', () => ({ workspaceCredentials: vi.fn() }));
const keyring = createLocalCredentialKeyring(1, new Map([[1, Buffer.alloc(32, 1)]]));
const webhook = 'https://hooks.slack.com/services/T000/B000/fixture-token';
const alert: SlackAlert = {
  workspaceId: 'f52fc357-59bc-402e-8f83-acb990693a14',
  credentialId: '8262a8cc-4003-4401-8048-936248763dcd',
  status: 'firing',
  observedAt: new Date('2026-12-17T12:30:00Z'),
  details: {
    name: 'Errors <!channel>',
    metric: 'error_rate',
    operator: '>',
    threshold: '0.1',
    value: '0.25',
    windowMinutes: 15,
    workflowId: 'eb4bd909-e6ee-4975-82f2-2bb9b2e96935',
  },
};

function mockCredential(url: string) {
  const withCredential = vi.fn();
  vi.mocked(workspaceCredentials).mockReturnValue(async (id, type, signal, use) => {
    withCredential(id, type, signal, use);
    return use(Buffer.from(url));
  });
  return withCredential;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('posts an escaped firing message with the matching runs link and workspace credential', async () => {
  const credential = mockCredential(webhook);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('ok'));
  vi.stubGlobal('fetch', fetch);
  await createSlackSender('https://trace.example', keyring)(alert, new AbortController().signal);
  expect(workspaceCredentials).toHaveBeenCalledWith(alert.workspaceId, keyring);
  expect(credential).toHaveBeenCalledWith(alert.credentialId, 'slack', expect.any(AbortSignal), expect.any(Function));
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(webhook);
  expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
  const body = JSON.parse(String(init?.body));
  expect(body.text).toContain('Alert firing — Errors &lt;!channel&gt;');
  expect(body.text).toContain('Error rate 25% • Threshold &gt; 10%');
  expect(body.unfurl_links).toBe(false);
  expect(body.unfurl_media).toBe(false);
  const link = new URL(body.blocks[1].text.text.slice(1).split('|')[0].replaceAll('&amp;', '&'));
  expect(link.pathname).toBe('/runs');
  expect(Object.fromEntries(link.searchParams)).toEqual({
    workspaceId: alert.workspaceId, workflowId: alert.details.workflowId, status: 'failed',
    from: '2026-12-17T12:15:00.000Z', to: '2026-12-17T12:30:00.000Z',
  });
});

it('uses the recovered reading in the resolved message and honors Slack retry-after', async () => {
  mockCredential(webhook);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response('rate limited', { status: 429, headers: { 'Retry-After': '45' } }),
  );
  vi.stubGlobal('fetch', fetch);
  await expect(createSlackSender('https://trace.example', keyring)({
    ...alert, status: 'resolved', details: { ...alert.details, value: '0.05' },
  }, new AbortController().signal)).rejects.toMatchObject({ retryable: true, retryAfterMs: 45_000 });
  const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
  expect(body.text).toContain('Alert resolved');
  expect(body.text).toContain('Error rate 5%');
});

it.each([
  'http://hooks.slack.com/services/T000/B000/fixture-token',
  'https://hooks.slack.com.example/services/T000/B000/fixture-token',
  'https://hooks.slack.com@127.0.0.1/services/T000/B000/fixture-token',
  'https://hooks.slack.com:8443/services/T000/B000/fixture-token',
])('rejects a URL outside the Slack webhook endpoint', async (url) => {
  mockCredential(url);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(createSlackSender('https://trace.example', keyring)(alert, new AbortController().signal))
    .rejects.toMatchObject({ message: 'Invalid Slack webhook URL.', retryable: false });
  expect(fetch).not.toHaveBeenCalled();
});

it('discards transport errors that could expose the webhook URL', async () => {
  mockCredential(webhook);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(webhook)));
  await expect(createSlackSender('https://trace.example', keyring)(alert, new AbortController().signal))
    .rejects.toMatchObject({ message: 'Could not reach the Slack webhook.', retryable: true });
});
