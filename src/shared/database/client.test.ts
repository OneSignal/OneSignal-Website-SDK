import { APP_ID, EXTERNAL_ID, ONESIGNAL_ID } from '__test__/constants';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { SubscriptionType } from '../subscriptions/constants';
import { closeDb, db, getDb, isReadwriteWedged } from './client';
import { DATABASE_NAME, VERSION } from './constants';
import type * as idbLite from './idb-lite';
import { wrapRequest } from './idb-lite';
import type { IndexedDBSchema } from './types';

let terminatedCallback = vi.hoisted(() => vi.fn(() => false));
const openFn = vi.hoisted(() => vi.fn());

vi.mock('./idb-lite', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof idbLite;
  return {
    ...actual,
    openDB: openFn.mockImplementation((name, version, callbacks) => {
      terminatedCallback = callbacks!.terminated!;
      return actual.openDB(name, version, callbacks);
    }),
  };
});

beforeEach(async () => {
  await closeDb();
  await wrapRequest(indexedDB.deleteDatabase(DATABASE_NAME));
});

describe('general', () => {
  const values: IndexedDBSchema['Options']['value'][] = [
    { key: 'defaultIcon', value: 'icon' },
    { key: 'defaultTitle', value: 'title' },
    { key: 'userConsent', value: true },
  ];

  test('should set _isNewVisitor to true if OneSignal is defined', async () => {
    (global as any).OneSignal = {
      _isNewVisitor: false,
    };
    const OneSignal = (global as any).OneSignal;
    await getDb();
    expect(OneSignal._isNewVisitor).toBe(true);
  });

  test('should not set _isNewVisitor when upgrading an existing db', async () => {
    await getDb(VERSION - 1);
    await closeDb();
    (global as any).OneSignal = { _isNewVisitor: false };
    await getDb();
    expect((global as any).OneSignal._isNewVisitor).toBe(false);
  });

  test('can get 1 or all values', async () => {
    const db = await getDb();
    for (const value of values) {
      await db.put('Options', value);
    }

    const retrievedValue = await db.get('Options', 'userConsent');
    expect(retrievedValue).toEqual({
      key: 'userConsent',
      value: true,
    });

    const retrievedValues = await db.getAll('Options');
    expect(retrievedValues).toEqual(values);
  });

  test('can set/update a value', async () => {
    const db = await getDb();
    await db.put('Options', { key: 'userConsent', value: 'optionsValue' });
    const retrievedValue = await db.get('Options', 'userConsent');
    expect(retrievedValue).toEqual({
      key: 'userConsent',
      value: 'optionsValue',
    });

    // can update value
    await db.put('Options', { key: 'userConsent', value: 'optionsValue2' });
    const retrievedValue2 = await db.get('Options', 'userConsent');
    expect(retrievedValue2).toEqual({
      key: 'userConsent',
      value: 'optionsValue2',
    });

    await expect(
      // @ts-expect-error - for testing invalid value
      db.put('Options', ''),
    ).rejects.toThrow('Data provided to an operation does not meet requirements.');
  });

  test('can remove a value', async () => {
    const db = await getDb();
    for (const value of values) {
      await db.put('Options', value);
    }

    // can remove a single value
    await db.delete('Options', 'userConsent');
    const retrievedValue = await db.get('Options', 'userConsent');
    expect(retrievedValue).toBeUndefined();

    // can remove remaining values
    await db.clear('Options');
    const retrievedValues = await db.getAll('Options');
    expect(retrievedValues).toEqual([]);

    // resolves undefined if key does not exist
    await expect(
      // @ts-expect-error - using invalid key for testing
      db.delete('Options', 'non-existent-key'),
    ).resolves.toBeUndefined();
  });
});

