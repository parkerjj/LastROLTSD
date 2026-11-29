import { describe, expect, it, vi } from 'vitest';
import { createSnapshotReconciler } from '../src/services/snapshot-reconciler';
import type { MarketRepository } from '../src/db/repository';
import type { SnapshotRepository } from '../src/db/snapshot-repository';
import type { AppEnv } from '../src/env';
import { consumeSnapshotBatch } from '../src/services/snapshot-dispatcher';

const batch = (partIndex: number, partCount: number, mode: 'full' | 'delta' = 'full', status = 'accepted') => ({
  id: partIndex + 1,
  sourceId: 's1',
  batchId: `snap/${partIndex}`,
  snapshotId: 'snap',
  partIndex,
  partCount,
  snapshotMode: mode,
  payloadHash: `hash-${partIndex}`,
  status,
  responseJson: null,
});

function repo(parts: ReturnType<typeof batch>[]): MarketRepository {
  return {
    findSourceByApiKeyHash: async () => null,
    getOrCreateVendor: async () => { throw new Error('unused'); },
    getOrCreateShop: async () => { throw new Error('unused'); },
    getOrCreateSession: async () => { throw new Error('unused'); },
    getBatch: async () => null,
    getSnapshotParts: async () => parts,
    insertBatch: async () => { throw new Error('unused'); },
    completeBatch: async () => {},
    loadListingsByFingerprint: async () => [],
    applyListingChanges: async () => ({ updated: 0, conflicts: 0 }),
    markShopHeartbeats: async () => 0,
    finalizeSnapshot: async () => {},
    searchListings: async () => ({ items: [], nextCursor: null }),
    getListingHistory: async () => ({ items: [], nextCursor: null }),
    getOptionDefinitions: async () => ({ version: 'unpublished', items: [] }),
    getCatalogVersion: async () => 'unpublished',
    searchItems: async () => [],
  };
}

describe('snapshot reconciliation', () => {
  it('records a snapshot queue processing exception before retrying', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const message = { body: { sourceId: 'source', snapshotId: 'snapshot', generation: 1 }, ack: vi.fn(), retry: vi.fn() };
      const repository = { async claim() { throw new TypeError('snapshot claim failed'); } } as unknown as SnapshotRepository;
      await consumeSnapshotBatch([message], {} as AppEnv, repository);
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
      expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
        metric: 'lastroweb.snapshot_queue_processing_failed', error_class: 'TypeError', snapshot_id: 'snapshot',
      }));
    } finally {
      errors.mockRestore();
    }
  });

  it('does not reconcile when a full snapshot part is missing', async () => {
    const calls: unknown[] = [];
    const repository = repo([batch(0, 2)]);
    (repository as any).reconcileSnapshot = async (input: unknown) => { calls.push(input); return { complete: true }; };
    const reconciler = createSnapshotReconciler(repository);

    const result = await reconciler.finalizeSnapshot('s1', 'snap', 1000);

    expect(result.complete).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('reconciles all shard shop IDs only after the final full part is accepted', async () => {
    let parts = [batch(0, 2)];
    const calls: any[] = [];
    const repository = repo(parts);
    repository.getSnapshotParts = async () => parts;
    (repository as any).getSnapshotSessionIds = async () => [11, 22];
    (repository as any).reconcileSnapshot = async (input: unknown) => { calls.push(input); return { complete: true, candidates: 0 }; };
    const reconciler = createSnapshotReconciler(repository);

    expect((await reconciler.finalizeSnapshot('s1', 'snap', 1000)).complete).toBe(false);
    expect(calls).toHaveLength(0);

    parts = [batch(0, 2), batch(1, 2)];
    expect((await reconciler.finalizeSnapshot('s1', 'snap', 1000)).complete).toBe(true);
    expect(calls[0]).toMatchObject({ sessionIds: [11, 22] });
  });

  it('reconciles only a complete full snapshot and leaves delta omission alone', async () => {
    const calls: any[] = [];
    const repository = repo([batch(0, 1, 'full')]);
    (repository as any).reconcileSnapshot = async (input: unknown) => { calls.push(input); return { complete: true, candidates: 0 }; };
    const reconciler = createSnapshotReconciler(repository);

    const result = await reconciler.finalizeSnapshot('s1', 'snap', 1000);

    expect(result.complete).toBe(true);
    expect(calls[0]).toMatchObject({ sourceId: 's1', snapshotId: 'snap', observedAt: 1000, batchIds: ['snap/0'] });
  });

  it('rejects mixed metadata and non-accepted parts', async () => {
    const repository = repo([batch(0, 2), batch(1, 2, 'delta')]);
    const reconciler = createSnapshotReconciler(repository);

    const result = await reconciler.finalizeSnapshot('s1', 'snap', 1000);

    expect(result.complete).toBe(false);
  });

  it('passes the exact completed snapshot participant sessions to reconciliation', async () => {
    const calls: any[] = [];
    const repository = repo([batch(0, 1)]);
    (repository as any).getSnapshotSessionIds = async () => [11, 12];
    (repository as any).reconcileSnapshot = async (input: unknown) => { calls.push(input); return { complete: true, candidates: 0 }; };
    const result = await createSnapshotReconciler(repository).finalizeSnapshot('s1', 'snap', 1000);
    expect(result.complete).toBe(true);
    expect(calls[0]).toMatchObject({ sessionIds: [11, 12] });
  });

  it('passes snapshot sessions to direct missing-list reconciliation', async () => {
    const calls: any[] = [];
    const repository = repo([batch(0, 1)]);
    (repository as any).getSnapshotSessionIds = async () => [42];
    (repository as any).reconcileSnapshot = async (input: unknown) => { calls.push(input); return { complete: true, candidates: 0 }; };
    await createSnapshotReconciler(repository).reconcileMissingListings('s1', 'snap', 1000);
    expect(calls[0]).toMatchObject({ sessionIds: [42] });
  });
});
