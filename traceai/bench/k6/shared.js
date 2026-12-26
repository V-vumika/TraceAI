import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import crypto from 'k6/crypto';

const origin = __ENV.TRACEAI_BENCH_API_URL || 'http://127.0.0.1:4000';
if (!/^http:\/\/(127\.0\.0\.1|localhost|host\.docker\.internal)(:\d+)?$/.test(origin)) {
  throw new Error('Use a disposable local API origin');
}

const accepted = new Counter('accepted_runs');
const throttled = new Counter('throttled_hooks');
const admission = new Trend('accepted_api_ms', true);
const throttle = new Trend('throttled_api_ms', true);

export function teardown() {
  console.log('Load ended at ' + new Date().toISOString());
}

export function loadOptions(webhook) {
  const smoke = __ENV.TRACEAI_K6_SMOKE === '1';
  const rate = smoke ? 2 : webhook ? 500 : 1000;
  const vus = smoke ? 8 : webhook ? 100 : 20;
  const scenario = webhook
    ? {
        executor: 'ramping-arrival-rate',
        startRate: 0,
        timeUnit: '1s',
        stages: [
          { duration: '1s', target: rate },
          { duration: smoke ? '2s' : '5s', target: rate },
          { duration: '1s', target: 0 },
        ],
      }
    : {
        executor: 'constant-arrival-rate',
        rate,
        timeUnit: smoke ? '1s' : '1m',
        duration: smoke ? '3s' : '1m',
      };
  return {
    scenarios: {
      [webhook ? 'webhook_spike' : 'steady_runs']: {
        ...scenario,
        preAllocatedVUs: vus,
        maxVUs: vus * 2,
      },
    },
    summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
    // Webhook URLs contain bearer secrets. Omit raw URL and error tags.
    systemTags: ['name', 'method', 'status', 'scenario', 'expected_response', 'check'],
    thresholds: {
      checks: ['rate==1'],
      http_req_failed: ['rate==0'],
      dropped_iterations: ['count==0'],
      accepted_runs: [webhook && !smoke ? 'count==60' : smoke ? 'count>0' : 'count>=1000'],
      ...(webhook && !smoke && { throttled_hooks: ['count>0'] }),
    },
  };
}

function provision(path, status, body, token, method = 'POST') {
  const response = http.request(method, origin + path, JSON.stringify(body), {
    headers: {
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    tags: { name: 'fixture' },
    redirects: 0,
  });
  if (response.status !== status) fail('Fixture ' + path + ' returned ' + response.status);
  return response.json();
}

export function setupWorkflow(webhook) {
  const nonce = crypto.sha256(crypto.randomBytes(24), 'hex');
  const account = {
    email: 'k6-' + nonce.slice(0, 16) + '@example.com',
    password: 'K6!' + nonce.slice(0, 26),
  };
  const name = 'k6 ' + (webhook ? 'webhook' : 'steady') + ' ' + nonce.slice(0, 8);
  provision('/auth/signup', 201, { ...account, name });
  const token = provision('/auth/login', 200, account).accessToken;
  const workspace = provision('/workspaces', 201, { name }, token).workspace;
  const workflow = provision(
    '/workspaces/' + workspace.id + '/workflows',
    201,
    { name },
    token,
  ).workflow;
  const nodes = Array.from({ length: webhook ? 2 : 10 }, (_, i) => ({
    id: 'n' + i,
    position: { x: i * 200, y: 0 },
    data:
      i === 0
        ? { nodeType: webhook ? 'webhook-trigger' : 'manual-trigger' }
        : {
            nodeType: 'llm',
            // Only the first mock receives the trigger payload. Later steps receive a reply.
            config: {
              provider: 'mock',
              prompt: i === 1 ? 'Ticket {{ input.ticket }}' : 'Step ' + i,
            },
          },
  }));
  const edges = nodes
    .slice(1)
    .map((node, i) => ({ id: 'edge' + i, source: nodes[i].id, target: node.id }));
  provision(
    '/workflows/' + workflow.id + '/draft',
    200,
    { graph: { nodes, edges } },
    token,
    'PATCH',
  );
  const path = '/api/v1/workflows/' + workflow.id;
  const { versionId } = provision(path + '/publish', 201, undefined, token);
  console.log('Published benchmark workflow ' + workflow.id);
  if (webhook) {
    const { webhookPath } = provision(path + '/triggers', 201, { type: 'webhook' }, token);
    if (!/^\/hooks\/[a-f0-9]{32}$/.test(webhookPath)) fail('Invalid webhook path');
    return { path: webhookPath };
  }
  return { path: path + '/runs', token, versionId };
}

const expectedWebhook = http.expectedStatuses(202, 429);
export function submit(data, index) {
  const webhook = !data.token;
  const input = { ticket: 'k6-' + index };
  const response = http.post(
    origin + data.path,
    JSON.stringify(webhook ? input : { versionId: data.versionId, input }),
    {
      headers: {
        'Content-Type': 'application/json',
        ...(!webhook && { Authorization: 'Bearer ' + data.token }),
      },
      tags: { name: webhook ? 'POST /hooks/:token' : 'POST /api/v1/workflows/:id/runs' },
      redirects: 0,
      timeout: '20s',
      ...(webhook && { responseCallback: expectedWebhook }),
    },
  );
  if (webhook && response.status === 429) {
    throttle.add(response.timings.duration);
    throttled.add(1);
    check(response, { 'valid throttle': (r) => Number(r.headers['Retry-After']) > 0 });
    return;
  }
  const ok = check(response, {
    'accepted with run ID': (r) => r.status === 202 && /^[a-f0-9-]{36}$/.test(r.json('runId')),
  });
  if (ok) {
    accepted.add(1);
    admission.add(response.timings.duration);
  }
}
