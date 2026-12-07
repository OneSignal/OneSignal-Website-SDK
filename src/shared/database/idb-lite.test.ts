import { expect, test } from 'vite-plus/test';

import { wrapDb, wrapRequest } from './idb-lite';

test('update rejects with the request error when the put fails', async () => {
  const open = indexedDB.open('dbg-update', 1);
  open.onupgradeneeded = () => {
    const store = open.result.createObjectStore('items', { keyPath: 'id' });
    store.createIndex('email', 'email', { unique: true });
  };
  const raw = await wrapRequest(open);
  const db = wrapDb<{ items: { key: string; value: { id: string; email: string } } }>(raw);
  await db.put('items', { id: 'a', email: 'x@example.com' });
  await db.put('items', { id: 'b', email: 'y@example.com' });

  const result = await db
    .update('items', 'b', (current) => current && { ...current, email: 'x@example.com' })
    .then(
      () => 'resolved',
      (e: unknown) => (e === null ? 'null' : (e as DOMException).name),
    );

  expect(result).toBe('ConstraintError');
});
