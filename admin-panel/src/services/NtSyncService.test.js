import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectNextToppersBatch, NT_GATEWAYS } from './NtSyncService.js';

test('distributes concurrent folder reads across all six Cloudflare workers', async () => {
  const originalFetch = globalThis.fetch;
  const requestedGateways = new Set();
  let activeRequests = 0;
  let maximumConcurrentRequests = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    requestedGateways.add(url.origin);
    activeRequests++;
    maximumConcurrentRequests = Math.max(maximumConcurrentRequests, activeRequests);
    const folders = url.searchParams.get('folderId') === '0'
      ? Array.from({ length: 6 }, (_, index) => ({ id: `subject-${index}`, title: `Subject ${index}` }))
      : [];
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeRequests--;
    return new Response(JSON.stringify({ success: true, folders, items: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    await inspectNextToppersBatch({ batch_id: 'test-batch', batch_name: 'Test batch' });
    assert.deepEqual([...requestedGateways].sort(), [...NT_GATEWAYS].sort());
    assert.equal(maximumConcurrentRequests, 6);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