describe('migrations', () => {
  describe('v5', () => {
    test('can to write to new v5 tables', async () => {
      const db = await getDb();
      const result = await db.put('Outcomes.NotificationClicked', {
        appId: APP_ID,
        notificationId: '1',
        timestamp: 1,
      });
      expect(result).toEqual('1');

      const result2 = await db.put('Outcomes.NotificationReceived', {
        appId: APP_ID,
        notificationId: '1',
        timestamp: 1,
      });
      expect(result2).toEqual('1');
    });

    // Tests NotificationClicked records migrate over from a v15 SDK version
    test('migrates notificationId type records into Outcomes.NotificationClicked', async () => {
      const db = await getDb(4);

      await db.put('NotificationClicked', { notificationId: '1' });
      await db.put('NotificationClicked', { notificationId: '2' });
      await closeDb();

      const db2 = await getDb(5);
      const result = await db2.getAll('Outcomes.NotificationClicked');
      expect(result).toEqual([
        { appId: undefined, notificationId: '1', timestamp: undefined },
        { appId: undefined, notificationId: '2', timestamp: undefined },
      ]);

      // old table should be removed
      expect(db2.objectStoreNames).not.toContain('NotificationClicked');
    });

    // Tests NotificationReceived records migrate over from a v15 SDK version
    test('migrates notificationId type records into Outcomes.NotificationReceived', async () => {
      const db = await getDb(4);
      await db.put('NotificationReceived', {
        appId: APP_ID,
        notificationId: '1',
        timestamp: 1,
      });
      await db.put('NotificationReceived', {
        appId: APP_ID,
        notificationId: '2',
        timestamp: 1,
      });
      await closeDb();

      const db2 = await getDb(5);
      const result = await db2.getAll('Outcomes.NotificationReceived');
      expect(result).toEqual([
        { appId: APP_ID, notificationId: '1', timestamp: 1 },
        { appId: APP_ID, notificationId: '2', timestamp: 1 },
      ]);

      // old table should be removed
      expect(db2.objectStoreNames).not.toContain('NotificationReceived');
    });

    // Tests records coming from a broken SDK (160000.beta4 to 160000) and upgrading to fixed v5 db
    test('migrates notification.id type records into Outcomes.NotificationClicked', async () => {
      // 1. Put the db's schema into the broken v4 state that SDK v16000000 had
      const openDbRequest = indexedDB.open(DATABASE_NAME, 4);
      const dbOpenPromise = new Promise((resolve) => {
        openDbRequest.onsuccess = resolve;
      });
      const dbUpgradePromise = new Promise<void>((resolve) => {
        openDbRequest.onupgradeneeded = () => {
          const db = openDbRequest.result;
          db.createObjectStore('NotificationClicked', {
            keyPath: 'notification.id',
          });
          db.createObjectStore('NotificationReceived', {
            keyPath: 'notificationId',
          });
          resolve();
        };
      });
      await Promise.all([dbOpenPromise, dbUpgradePromise]);

      // 2. Put a record into the DB with the old schema
      openDbRequest.result
        .transaction(['NotificationClicked'], 'readwrite')
        .objectStore('NotificationClicked')
        .put({ notification: { id: '1' } });
      openDbRequest.result.close();

      // 3. Open the DB with the OneSignal IndexedDb class
      const db2 = await getDb(5);
      const result = await db2.getAll('Outcomes.NotificationClicked');
      // 4. Expect the that data is brought over to the new table.
      expect(result).toEqual([{ appId: undefined, notificationId: '1', timestamp: undefined }]);
    });
  });

  describe('v6', () => {
    const populateLegacySubscriptions = async (db: Awaited<ReturnType<typeof getDb>>) => {
      await db.put('emailSubscriptions', {
        modelId: '1',
        modelName: 'emailSubscriptions',
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._Email,
        token: 'email-token',
      });
      await db.put('pushSubscriptions', {
        modelId: '2',
        modelName: 'pushSubscriptions',
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._ChromePush,
        token: 'push-token',
      });
      await db.put('smsSubscriptions', {
        modelId: '3',
        modelName: 'smsSubscriptions',
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._SMS,
        token: 'sms-token',
      });
    };

    const migratedSubscriptions = {
      email: {
        modelId: '1',
        modelName: 'subscriptions',
        externalId: undefined,
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._Email,
        token: 'email-token',
      },
      push: {
        modelId: '2',
        modelName: 'subscriptions',
        externalId: undefined,
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._ChromePush,
        token: 'push-token',
      },
      sms: {
        modelId: '3',
        modelName: 'subscriptions',
        externalId: undefined,
        onesignalId: ONESIGNAL_ID,
        type: SubscriptionType._SMS,
        token: 'sms-token',
      },
    };

    test('can write to new subscriptions table', async () => {
      const db = await getDb();
      const result = await db.put('subscriptions', {
        modelId: '1',
        modelName: 'subscriptions',
        onesignalId: '1',
        type: 'email',
        token: 'token',
      });
      expect(result).toEqual('1');
    });

    test('migrates v5 email, push, sms subscriptions records to v6 subscriptions record', async () => {
      const db = await getDb(5);
      await populateLegacySubscriptions(db);
      await closeDb();

      const db2 = await getDb(6);
      const result = await db2.getAll('subscriptions');
      expect(result).toEqual([
        migratedSubscriptions.email,
        migratedSubscriptions.push,
        migratedSubscriptions.sms,
      ]);

      // old tables should be removed
      const oldTableNames = ['emailSubscriptions', 'pushSubscriptions', 'smsSubscriptions'];
      for (const tableName of oldTableNames) {
        expect(db2.objectStoreNames).not.toContain(tableName);
      }
    });

    test('migrates v5 email, push, sms subscriptions records of logged in user to v6 subscriptions record with external id', async () => {
      const db = await getDb(5);
      await populateLegacySubscriptions(db);
      // user is logged in
      // @ts-expect-error - for testing legacy migration
      await db.put('identity', {
        modelId: '4',
        modelName: 'identity',
        onesignalId: ONESIGNAL_ID,
        externalId: EXTERNAL_ID,
      });
      await closeDb();

      const db2 = await getDb(6);
      const result = await db2.getAll('subscriptions');
      expect(result).toEqual([
        {
          ...migratedSubscriptions.email,
          externalId: EXTERNAL_ID,
        },
        {
          ...migratedSubscriptions.push,
          externalId: EXTERNAL_ID,
        },
        {
          ...migratedSubscriptions.sms,
          externalId: EXTERNAL_ID,
        },
      ]);
    });
  });

  describe('v8', () => {
    test('adds the session request stores and keeps existing data', async () => {
      const db = await getDb(7);
      await db.put('Options', { key: 'userConsent', value: true });
      await db.put('operations', { modelId: 'op-1', modelName: 'operations', name: 'login-user' });
      await closeDb();

      const db2 = await getDb(8);
      expect(db2.objectStoreNames).toContain('SessionRequests');
      expect(db2.objectStoreNames).toContain('SessionRequestStates');
      expect(await db2.get('Options', 'userConsent')).toEqual({ key: 'userConsent', value: true });
      expect(await db2.getAll('operations')).toEqual([
        { modelId: 'op-1', modelName: 'operations', name: 'login-user' },
      ]);

      const request = {
        id: 'request-1',
        order: 1,
        kind: 'create',
        appId: APP_ID,
        sessionId: 'session-1',
        onesignalId: ONESIGNAL_ID,
        subscriptionId: 'subscription-1',
        idempotencyKey: 'key-1',
        enqueuedAt: 1,
        attempts: 0,
        notBefore: 0,
        subscriptionType: SubscriptionType._ChromePush,
        startTime: 1,
      } as const;
      expect(await db2.put('SessionRequests', request)).toBe('request-1');
      expect(await db2.get('SessionRequests', 'request-1')).toEqual(request);

      const state = { sessionId: 'session-1', serverSessionId: 'server-1', createdAt: 1 };
      expect(await db2.put('SessionRequestStates', state)).toBe('session-1');
    });
  });
});

