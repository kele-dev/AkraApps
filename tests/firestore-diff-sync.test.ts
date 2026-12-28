import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSyncDocs, mergeProgressRows } from '../src/lib/firestoreSync.ts';

const row = (id: string, userId: string, currentPage: number) => ({
  id,
  userId,
  bookId: 'b1',
  currentPage,
  status: 'READING' as const,
  updatedAt: '2026-01-01',
});

test('diffSyncDocs reports only new and edited docs', () => {
  const baseline = diffSyncDocs(undefined, [
    { id: 'a', data: { n: 1 } },
    { id: 'b', data: { n: 2 } },
  ]).next;

  const { changed, next } = diffSyncDocs(baseline, [
    { id: 'a', data: { n: 1 } },
    { id: 'b', data: { n: 3 } },
    { id: 'c', data: { n: 4 } },
  ]);

  assert.deepEqual(changed.map((d) => d.id), ['b', 'c']);
  assert.deepEqual([...next.keys()], ['a', 'b', 'c']);
});

test('diffSyncDocs does not rewrite a sent notification on the next run', () => {
  const docs = [{ id: 'n1', data: { userId: 'u2', fromUserId: 'u1', read: false } }];
  const first = diffSyncDocs(undefined, docs);
  assert.equal(first.changed.length, 1);
  assert.deepEqual(diffSyncDocs(first.next, docs).changed, []);
});

test('mergeProgressRows keeps own local rows and takes fetched rows for others', () => {
  const prev = [row('mine', 'u1', 50), row('theirs', 'u2', 10)];
  const merged = mergeProgressRows(
    prev,
    [row('mine', 'u1', 5), row('theirs', 'u2', 90), row('new', 'u3', 7)],
    'u1'
  );

  assert.deepEqual(
    merged.map((p) => [p.id, p.currentPage]),
    [['mine', 50], ['theirs', 90], ['new', 7]]
  );
});

test('mergeProgressRows returns the same reference when there are no rows', () => {
  const prev = [row('mine', 'u1', 50)];
  assert.equal(mergeProgressRows(prev, [], 'u1'), prev);
});
