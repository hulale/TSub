import { describe, expect, it } from 'vitest';
import { nextDeploymentSortOrder, sortDeployments } from '../../functions/services/deployment-repository.js';
import { handleDeploymentsRequest } from '../../functions/modules/deployment-handler.js';

function createKv(initial = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
    dump(key) { const value = values.get(key); return value ? JSON.parse(value) : null; }
  };
}

const record = (id, extra = {}) => ({
  id, schemaVersion: 2, name: id, status: 'succeeded', configRevision: 3,
  encryptedConfig: 'encrypted', createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z', ...extra
});

function createEnv(deployments) {
  return {
    DEPLOYMENT_SECRET_KEY: 'test-deployment-secret-key-32-bytes',
    TSUB_KV: createKv({
      worker_settings_v1: { storageType: 'kv' },
      tsub_subscriptions_v1: [],
      tsub_profiles_v1: [],
      tsub_deployments_v2: deployments
    })
  };
}

function jsonRequest(path, method, body) {
  return new Request(`https://tsub.example/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

describe('deployment manual ordering', () => {
  it('keeps legacy records in creation order regardless of heartbeat updates', () => {
    const items = [
      record('newer', { createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-30T00:00:00.000Z' }),
      record('older', { createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-29T00:00:00.000Z' }),
      record('oldest', { createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-30T01:00:00.000Z' })
    ];
    expect(sortDeployments(items).map(item => item.id)).toEqual(['oldest', 'older', 'newer']);
  });

  it('sorts explicit sortOrder first and appends new records last', () => {
    const items = [
      record('legacy', { createdAt: '2026-12-01T00:00:00.000Z' }),
      record('second', { sortOrder: 20 }),
      record('first', { sortOrder: 10 })
    ];
    expect(sortDeployments(items).map(item => item.id)).toEqual(['first', 'second', 'legacy']);
    expect(nextDeploymentSortOrder(items)).toBeUndefined();
    expect(nextDeploymentSortOrder([record('a', { sortOrder: 10 }), record('b', { sortOrder: 30 })])).toBe(40);
    expect(nextDeploymentSortOrder([])).toBe(10);
  });

  it('persists sortOrder via PATCH without touching config revision or status', async () => {
    const env = createEnv([
      record('deploy-a', { createdAt: '2026-12-01T00:00:00.000Z' }),
      record('deploy-b', { createdAt: '2026-12-02T00:00:00.000Z' })
    ]);
    // Move B above A the way the UI does: normalize both records.
    for (const [id, sortOrder] of [['deploy-b', 10], ['deploy-a', 20]]) {
      const response = await handleDeploymentsRequest(
        jsonRequest(`/deployments/${id}`, 'PATCH', { sortOrder }), env, `/deployments/${id}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.data.sortOrder).toBe(sortOrder);
      expect(body.data.configRevision).toBe(3);
      expect(body.data.status).toBe('succeeded');
    }
    const list = await handleDeploymentsRequest(jsonRequest('/deployments', 'GET'), env, '/deployments');
    const body = await list.json();
    expect(body.data.map(item => item.id)).toEqual(['deploy-b', 'deploy-a']);
    const stored = env.TSUB_KV.dump('tsub_deployments_v2');
    expect(stored.find(item => item.id === 'deploy-a').encryptedConfig).toBe('encrypted');
  });

  it('rejects invalid sortOrder values', async () => {
    const env = createEnv([record('deploy-a')]);
    for (const sortOrder of ['abc', Number.POSITIVE_INFINITY, 1e12]) {
      const response = await handleDeploymentsRequest(
        jsonRequest('/deployments/deploy-a', 'PATCH', { sortOrder }), env, '/deployments/deploy-a');
      expect(response.status).toBe(400);
    }
  });
});