describe('version changes', () => {
  const openRaw = (version?: number) => wrapRequest(indexedDB.open(DATABASE_NAME, version));

  test('closes and reopens so a newer version can upgrade', async () => {
    await getDb();
    await db.put('Options', { key: 'userConsent', value: true });

    const newer = await openRaw(VERSION + 1);
    expect(newer.version).toBe(VERSION + 1);
    newer.close();

    expect(await db.get('Options', 'userConsent')).toEqual({ key: 'userConsent', value: true });
  });

  test('opens a db already upgraded by a newer version', async () => {
    await getDb();
    await db.put('Options', { key: 'userConsent', value: true });
    await closeDb();
    (await openRaw(VERSION + 1)).close();

    const _db = await getDb();
    expect(await _db.get('Options', 'userConsent')).toEqual({ key: 'userConsent', value: true });
  });
});

describe('db timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('clears the timeout when a write resolves before it fires', async () => {
    await getDb();
    await db.put('Options', { key: 'userConsent', value: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  test('trips circuit breaker on a wedged write and short-circuits every op, reads included', async () => {
    expect(isReadwriteWedged()).toBe(false);

    const _db = await getDb();
    const realPut = _db.put.bind(_db);
    vi.spyOn(_db, 'put').mockImplementation(((s: string, v: unknown) => {
      if (s === 'operations') return new Promise(() => {});
      return realPut(s as Parameters<typeof realPut>[0], v as never);
    }) as typeof _db.put);

    const first = db.put('operations', {
      modelId: '1',
      modelName: 'operations',
      name: 'create-subscription',
    });
    await vi.advanceTimersByTimeAsync(2001);
    expect(await first).toBeUndefined();
    expect(isReadwriteWedged()).toBe(true);

    // Once wedged, writes to any store short-circuit to a no-op.
    expect(await db.put('Options', { key: 'lastPushId', value: 'x' })).toBeUndefined();
    expect(await db.put('Ids', { type: 'appId', id: 'A' })).toBeUndefined();
    expect(await db.delete('Options', 'lastPushId')).toBeUndefined();

    // A wedged write leaves the IndexedDB txn open and blocks same-store reads,
    // so reads must short-circuit too: get -> undefined, getAll -> []. Without
    // this, init() hangs on the first post-wedge read of the wedged store.
    expect(await db.get('Ids', 'appId')).toBeUndefined();
    expect(await db.getAll('Options')).toEqual([]);
  });
});

test('should reopen db when terminated', async () => {
  vi.resetModules();
  openFn.mockClear();

  const { db } = await vi.importActual<typeof import('./client')>('./client');
  expect(openFn).toHaveBeenCalledTimes(1); // initial open

  await db.put('Options', { key: 'userConsent', value: true });

  // real world db.close() will trigger the terminated callback
  terminatedCallback();

  // terminate callback should reopen the db
  expect(openFn).toHaveBeenCalledTimes(2);

  expect(await db.get('Options', 'userConsent')).toEqual({
    key: 'userConsent',
    value: true,
  });
});

describe('reopen after versionchange', () => {
  const freshClient = async () => {
    vi.resetModules();
    openFn.mockClear();
    const client = await vi.importActual<typeof import('./client')>('./client');
    const raw: IDBDatabase = await openFn.mock.results[0].value;
    return { client, raw };
  };

  test('recovers when the reopen fails', async () => {
    const { client } = await freshClient();
    await client.db.put('Options', { key: 'userConsent', value: true });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    openFn.mockImplementationOnce(() => Promise.reject(new DOMException('', 'UnknownError')));

    openFn.mock.calls[0][2].versionchange();
    await expect(client.dbPromise).rejects.toThrow();

    const consent = { key: 'userConsent', value: true };
    expect(
      await Promise.all([client.db.get('Options', 'userConsent'), client.db.getAll('Options')]),
    ).toEqual([consent, [consent]]);
    // initial open, failed reopen, one shared retry
    expect(openFn).toHaveBeenCalledTimes(3);
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    await client.closeDb();
  });

  test('short-circuits while the reopen waits on a wedged txn', async () => {
    const { client, raw } = await freshClient();
    // Keep a readwrite txn open, like the WebKit stall, so close() stays pending.
    let stalled = true;
    const store = raw.transaction('Options', 'readwrite').objectStore('Options');
    const spin = () => {
      if (stalled) store.get('x').onsuccess = spin;
    };
    spin();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(await client.dbPromise, 'put').mockReturnValue(new Promise(() => {}));
    const first = client.db.put('Options', { key: 'userConsent', value: true });
    await vi.advanceTimersByTimeAsync(2001);
    await first;
    vi.useRealTimers();
    expect(client.isReadwriteWedged()).toBe(true);

    const newer = indexedDB.open(DATABASE_NAME, VERSION + 1);
    while (openFn.mock.calls.length === 1) await new Promise((r) => setImmediate(r));

    expect(await client.db.get('Options', 'userConsent')).toBeUndefined();

    stalled = false;
    (await wrapRequest(newer)).close();
    await client.closeDb();
  });
});

describe('update', () => {
  const consent = { key: 'userConsent' as const, value: true };
  // A fresh module, because the db timeout tests leave the shared one wedged.
  let db: (typeof import('./client'))['db'];

  beforeEach(async () => {
    vi.resetModules();
    ({ db } = await vi.importActual<typeof import('./client')>('./client'));
  });

  test('writes the value the callback returns', async () => {
    await db.put('Options', consent);

    await db.update('Options', 'userConsent', (current) => current && { ...current, value: false });

    expect(await db.get('Options', 'userConsent')).toEqual({ key: 'userConsent', value: false });
  });

  test('writes nothing when the callback returns undefined', async () => {
    await db.put('Options', consent);

    await db.update('Options', 'userConsent', () => undefined);

    expect(await db.get('Options', 'userConsent')).toEqual(consent);
  });

  test('a delete that starts during the update is not undone', async () => {
    await db.put('Options', consent);

    const update = db.update(
      'Options',
      'userConsent',
      (current) => current && { ...current, value: false },
    );
    const remove = db.delete('Options', 'userConsent');
    await Promise.all([update, remove]);

    expect(await db.get('Options', 'userConsent')).toBeUndefined();
  });
});
