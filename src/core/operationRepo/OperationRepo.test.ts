import { APP_ID, EXTERNAL_ID, ONESIGNAL_ID, SUB_ID } from '__test__/constants';
import { JwtRequirement } from 'src/shared/config/jwtRequirement';
import { clearAll, db } from 'src/shared/database/client';
import type { IndexedDBSchema } from 'src/shared/database/types';
import { OperationFailedError, RetryLimitError } from 'src/shared/errors/common';
import { delay as delaySpy } from 'src/shared/helpers/general';
import { setConsentRequired, setJwtRequirement } from 'src/shared/helpers/localStorage';
import Log from 'src/shared/libraries/Log';
import { IDManager } from 'src/shared/managers/IDManager';
import { NotificationType, SubscriptionType } from 'src/shared/subscriptions/constants';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vite-plus/test';

import { JwtTokenStore } from '../JwtTokenStore';
import { OperationModelStore } from '../modelRepo/OperationModelStore';
import { SubscriptionModel } from '../models/SubscriptionModel';
import { IdentityModelStore } from '../modelStores/IdentityModelStore';
import { SubscriptionModelStore } from '../modelStores/SubscriptionModelStore';
import { CreateSubscriptionOperation } from '../operations/CreateSubscriptionOperation';
import { DeleteSubscriptionOperation } from '../operations/DeleteSubscriptionOperation';
import { LoginUserOperation } from '../operations/LoginUserOperation';
import {
  GroupComparisonType,
  type GroupComparisonValue,
  Operation as OperationBase,
} from '../operations/Operation';
import { SetAliasOperation } from '../operations/SetAliasOperation';
import { SetPropertyOperation } from '../operations/SetPropertyOperation';
import { TransferSubscriptionOperation } from '../operations/TransferSubscriptionOperation';
import { UpdateSubscriptionOperation } from '../operations/UpdateSubscriptionOperation';
import { ExecutionResult, type IOperationExecutor } from '../types/operation';
import {
  OP_REPO_BASE_FAIL_RETRY_BACKOFF,
  OP_REPO_MAX_FAIL_RETRY_BACKOFF,
  OP_REPO_MAX_RETRY_AFTER,
  OP_REPO_MAX_WAITER_RETRIES,
  OP_REPO_POST_CREATE_DELAY,
} from './constants';
import { NewRecordsState } from './NewRecordsState';
import { OperationRepo, type OperationQueueItem } from './OperationRepo';

vi.mock('src/shared/helpers/general', async (importOriginal) => {
  const mod = await importOriginal<typeof import('src/shared/helpers/general')>();
  return { ...mod, delay: vi.fn(() => Promise.resolve()) };
});

vi.spyOn(Log, '_error').mockImplementation((msg) => {
  if (typeof msg === 'string' && msg.includes('Operation execution failed')) return '';
  return msg;
});

// for the sake of testing, we want to use a simple mock operation and execturo
vi.spyOn(OperationModelStore.prototype, '_create').mockImplementation(() => {
  return null;
});

let mockOperationModelStore: OperationModelStore;
let jwtTokenStore: JwtTokenStore;
let identityModelStore: IdentityModelStore;
let subscriptionModelStore: SubscriptionModelStore;

const executeOps = async (opRepo: OperationRepo) => {
  await opRepo._loadSavedOperations();
  const ops = opRepo._getNextOps(0);
  if (ops) await opRepo._executeOperations(ops);
};

const isConsentRequired = vi.hoisted(() => vi.fn(() => false));

vi.mock('src/shared/database/config', () => ({
  isConsentRequired: isConsentRequired,
}));

describe('OperationRepo', () => {
  let opRepo: OperationRepo;

  const getGroupedOp = () => [
    new Operation('1', GroupComparisonType._Create, 'abc'),
    new Operation('2', GroupComparisonType._Create, 'abc'),
  ];

  beforeEach(() => {
    localStorage.clear();
    setConsentRequired(false);
    setJwtRequirement(JwtRequirement._NotRequired);

    mockOperationModelStore = new OperationModelStore();
    jwtTokenStore = new JwtTokenStore();
    identityModelStore = new IdentityModelStore();
    subscriptionModelStore = new SubscriptionModelStore();
    opRepo = new OperationRepo(
      [mockExecutor],
      mockOperationModelStore,
      new NewRecordsState(),
      jwtTokenStore,
      identityModelStore,
      subscriptionModelStore,
    );
  });

  afterEach(async () => {
    opRepo._pause();
    await clearAll();
  });

  describe('Enqueue/Load Operations', () => {
    test('can enqueue and load cached operations', async () => {
      const cachedOperations = [new Operation('2'), new Operation('3')];
      mockOperationModelStore._add(cachedOperations[0]);
      mockOperationModelStore._add(cachedOperations[1]);

      opRepo._enqueue(mockOperation);
      expect(opRepo._queue).toEqual([
        {
          operation: mockOperation,
          bucket: 0,
          retries: 0,
        },
      ]);

      // cached operations are added to the front of the queue and should maintain order
      await opRepo._loadSavedOperations();
      expect(opRepo._queue).toEqual([
        {
          operation: cachedOperations[0],
          bucket: 0,
          retries: 0,
        },
        {
          operation: cachedOperations[1],
          bucket: 0,
          retries: 0,
        },
        {
          operation: mockOperation,
          bucket: 0,
          retries: 0,
        },
      ]);
    });

    test('enqueue should persist operations in IndexedDb', async () => {
      await opRepo._loadSavedOperations();

      const op1 = new SetAliasOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        label: 'some-label',
        value: 'some-value',
      });
      opRepo._enqueue(op1);

      const op2 = new CreateSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        token: 'some-token',
        type: SubscriptionType._ChromePush,
        subscriptionId: SUB_ID,
      });
      opRepo._enqueue(op2);
      expect(mockOperationModelStore._list()).toEqual([op1, op2]);

      // persist happens in the background, so we need to wait for it to complete
      let ops: IndexedDBSchema['operations']['value'][] = [];
      await vi.waitUntil(async () => {
        ops = await db.getAll('operations');
        return ops.length === 2;
      });

      // IndexedDB returns operations in a random order
      ops = ops.sort((a, b) => a.name.localeCompare(b.name));

      expect(ops).toEqual([
        {
          ...op2.toJSON(),
          modelId: op2._modelId,
          modelName: 'operations',
        },
        {
          ...op1.toJSON(),
          modelId: op1._modelId,
          modelName: 'operations',
        },
      ]);
    });

    test('IndexedDb returns saved operations in enqueue order', async () => {
      await opRepo._loadSavedOperations();

      const random = vi.spyOn(Math, 'random');
      const ops = Array.from({ length: 20 }, (_, i) => {
        random.mockReturnValue(0.99 - i * 0.04);
        return new SetAliasOperation({
          appId: APP_ID,
          onesignalId: ONESIGNAL_ID,
          label: `label-${i}`,
          value: 'value',
        });
      });
      random.mockRestore();
      ops.forEach((op) => opRepo._enqueue(op));

      let saved: IndexedDBSchema['operations']['value'][] = [];
      await vi.waitUntil(async () => {
        saved = await db.getAll('operations');
        return saved.length === ops.length;
      });
      expect(saved.map((op) => op.modelId)).toEqual(ops.map((op) => op._modelId));
    });

    test('IndexedDb returns operations from an older SDK before new operations', async () => {
      const oldOp = new SetAliasOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        label: 'old',
        value: 'value',
      });
      await db.put('operations', {
        ...oldOp.toJSON(),
        modelId: 'zzzzzzzzzzz',
        modelName: 'operations',
      });
      await opRepo._loadSavedOperations();

      const newOp = new SetAliasOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        label: 'new',
        value: 'value',
      });
      opRepo._enqueue(newOp);

      let saved: IndexedDBSchema['operations']['value'][] = [];
      await vi.waitUntil(async () => {
        saved = await db.getAll('operations');
        return saved.length === 2;
      });
      expect(saved.map((op) => op.modelId)).toEqual(['zzzzzzzzzzz', newOp._modelId]);
    });

    test('operations can be loaded from IndexedDb on start', async () => {
      const op = new SetAliasOperation();
      const op2 = new CreateSubscriptionOperation();
      await db.put('operations', {
        ...op.toJSON(),
        modelId: '1',
        modelName: 'operations',
      });
      await db.put('operations', {
        ...op2.toJSON(),
        modelId: '2',
        modelName: 'operations',
      });

      await opRepo._loadSavedOperations();

      const list = await db.getAll('operations');
      expect(list).toEqual([
        {
          ...op.toJSON(),
          modelId: '1',
          modelName: 'operations',
        },
        {
          ...op2.toJSON(),
          modelId: '2',
          modelName: 'operations',
        },
      ]);
    });
  });

  test('containsInstanceOf', () => {
    class MyOperation extends Operation {
      constructor() {
        super('id1');
      }
    }

    class MyOperation2 extends MyOperation {}

    opRepo._enqueue(new MyOperation());

    expect(opRepo._containsInstanceOf(MyOperation)).toBe(true);
    expect(opRepo._containsInstanceOf(MyOperation2)).toBe(false);
  });

  test('operations should be processed after start call', async () => {
    await opRepo._start();
    opRepo._enqueue(mockOperation);

    expect(opRepo._queue.length).toBe(1);

    await vi.waitUntil(() => opRepo._queue.length === 0, { timeout: 3000 });
    expect(opRepo._queue.length).toBe(0);
  });

  const ownedBy = (op: Operation, externalId: string) => {
    op._setProperty('externalId', externalId);
    return op;
  };

  describe('anonymous operation purge on start', () => {
    // Seeds the store before _start so _loadSavedOperations picks the operations up,
    // the same as rows persisted by an earlier session.
    const seedSaved = (...ops: OperationBase[]) =>
      ops.forEach((op) => mockOperationModelStore._add(op));
    const queued = () => opRepo._queue.map((item) => item.operation);

    beforeEach(() => {
      identityModelStore._model._externalId = EXTERNAL_ID;
    });

    test('IV active: drops anonymous operations from the queue and the store, spares identified ones', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const anonymous = new Operation('anon');
      const anonymousLogin = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const identified = ownedBy(new Operation('owned'), EXTERNAL_ID);
      seedSaved(anonymous, anonymousLogin, identified);

      await opRepo._start();

      expect(queued()).toEqual([identified]);
      expect(mockOperationModelStore._list()).toEqual([identified]);
    });

    test('IV active: keeps an anonymous operation that needs no JWT', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const remove = new DeleteSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });
      seedSaved(new Operation('anon'), remove);

      await opRepo._start();

      expect(queued()).toEqual([remove]);
      expect(mockOperationModelStore._list()).toEqual([remove]);
    });

    test('IV active: drops an anonymous operation that needs no JWT when its user id is local', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const remove = new DeleteSubscriptionOperation({
        appId: APP_ID,
        onesignalId: IDManager._createLocalId(),
        subscriptionId: SUB_ID,
      });
      seedSaved(remove);

      await opRepo._start();

      expect(queued()).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
    });

    test('IV active: clears existingOnesignalId on a surviving LoginUserOperation', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const localId = IDManager._createLocalId();
      const login = new LoginUserOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        externalId: EXTERNAL_ID,
        existingOnesignalId: localId,
      });
      seedSaved(login);
      expect(login._canStartExecute).toBe(false);

      await opRepo._start();

      expect(queued()).toEqual([login]);
      expect(login._existingOnesignalId).toBeUndefined();
      expect(login._canStartExecute).toBe(true);
      expect(login.toJSON()).not.toHaveProperty('existingOnesignalId');
    });

    test('IV active: the purge runs after saved operations load', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const loadSpy = vi.spyOn(opRepo, '_loadSavedOperations');
      const removeSpy = vi.spyOn(mockOperationModelStore, '_remove');
      seedSaved(new Operation('anon'));

      await opRepo._start();

      expect(removeSpy).toHaveBeenCalledOnce();
      expect(loadSpy.mock.invocationCallOrder[0]).toBeLessThan(
        removeSpy.mock.invocationCallOrder[0],
      );
    });

    test('IV inactive: nothing is purged and existingOnesignalId is kept', async () => {
      const localId = IDManager._createLocalId();
      const anonymous = new Operation('anon');
      const anonymousLogin = new LoginUserOperation({ appId: APP_ID, onesignalId: localId });
      const login = new LoginUserOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        externalId: EXTERNAL_ID,
        existingOnesignalId: localId,
      });
      seedSaved(anonymous, anonymousLogin, login);

      await opRepo._start();

      expect(queued()).toEqual([anonymous, anonymousLogin, login]);
      expect(login._existingOnesignalId).toBe(localId);
    });
  });

  describe('operations with a local id that no queued operation creates', () => {
    const seedSaved = (...ops: OperationBase[]) =>
      ops.forEach((op) => mockOperationModelStore._add(op));
    const queued = () => opRepo._queue.map((item) => item.operation);
    const setCurrentUser = (onesignalId: string, externalId?: string) => {
      identityModelStore._model._onesignalId = onesignalId;
      identityModelStore._model._externalId = externalId;
    };
    const setTag = (onesignalId: string, externalId?: string) =>
      new SetPropertyOperation({
        appId: APP_ID,
        onesignalId,
        externalId,
        property: 'tags',
        value: { g: '1' },
      });
    const login = (onesignalId: string, externalId?: string) =>
      new LoginUserOperation({ appId: APP_ID, onesignalId, externalId });

    test('start: removes an operation of an earlier user', async () => {
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      seedSaved(setTag(IDManager._createLocalId(), 'earlier-user'));

      await opRepo._start();

      expect(queued()).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
    });

    test('start: keeps an operation while a login for its local id is queued', async () => {
      const localId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      const tag = setTag(localId, 'earlier-user');
      const earlierLogin = login(localId, 'earlier-user');
      seedSaved(earlierLogin, tag);

      await opRepo._start();

      expect(queued()).toEqual([earlierLogin, tag]);
    });

    test('start: enqueues a login for the current user so its operations can send', async () => {
      const localId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      const tag = setTag(localId, EXTERNAL_ID);
      seedSaved(tag);

      await opRepo._start();

      const [first, second] = queued();
      expect(first).toBe(tag);
      expect(second).toBeInstanceOf(LoginUserOperation);
      expect(second).toMatchObject({ _onesignalId: localId, _externalId: EXTERNAL_ID });
      expect(mockOperationModelStore._list()).toEqual([tag, second]);
    });

    test('start: keeps the operations of an anonymous current user and enqueues no login', async () => {
      const localId = IDManager._createLocalId();
      setCurrentUser(localId);
      const tag = setTag(localId);
      seedSaved(tag);

      await opRepo._start();

      expect(queued()).toEqual([tag]);
    });

    test('start: removes subscription operations whose create operation is gone', async () => {
      const lostUserId = IDManager._createLocalId();
      const lostSubId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      const create = new CreateSubscriptionOperation({
        appId: APP_ID,
        onesignalId: lostUserId,
        token: 'some-token',
        type: SubscriptionType._Email,
        subscriptionId: lostSubId,
      });
      const transfer = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        externalId: EXTERNAL_ID,
        subscriptionId: lostSubId,
      });
      seedSaved(create, transfer);

      await opRepo._start();

      expect(queued()).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
    });

    const addEmailModel = (subscriptionId: string) => {
      const model = new SubscriptionModel();
      model._mergeData({
        id: subscriptionId,
        type: SubscriptionType._Email,
        token: 'user@example.com',
        enabled: true,
        notification_types: NotificationType._Subscribed,
      });
      subscriptionModelStore._add(model);
    };
    const emailCreate = (onesignalId: string, subscriptionId: string, externalId?: string) =>
      new CreateSubscriptionOperation({
        appId: APP_ID,
        onesignalId,
        externalId,
        token: 'user@example.com',
        type: SubscriptionType._Email,
        subscriptionId,
      });
    const expectCreateFor = (op: OperationBase, subscriptionId: string) => {
      expect(op).toBeInstanceOf(CreateSubscriptionOperation);
      expect(op).toMatchObject({
        _appId: APP_ID,
        _onesignalId: ONESIGNAL_ID,
        _externalId: EXTERNAL_ID,
        _subscriptionId: subscriptionId,
        type: SubscriptionType._Email,
        token: 'user@example.com',
        enabled: true,
        notification_types: NotificationType._Subscribed,
      });
    };

    test('start: enqueues a create for the current user when the create of an earlier user is gone', async () => {
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(emailCreate(IDManager._createLocalId(), subscriptionId, 'earlier-user'));

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expectCreateFor(queued()[0], subscriptionId);
      expect(mockOperationModelStore._list()).toEqual(queued());
    });

    test('start: enqueues no create when a queued transfer of the current user still sends the subscription', async () => {
      const localId = IDManager._createLocalId();
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      const switchLogin = login(localId, EXTERNAL_ID);
      const transfer = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: localId,
        externalId: EXTERNAL_ID,
        subscriptionId,
      });
      seedSaved(
        emailCreate(IDManager._createLocalId(), subscriptionId, 'earlier-user'),
        switchLogin,
        transfer,
      );

      await opRepo._start();

      expect(queued()).toEqual([switchLogin, transfer]);
    });

    test('start: enqueues a login for a local current user that gets the create of an earlier user', async () => {
      const currentId = IDManager._createLocalId();
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(currentId, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(emailCreate(IDManager._createLocalId(), subscriptionId, 'earlier-user'));

      await opRepo._start();

      const batch = opRepo._getNextOps(Infinity)?.map((item) => item.operation);
      expect(batch).toHaveLength(2);
      expect(batch?.[0]).toBeInstanceOf(LoginUserOperation);
      expect(batch?.[0]).toMatchObject({ _onesignalId: currentId, _externalId: EXTERNAL_ID });
      expect(batch?.[1]).toBeInstanceOf(CreateSubscriptionOperation);
      expect(batch?.[1]).toMatchObject({
        _onesignalId: currentId,
        _subscriptionId: subscriptionId,
      });
    });

    test('start: IV active: enqueues a create for the current user when the create of an earlier user with no token is removed', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(emailCreate('earlier-onesignal-id', subscriptionId, 'earlier-user'));

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expectCreateFor(queued()[0], subscriptionId);
    });

    test('start: IV active: enqueues a create for the current user when the anonymous create of an earlier user is purged', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(emailCreate('earlier-onesignal-id', subscriptionId));

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expectCreateFor(queued()[0], subscriptionId);
    });

    test('start: the create for the current user has the push keys of the model', async () => {
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      const model = new SubscriptionModel();
      model._mergeData({
        id: subscriptionId,
        type: SubscriptionType._ChromePush,
        token: 'push-token',
        enabled: true,
        notification_types: NotificationType._Subscribed,
        web_auth: 'push-auth',
        web_p256: 'push-p256',
      });
      subscriptionModelStore._add(model);
      seedSaved(
        new CreateSubscriptionOperation({
          appId: APP_ID,
          onesignalId: IDManager._createLocalId(),
          externalId: 'earlier-user',
          subscriptionId,
          type: SubscriptionType._ChromePush,
          token: 'push-token',
        }),
      );

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expect(queued()[0]).toMatchObject({
        _onesignalId: ONESIGNAL_ID,
        token: 'push-token',
        web_auth: 'push-auth',
        web_p256: 'push-p256',
      });
    });

    test('start: enqueues a create for the current user in place of its transfer when the create of an earlier user is gone', async () => {
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(
        emailCreate(IDManager._createLocalId(), subscriptionId, 'earlier-user'),
        new TransferSubscriptionOperation({
          appId: APP_ID,
          onesignalId: ONESIGNAL_ID,
          externalId: EXTERNAL_ID,
          subscriptionId,
        }),
      );

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expectCreateFor(queued()[0], subscriptionId);
    });

    test('start: enqueues a create for the current user in place of a transfer whose create is not queued', async () => {
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      seedSaved(
        new TransferSubscriptionOperation({
          appId: APP_ID,
          onesignalId: ONESIGNAL_ID,
          externalId: EXTERNAL_ID,
          subscriptionId,
        }),
      );

      await opRepo._start();

      expect(queued()).toHaveLength(1);
      expectCreateFor(queued()[0], subscriptionId);
    });

    test('start: keeps a local subscription that a queued login creates from a transfer', async () => {
      const localId = IDManager._createLocalId();
      const localSubId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      const switchLogin = login(localId, EXTERNAL_ID);
      const sub = { appId: APP_ID, onesignalId: localId, externalId: EXTERNAL_ID };
      const transfer = new TransferSubscriptionOperation({ ...sub, subscriptionId: localSubId });
      const pushState = new UpdateSubscriptionOperation({
        ...sub,
        subscriptionId: localSubId,
        type: SubscriptionType._ChromePush,
        token: 'push-token',
      });
      seedSaved(switchLogin, transfer, pushState);

      await opRepo._start();

      expect(queued()).toEqual([switchLogin, transfer, pushState]);
    });

    test('start: the new login keeps the subscription operations of the current user', async () => {
      const localId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      const transfer = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: localId,
        externalId: EXTERNAL_ID,
        subscriptionId: IDManager._createLocalId(),
      });
      seedSaved(transfer);

      await opRepo._start();

      const [first, second] = queued();
      expect(first).toBe(transfer);
      expect(second).toBeInstanceOf(LoginUserOperation);
      expect(second).toMatchObject({ _onesignalId: localId, _externalId: EXTERNAL_ID });
    });

    test('start: waits for the identity store to load before the cleanup', async () => {
      const localId = IDManager._createLocalId();
      await db.put('identity', {
        modelId: 'identity-model',
        modelName: 'identity',
        onesignal_id: localId,
        external_id: EXTERNAL_ID,
      });
      const getAll = db.getAll.bind(db);
      const getAllSpy = vi.spyOn(db, 'getAll').mockImplementation(async (storeName) => {
        if (storeName === 'identity') await new Promise((resolve) => setTimeout(resolve, 20));
        return getAll(storeName);
      });
      identityModelStore = new IdentityModelStore();
      opRepo = new OperationRepo(
        [mockExecutor],
        mockOperationModelStore,
        new NewRecordsState(),
        jwtTokenStore,
        identityModelStore,
        subscriptionModelStore,
      );
      const tag = setTag(localId, EXTERNAL_ID);
      seedSaved(tag);

      await opRepo._start();
      getAllSpy.mockRestore();

      const [first, second] = queued();
      expect(first).toBe(tag);
      expect(second).toMatchObject({ _onesignalId: localId, _externalId: EXTERNAL_ID });
    });

    test('start: clears a lost existingOnesignalId so the login can start', async () => {
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      const switchLogin = new LoginUserOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        externalId: EXTERNAL_ID,
        existingOnesignalId: IDManager._createLocalId(),
      });
      seedSaved(switchLogin);

      await opRepo._start();

      expect(queued()).toEqual([switchLogin]);
      expect(switchLogin._existingOnesignalId).toBeUndefined();
      expect(switchLogin._canStartExecute).toBe(true);
    });

    test('a dropped login removes the operations of an earlier user and wakes their waiters', async () => {
      const earlierId = IDManager._createLocalId();
      const currentId = IDManager._createLocalId();
      setCurrentUser(currentId, EXTERNAL_ID);
      const earlierLogin = login(earlierId, 'earlier-user');
      const currentTag = setTag(currentId, EXTERNAL_ID);
      opRepo._enqueue(currentTag);
      const earlierTag = opRepo._enqueueAndWait(setTag(earlierId, 'earlier-user'));

      // No executor handles login-user here, so the batch goes to the catch that drops it.
      await opRepo._executeOperations([{ operation: earlierLogin, bucket: 0, retries: 0 }]);

      await expect(earlierTag).rejects.toThrow(OperationFailedError);
      expect(queued()).toEqual([currentTag]);
      expect(mockOperationModelStore._list()).toEqual([currentTag]);
    });

    const useLoginExecutor = (execute: IOperationExecutor['_execute']) => {
      opRepo = new OperationRepo(
        [mockExecutor, { _operations: ['login-user'], _execute: execute }],
        mockOperationModelStore,
        new NewRecordsState(),
        jwtTokenStore,
        identityModelStore,
        subscriptionModelStore,
      );
    };

    test('a dropped login of an earlier user gives the create in its batch to the current user', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      useLoginExecutor(() => Promise.resolve({ _result: ExecutionResult._FailNoretry }));
      const earlierId = IDManager._createLocalId();
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      const earlierLogin = login(earlierId, 'earlier-user');
      const earlierCreate = emailCreate(earlierId, subscriptionId, 'earlier-user');
      opRepo._enqueue(earlierLogin);
      opRepo._enqueue(earlierCreate);

      const batch = opRepo._getNextOps(Infinity);
      expect(batch?.map((item) => item.operation)).toEqual([earlierLogin, earlierCreate]);
      await opRepo._executeOperations(batch!);

      expect(queued()).toHaveLength(1);
      expect(queued()[0]).not.toBe(earlierCreate);
      expectCreateFor(queued()[0], subscriptionId);
    });

    test('a rejected login of a local current user does not enqueue its transfer again as a create', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      useLoginExecutor(() => Promise.resolve({ _result: ExecutionResult._FailNoretry }));
      const currentId = IDManager._createLocalId();
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(currentId, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      opRepo._enqueue(login(currentId, EXTERNAL_ID));
      opRepo._enqueue(
        new TransferSubscriptionOperation({
          appId: APP_ID,
          onesignalId: currentId,
          externalId: EXTERNAL_ID,
          subscriptionId,
        }),
      );

      await executeOps(opRepo);

      expect(queued()).toEqual([]);
    });

    test('a create of the current user that the server rejects is not enqueued again', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      opRepo = new OperationRepo(
        [
          {
            _operations: ['create-subscription'],
            _execute: () => Promise.resolve({ _result: ExecutionResult._FailNoretry }),
          },
        ],
        mockOperationModelStore,
        new NewRecordsState(),
        jwtTokenStore,
        identityModelStore,
        subscriptionModelStore,
      );
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      opRepo._enqueue(emailCreate(ONESIGNAL_ID, subscriptionId, EXTERNAL_ID));

      await executeOps(opRepo);

      expect(queued()).toEqual([]);
    });

    test('a create of an earlier user that the server rejects is not enqueued for the current user', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      opRepo = new OperationRepo(
        [
          {
            _operations: ['create-subscription'],
            _execute: () => Promise.resolve({ _result: ExecutionResult._FailNoretry }),
          },
        ],
        mockOperationModelStore,
        new NewRecordsState(),
        jwtTokenStore,
        identityModelStore,
        subscriptionModelStore,
      );
      const subscriptionId = IDManager._createLocalId();
      setCurrentUser(ONESIGNAL_ID, EXTERNAL_ID);
      addEmailModel(subscriptionId);
      opRepo._enqueue(emailCreate('earlier-onesignal-id', subscriptionId, 'earlier-user'));

      await executeOps(opRepo);

      expect(queued()).toEqual([]);
    });

    test('a dropped login keeps a subscription operation of the current user that is queued after the request starts', async () => {
      const localId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      const transfer = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: localId,
        externalId: EXTERNAL_ID,
        subscriptionId: IDManager._createLocalId(),
      });
      opRepo._enqueue(transfer);

      await opRepo._executeOperations([
        { operation: login(localId, EXTERNAL_ID), bucket: 0, retries: 0 },
      ]);

      expect(queued()).toEqual([transfer]);
    });

    test('a login that the server does not answer stays queued with the subscription operations in its batch', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      useLoginExecutor(() => Promise.reject(RetryLimitError));
      const localId = IDManager._createLocalId();
      setCurrentUser(localId, EXTERNAL_ID);
      const loginOp = login(localId, EXTERNAL_ID);
      const transfer = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: localId,
        externalId: EXTERNAL_ID,
        subscriptionId: IDManager._createLocalId(),
      });
      const waiter = opRepo._enqueueAndWait(loginOp);
      opRepo._enqueue(transfer);

      const settled = vi.fn();
      waiter.then(settled, settled);

      const batch = opRepo._getNextOps(Infinity);
      expect(batch?.map((item) => item.operation)).toEqual([loginOp, transfer]);
      await opRepo._executeOperations(batch!);

      expect(settled).not.toHaveBeenCalled();
      expect(opRepo._queue).toEqual([
        {
          operation: loginOp,
          bucket: expect.any(Number),
          retries: 1,
          resolver: expect.any(Function),
        },
        { operation: transfer, bucket: expect.any(Number), retries: 1 },
      ]);
      expect(mockOperationModelStore._list()).toEqual([loginOp, transfer]);
    });

    test.each([
      ['FailNoretry', ExecutionResult._FailNoretry],
      ['FailPauseOpRepo', ExecutionResult._FailPauseOpRepo],
    ])(
      'a login that the server rejects with %s removes the operations of its user',
      async (_, result) => {
        vi.spyOn(Log, '_error').mockImplementation(() => undefined);
        useLoginExecutor(() => Promise.resolve({ _result: result }));
        const localId = IDManager._createLocalId();
        setCurrentUser(localId, EXTERNAL_ID);
        const tag = opRepo._enqueueAndWait(setTag(localId, EXTERNAL_ID));

        await opRepo._executeOperations([
          { operation: login(localId, EXTERNAL_ID), bucket: 0, retries: 0 },
        ]);

        await expect(tag).rejects.toThrow(OperationFailedError);
        expect(queued().some((op) => op instanceof SetPropertyOperation)).toBe(false);
        expect(mockOperationModelStore._list()).toEqual([]);
      },
    );
  });

  describe('operations and tokens of an earlier user on start', () => {
    const seedSaved = (...ops: OperationBase[]) =>
      ops.forEach((op) => mockOperationModelStore._add(op));
    const queued = () => opRepo._queue.map((item) => item.operation);
    const earlierOp = () => ownedBy(new Operation('earlier'), 'earlier-user');
    const currentOp = () => ownedBy(new Operation('current'), EXTERNAL_ID);

    beforeEach(() => {
      identityModelStore._model._onesignalId = ONESIGNAL_ID;
      identityModelStore._model._externalId = EXTERNAL_ID;
    });

    test('IV active: removes the operations of an earlier user with no token', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const current = currentOp();
      seedSaved(earlierOp(), current);

      await opRepo._start();

      expect(queued()).toEqual([current]);
      expect(mockOperationModelStore._list()).toEqual([current]);
    });

    test('IV active: keeps the operations of the current user with no token', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const current = currentOp();
      seedSaved(current);

      await opRepo._start();

      expect(queued()).toEqual([current]);
    });

    test('IV active: keeps the operations of an earlier user with a token', async () => {
      setJwtRequirement(JwtRequirement._Required);
      jwtTokenStore._putJwt('earlier-user', 'earlier-jwt');
      const earlier = earlierOp();
      seedSaved(earlier);

      await opRepo._start();

      expect(queued()).toEqual([earlier]);
      expect(jwtTokenStore._getJwt('earlier-user')).toBe('earlier-jwt');
    });

    test('IV active: keeps an operation of an earlier user that needs no JWT', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const remove = new DeleteSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        externalId: 'earlier-user',
        subscriptionId: SUB_ID,
      });
      seedSaved(remove);

      await opRepo._start();

      expect(queued()).toEqual([remove]);
    });

    test('IV inactive: keeps the operations of an earlier user with no token', async () => {
      const earlier = earlierOp();
      seedSaved(earlier);

      await opRepo._start();

      expect(queued()).toEqual([earlier]);
    });

    test('keeps the tokens of users that another tab can use', async () => {
      setJwtRequirement(JwtRequirement._Required);
      jwtTokenStore._putJwt(EXTERNAL_ID, 'current-jwt');
      jwtTokenStore._putJwt('other-tab-user', 'other-tab-jwt');

      await opRepo._start();

      expect(jwtTokenStore._getJwt(EXTERNAL_ID)).toBe('current-jwt');
      expect(jwtTokenStore._getJwt('other-tab-user')).toBe('other-tab-jwt');
    });
  });

  describe('JWT requirement UNKNOWN', () => {
    test('defers dispatch and keeps the operation queued', () => {
      setJwtRequirement(JwtRequirement._Unknown);
      opRepo._enqueue(mockOperation);

      expect(opRepo._getNextOps(0)).toBeNull();
      expect(opRepo._queue).toEqual([{ operation: mockOperation, bucket: 0, retries: 0 }]);
    });

    test('logs the deferral once, not on every pass', () => {
      const debug = vi.spyOn(Log, '_debug').mockImplementation(() => {});
      setJwtRequirement(JwtRequirement._Unknown);
      opRepo._enqueue(mockOperation);
      debug.mockClear();

      opRepo._getNextOps(0);
      opRepo._getNextOps(0);
      opRepo._getNextOps(0);

      expect(debug).toHaveBeenCalledExactlyOnceWith('OpRepo: JWT requirement unknown');
    });

    test('dispatches on the next pass once the requirement is known', async () => {
      setJwtRequirement(JwtRequirement._Unknown);
      await opRepo._start();
      opRepo._enqueue(mockOperation);

      // Several ticks pass with nothing executed.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(executeFn).not.toHaveBeenCalled();
      expect(opRepo._queue.length).toBe(1);

      setJwtRequirement(JwtRequirement._NotRequired);
      await vi.waitUntil(() => opRepo._queue.length === 0, { timeout: 3000 });
      expect(executeFn).toHaveBeenCalledOnce();
    });
  });

  describe('JWT dispatch gate', () => {
    const anonymousOp = () => new Operation('anon');
    const identifiedOp = (externalId = EXTERNAL_ID) => ownedBy(new Operation('owned'), externalId);
    // Places an operation in the queue the way _loadSavedOperations does, past the
    // enqueue-time suppression, to model a row persisted before IV was turned on.
    const loadIntoQueue = (op: Operation, resolver?: OperationQueueItem['resolver']) => {
      const item: OperationQueueItem = { operation: op, bucket: 0, retries: 0 };
      if (resolver) item.resolver = resolver;
      opRepo._queue.push(item);
      mockOperationModelStore._add(op);
      return item;
    };

    describe('IV behavior active', () => {
      beforeEach(() => setJwtRequirement(JwtRequirement._Required));

      test('a loaded anonymous operation is skipped and stays queued', () => {
        const item = loadIntoQueue(anonymousOp());

        expect(opRepo._getNextOps(0)).toBeNull();
        expect(opRepo._queue).toEqual([item]);
      });

      test('an identified operation with no stored token is skipped, not dropped', () => {
        const op = identifiedOp();
        opRepo._enqueue(op);

        expect(opRepo._getNextOps(0)).toBeNull();
        expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
        expect(mockOperationModelStore._list()).toEqual([op]);
      });

      test('a later operation for a user with a token runs ahead of a blocked one', () => {
        const blocked = identifiedOp('no-token-user');
        const ready = identifiedOp(EXTERNAL_ID);
        jwtTokenStore._putJwt(EXTERNAL_ID, 'jwt');
        opRepo._enqueue(blocked);
        opRepo._enqueue(ready);

        expect(opRepo._getNextOps(0)).toEqual([{ operation: ready, bucket: 0, retries: 0 }]);
        expect(opRepo._queue).toEqual([{ operation: blocked, bucket: 0, retries: 0 }]);
      });

      test('storing the token releases the blocked operation on the next pass', () => {
        const op = identifiedOp();
        opRepo._enqueue(op);
        expect(opRepo._getNextOps(0)).toBeNull();

        jwtTokenStore._putJwt(EXTERNAL_ID, 'jwt');
        expect(opRepo._getNextOps(0)).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
      });

      test('an operation that does not require a JWT runs without a token', () => {
        class NoJwtOperation extends Operation {
          override get _requiresJwt() {
            return false;
          }
        }
        const op = ownedBy(new NoJwtOperation('no-jwt'), EXTERNAL_ID);
        opRepo._enqueue(op);

        expect(opRepo._getNextOps(0)).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
      });

      test('a token stored after start is picked up by the interval without a wake-up', async () => {
        await opRepo._start();
        opRepo._enqueue(identifiedOp());

        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(executeFn).not.toHaveBeenCalled();

        jwtTokenStore._putJwt(EXTERNAL_ID, 'jwt');
        await vi.waitUntil(() => opRepo._queue.length === 0, { timeout: 3000 });
        expect(executeFn).toHaveBeenCalledOnce();
      });
    });

    describe('anonymous operation suppression at enqueue', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      describe('IV behavior active', () => {
        beforeEach(() => setJwtRequirement(JwtRequirement._Required));

        test('_enqueue drops an anonymous operation and warns', () => {
          opRepo._enqueue(anonymousOp());

          expect(opRepo._queue).toEqual([]);
          expect(mockOperationModelStore._list()).toEqual([]);
          expect(warn).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('mock-op was dropped. Identity Verification is on'),
          );
        });

        test('_enqueueAndWait rejects an anonymous operation as suppressed', async () => {
          const error = await opRepo._enqueueAndWait(anonymousOp()).catch((e: unknown) => e);

          expect(error).toBeInstanceOf(OperationFailedError);
          expect((error as OperationFailedError)._result).toBe(ExecutionResult._Suppressed);
          expect(opRepo._queue).toEqual([]);
        });

        test('_enqueue drops an anonymous LoginUserOperation with no warning', () => {
          opRepo._enqueue(new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID }));

          expect(opRepo._queue).toEqual([]);
          expect(mockOperationModelStore._list()).toEqual([]);
          expect(warn).not.toHaveBeenCalled();
        });

        test('an identified LoginUserOperation is queued', () => {
          const op = new LoginUserOperation({
            appId: APP_ID,
            onesignalId: ONESIGNAL_ID,
            externalId: EXTERNAL_ID,
          });
          opRepo._enqueue(op);

          expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
          expect(warn).not.toHaveBeenCalled();
        });

        test('an anonymous operation that needs no JWT is queued and dispatches', () => {
          const op = new DeleteSubscriptionOperation({
            appId: APP_ID,
            onesignalId: ONESIGNAL_ID,
            subscriptionId: SUB_ID,
          });
          opRepo._enqueue(op);

          expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
          expect(warn).not.toHaveBeenCalled();
          expect(opRepo._getNextOps(0)).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
        });

        test('an anonymous operation that needs no JWT is dropped when its user id is local', () => {
          const op = new DeleteSubscriptionOperation({
            appId: APP_ID,
            onesignalId: IDManager._createLocalId(),
            subscriptionId: SUB_ID,
          });
          opRepo._enqueue(op);

          expect(opRepo._queue).toEqual([]);
          expect(warn).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('delete-subscription was dropped. Identity Verification is on'),
          );
        });

        test('an identified operation is queued', () => {
          const op = identifiedOp();
          opRepo._enqueue(op);

          expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
          expect(warn).not.toHaveBeenCalled();
        });
      });

      test('IV behavior inactive with the new code path on: anonymous operations are queued', () => {
        setJwtRequirement(JwtRequirement._NotRequired);
        localStorage.setItem('os_feature_overrides', 'sdk_identity_verification');
        const op = anonymousOp();
        opRepo._enqueue(op);

        expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('FailUnauthorized', () => {
      const invalidated = vi.fn();
      const failUnauthorized = () =>
        executeFn.mockResolvedValueOnce({ _result: ExecutionResult._FailUnauthorized });
      const rejectionOf = (p: Promise<void>): Promise<OperationFailedError> =>
        p.then(
          () => Promise.reject(new Error('expected a rejection')),
          (e: unknown) => e as OperationFailedError,
        );

      beforeEach(() => {
        invalidated.mockClear();
        jwtTokenStore._addUserJwtInvalidatedListener(invalidated);
      });

      test('IV active: invalidates the token, fires the event, wakes waiters, re-queues at head', async () => {
        setJwtRequirement(JwtRequirement._Required);
        jwtTokenStore._putJwt(EXTERNAL_ID, 'stale');
        failUnauthorized();

        const op = identifiedOp();
        const waiter = rejectionOf(opRepo._enqueueAndWait(op));
        await executeOps(opRepo);

        const error = await waiter;
        expect(error).toBeInstanceOf(OperationFailedError);
        expect(error._result).toBe(ExecutionResult._FailUnauthorized);

        expect(jwtTokenStore._getJwt(EXTERNAL_ID)).toBeUndefined();
        expect(invalidated).toHaveBeenCalledExactlyOnceWith({ externalId: EXTERNAL_ID });

        // Re-queued with no resolver and still persisted.
        expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
        expect(mockOperationModelStore._list()).toEqual([op]);
      });

      test('IV active: a token stored while the request was in flight is kept', async () => {
        setJwtRequirement(JwtRequirement._Required);
        jwtTokenStore._putJwt(EXTERNAL_ID, 'stale');
        executeFn.mockImplementationOnce(() => {
          jwtTokenStore._putJwt(EXTERNAL_ID, 'fresh');
          return Promise.resolve({ _result: ExecutionResult._FailUnauthorized });
        });

        const op = identifiedOp();
        const waiter = rejectionOf(opRepo._enqueueAndWait(op));
        await executeOps(opRepo);

        expect((await waiter)._result).toBe(ExecutionResult._FailUnauthorized);
        expect(jwtTokenStore._getJwt(EXTERNAL_ID)).toBe('fresh');
        expect(invalidated).not.toHaveBeenCalled();

        // Re-queued and eligible right away with the new token.
        expect(opRepo._queue).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
        expect(opRepo._getNextOps(0)).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
      });

      test('IV active: the re-queued operation waits for a new token instead of spinning', async () => {
        setJwtRequirement(JwtRequirement._Required);
        jwtTokenStore._putJwt(EXTERNAL_ID, 'stale');
        failUnauthorized();

        opRepo._enqueue(identifiedOp());
        await executeOps(opRepo);
        expect(executeFn).toHaveBeenCalledOnce();

        expect(opRepo._getNextOps(0)).toBeNull();

        jwtTokenStore._putJwt(EXTERNAL_ID, 'fresh');
        await executeOps(opRepo);
        expect(executeFn).toHaveBeenCalledTimes(2);
        expect(opRepo._queue).toEqual([]);
      });

      test('IV active: an anonymous operation is dropped and fires no event', async () => {
        setJwtRequirement(JwtRequirement._Required);
        failUnauthorized();

        // A loaded anonymous operation never passes the gate, so drive the executor directly.
        const resolver = vi.fn();
        const item = loadIntoQueue(anonymousOp(), resolver);
        opRepo._queue.length = 0;
        await opRepo._executeOperations([item]);

        expect(resolver).toHaveBeenCalledExactlyOnceWith(false, ExecutionResult._FailUnauthorized);
        expect(invalidated).not.toHaveBeenCalled();
        expect(opRepo._queue).toEqual([]);
        expect(mockOperationModelStore._list()).toEqual([]);
      });

      test('IV active: an operation that needs no JWT is dropped and keeps the token', async () => {
        setJwtRequirement(JwtRequirement._Required);
        jwtTokenStore._putJwt(EXTERNAL_ID, 'kept');
        failUnauthorized();

        class NoJwtOperation extends Operation {
          override get _requiresJwt() {
            return false;
          }
        }
        const op = ownedBy(new NoJwtOperation('no-jwt'), EXTERNAL_ID);
        const waiter = rejectionOf(opRepo._enqueueAndWait(op));
        await executeOps(opRepo);

        expect((await waiter)._result).toBe(ExecutionResult._FailUnauthorized);
        expect(invalidated).not.toHaveBeenCalled();
        expect(jwtTokenStore._getJwt(EXTERNAL_ID)).toBe('kept');
        expect(opRepo._queue).toEqual([]);
        expect(mockOperationModelStore._list()).toEqual([]);
      });

      test('IV inactive with the new code path on: drops the operation and fires no event', async () => {
        setJwtRequirement(JwtRequirement._NotRequired);
        localStorage.setItem('os_feature_overrides', 'sdk_identity_verification');
        jwtTokenStore._putJwt(EXTERNAL_ID, 'kept');
        failUnauthorized();

        const op = identifiedOp();
        const waiter = rejectionOf(opRepo._enqueueAndWait(op));
        await executeOps(opRepo);

        expect((await waiter)._result).toBe(ExecutionResult._FailUnauthorized);
        expect(invalidated).not.toHaveBeenCalled();
        expect(jwtTokenStore._getJwt(EXTERNAL_ID)).toBe('kept');
        expect(opRepo._queue).toEqual([]);
        expect(mockOperationModelStore._list()).toEqual([]);
      });
    });

    describe('IV behavior inactive', () => {
      test('no gate applies, even with the new code path enabled', () => {
        setJwtRequirement(JwtRequirement._NotRequired);
        localStorage.setItem('os_feature_overrides', 'sdk_identity_verification');
        const op = anonymousOp();
        opRepo._enqueue(op);

        expect(opRepo._getNextOps(0)).toEqual([{ operation: op, bucket: 0, retries: 0 }]);
      });
    });
  });

  test('can get grouped operations', () => {
    const singleOp = new Operation('1', GroupComparisonType._None);
    const groupedOps = getGroupedOp();

    let op = {
      operation: singleOp,
      bucket: 0,
      retries: 0,
    };

    // single operation should be returned as is
    expect(opRepo._getGroupableOperations(op)).toEqual([op]);

    // can group operations by same create comparison key
    op = {
      operation: groupedOps[0],
      bucket: 0,
      retries: 0,
    };
    let op2 = {
      operation: groupedOps[1],
      bucket: 0,
      retries: 0,
    };
    opRepo._enqueue(op2.operation);
    expect(opRepo._getGroupableOperations(op)).toEqual([op, op2]);

    // can group operations by same modify comparison key
    op = {
      operation: new Operation('1', GroupComparisonType._Alter, '', 'abc'),
      bucket: 0,
      retries: 0,
    };
    op2 = {
      operation: new Operation('2', GroupComparisonType._Alter, '', 'abc'),
      bucket: 0,
      retries: 0,
    };
    opRepo._enqueue(op2.operation);
    expect(opRepo._getGroupableOperations(op)).toEqual([op, op2]);

    // throws for no comparison keys
    op = {
      operation: new Operation('1', GroupComparisonType._Create),
      bucket: 0,
      retries: 0,
    };
    opRepo._enqueue(op2.operation);
    expect(() => opRepo._getGroupableOperations(op)).toThrow(
      'Both comparison keys cannot be blank!',
    );

    // returns the starting operation if other operations cant access record
    const blockedId = '456';
    const records = opRepo._records;
    records.set(blockedId, Date.now());

    op = {
      operation: new Operation('1', GroupComparisonType._Create, 'def'),
      bucket: 0,
      retries: 0,
    };
    op2.operation._setProperty('onesignalId', blockedId);

    opRepo._enqueue(op2.operation);
    expect(opRepo._getGroupableOperations(op)).toEqual([op]);
  });

  describe('Executor Operations', () => {
    // Top of the jitter range, so the backoff equals its base.
    beforeEach(() => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
    });
    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    test('can handle success operation and process additional operations', async () => {
      const additionalOps = [
        new Operation('3', GroupComparisonType._None),
        new Operation('4', GroupComparisonType._None),
      ];

      executeFn.mockResolvedValueOnce({
        _result: ExecutionResult._Success,
        _operations: additionalOps,
      });

      opRepo._enqueue(mockOperation);
      expect(mockOperationModelStore._list()).toEqual([mockOperation]);

      // execute the operation
      await executeOps(opRepo);

      // operation should be removed from the model store
      // additional operations should be added to the model store
      expect(mockOperationModelStore._list()).toEqual([additionalOps[0], additionalOps[1]]);
      expect(opRepo._queue).toEqual([
        {
          operation: additionalOps[0],
          bucket: 0,
          retries: 0,
        },
        {
          operation: additionalOps[1],
          bucket: 0,
          retries: 0,
        },
      ]);
    });

    test.each([
      ['FailUnauthorized', ExecutionResult._FailUnauthorized],
      ['FailNoRetry', ExecutionResult._FailNoretry],
      ['FailConflict', ExecutionResult._FailConflict],
    ])('can handle failed operation: %s', async (_, failResult) => {
      executeFn.mockResolvedValueOnce({
        _result: failResult,
      });

      opRepo._enqueue(mockOperation);
      expect(mockOperationModelStore._list()).toEqual([mockOperation]);

      // execute the operation
      await executeOps(opRepo);

      // operation should be removed from the model store
      expect(mockOperationModelStore._list()).toEqual([]);
    });

    describe('enqueueAndWait', () => {
      // Runs the queued operation once the waiter has registered it.
      const waitFor = (op: OperationBase) => {
        const waiter = opRepo._enqueueAndWait(op);
        void executeOps(opRepo);
        return waiter;
      };

      test('resolves on success', async () => {
        await expect(waitFor(mockOperation)).resolves.toBeUndefined();
      });

      test.each([
        ['FailUnauthorized', ExecutionResult._FailUnauthorized],
        ['FailNoRetry', ExecutionResult._FailNoretry],
        ['FailConflict', ExecutionResult._FailConflict],
        ['FailPauseOpRepo', ExecutionResult._FailPauseOpRepo],
      ])('rejects with the result for %s', async (_, failResult) => {
        executeFn.mockResolvedValueOnce({ _result: failResult });

        const error = await waitFor(mockOperation).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(OperationFailedError);
        expect((error as OperationFailedError)._result).toBe(failResult);
      });

      test('rejects with FailNoretry when the executor throws', async () => {
        executeFn.mockRejectedValueOnce(new Error('boom'));

        const error = await waitFor(mockOperation).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(OperationFailedError);
        expect((error as OperationFailedError)._result).toBe(ExecutionResult._FailNoretry);
      });
    });

    test('can handle success starting only operation', async () => {
      executeFn.mockResolvedValueOnce({
        _result: ExecutionResult._SuccessStartingOnly,
      });

      const executeOperationsSpy = vi.spyOn(opRepo, '_executeOperations');

      const groupedOps = getGroupedOp();
      opRepo._enqueue(groupedOps[0]);
      opRepo._enqueue(groupedOps[1]);

      expect(mockOperationModelStore._list()).toEqual([groupedOps[0], groupedOps[1]]);

      await executeOps(opRepo);
      expect(executeOperationsSpy).toHaveBeenCalledOnce();

      // operation should be removed from the model store
      expect(mockOperationModelStore._list()).toEqual([groupedOps[1]]);

      // group operations will be added to the queue except for the first/starting item
      expect(opRepo._queue).toEqual([
        {
          operation: groupedOps[1],
          bucket: 0,
          retries: 0,
        },
      ]);
    });

    test('can handle fail retry operation and delay next execution', async () => {
      executeFn.mockResolvedValueOnce({
        _result: ExecutionResult._FailRetry,
        _retryAfterSeconds: 30,
      });

      const groupedOps = getGroupedOp();
      opRepo._enqueue(groupedOps[0]);
      opRepo._enqueue(groupedOps[1]);
      await executeOps(opRepo);

      // operations will be added back to the front of the queue
      expect(opRepo._queue).toEqual([
        {
          operation: groupedOps[0],
          bucket: 0,
          retries: 1,
        },
        {
          operation: groupedOps[1],
          bucket: 0,
          retries: 1,
        },
      ]);

      // should delay for retryAfterSeconds (30s = 30000ms)
      expect(delaySpy).toHaveBeenCalledWith(30000);
    });

    test('caps the retry delay but not the Retry-After delay', async () => {
      await opRepo._delayBeforeNextExecution(120);
      expect(delaySpy).toHaveBeenLastCalledWith(OP_REPO_MAX_FAIL_RETRY_BACKOFF);

      await opRepo._delayBeforeNextExecution(120, 60);
      expect(delaySpy).toHaveBeenLastCalledWith(60_000);
    });

    test('can handle fail pause op repo operation', async () => {
      executeFn.mockResolvedValueOnce({
        _result: ExecutionResult._FailPauseOpRepo,
      });

      const groupedOps = getGroupedOp();
      opRepo._enqueue(groupedOps[0]);
      opRepo._enqueue(groupedOps[1]);

      // simulate a started op repo so we can verify _pause clears the timer
      opRepo._timerID = setInterval(() => {}, 100_000);
      expect(opRepo._timerID).not.toBe(undefined);

      await executeOps(opRepo);

      // operations will be added back to the front of the queue
      expect(opRepo._queue).toEqual([
        {
          operation: groupedOps[0],
          bucket: 0,
          retries: 0,
        },
        {
          operation: groupedOps[1],
          bucket: 0,
          retries: 0,
        },
      ]);

      // op repo should be paused
      expect(opRepo._timerID).toBe(undefined);
    });

    test('can process delay for translations', async () => {
      const idTranslations = {
        '1': '2',
      };
      executeFn.mockResolvedValueOnce({
        _result: ExecutionResult._Success,
        _idTranslations: idTranslations,
      });

      const newOp = new Operation('2', GroupComparisonType._None);
      const opTranslateIdsSpy = vi.spyOn(newOp, '_translateIds');

      opRepo._enqueue(mockOperation);
      opRepo._enqueue(newOp);
      await executeOps(opRepo);

      expect(opTranslateIdsSpy).toHaveBeenCalledWith(idTranslations);
      expect(opRepo._records.has('2')).toBe(true);

      // should delay by OP_REPO_POST_CREATE_DELAY after id translations
      expect(delaySpy).toHaveBeenCalledWith(OP_REPO_POST_CREATE_DELAY);
    });

    test('should process non-groupable operations separately', async () => {
      const executeOperationsSpy = vi.spyOn(opRepo, '_executeOperations');

      const newOp = new Operation('2', GroupComparisonType._None);
      opRepo._enqueue(mockOperation);
      opRepo._enqueue(newOp);
      await executeOps(opRepo);

      // first operation should be processed
      expect(executeOperationsSpy).toHaveBeenCalledExactlyOnceWith([
        {
          operation: mockOperation,
          bucket: 0,
          retries: 0,
        },
      ]);
      expect(opRepo._queue).toEqual([{ operation: newOp, bucket: 0, retries: 0 }]);

      // next operation should be processed
      const ops = opRepo._getNextOps(0);
      if (ops) await opRepo._executeOperations(ops);

      expect(executeOperationsSpy).toHaveBeenNthCalledWith(2, [
        {
          operation: newOp,
          bucket: 0,
          retries: 0,
        },
      ]);
      expect(opRepo._queue).toEqual([]);

      // queue is clear so no more operations to process
      expect(opRepo._getNextOps(0)).toBeNull();
    });

    test('sends operations while the browser reports offline', async () => {
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const resolved = vi.fn();
      void opRepo._enqueueAndWait(mockOperation).then(resolved);

      await executeOps(opRepo);

      expect(executeFn).toHaveBeenCalledWith([mockOperation]);
      expect(opRepo._queue).toEqual([]);
      await vi.waitUntil(() => resolved.mock.calls.length === 1);
      onLineSpy.mockRestore();
    });

    test('keeps operations when the request fails while the browser is offline', async () => {
      const onLineSpy = vi.spyOn(navigator, 'onLine', 'get');
      executeFn.mockImplementationOnce(() => {
        onLineSpy.mockReturnValue(false);
        return Promise.reject(RetryLimitError);
      });
      const groupedOps = getGroupedOp();
      const resolved = vi.fn();
      const rejected = vi.fn();
      opRepo._enqueueAndWait(groupedOps[0]).then(resolved, rejected);
      opRepo._enqueue(groupedOps[1]);

      await executeOps(opRepo);

      expect(opRepo._queue).toEqual([
        { operation: groupedOps[0], bucket: 0, retries: 1, resolver: expect.any(Function) },
        { operation: groupedOps[1], bucket: 0, retries: 1 },
      ]);
      expect(mockOperationModelStore._list()).toEqual(groupedOps);
      expect(resolved).not.toHaveBeenCalled();
      expect(rejected).not.toHaveBeenCalled();
      expect(delaySpy).toHaveBeenCalledWith(OP_REPO_BASE_FAIL_RETRY_BACKOFF);

      onLineSpy.mockReturnValue(true);
      await executeOps(opRepo);

      expect(opRepo._queue).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
      expect(resolved).toHaveBeenCalled();
      onLineSpy.mockRestore();
    });

    test('keeps the operations and waiters when the request fails while the browser is online', async () => {
      executeFn.mockRejectedValueOnce(RetryLimitError);
      const groupedOps = getGroupedOp();
      const resolved = vi.fn();
      const rejected = vi.fn();
      opRepo._enqueueAndWait(groupedOps[0]).then(resolved, rejected);
      opRepo._enqueue(groupedOps[1]);

      await executeOps(opRepo);

      expect(opRepo._queue).toEqual([
        { operation: groupedOps[0], bucket: 0, retries: 1, resolver: expect.any(Function) },
        { operation: groupedOps[1], bucket: 0, retries: 1 },
      ]);
      expect(mockOperationModelStore._list()).toEqual(groupedOps);
      expect(delaySpy).toHaveBeenCalledWith(OP_REPO_BASE_FAIL_RETRY_BACKOFF);
      expect(rejected).not.toHaveBeenCalled();

      await executeOps(opRepo);

      expect(opRepo._queue).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
      expect(resolved).toHaveBeenCalled();
      expect(rejected).not.toHaveBeenCalled();
    });

    test('rejects the waiter but keeps the operation after repeated failures with no response', async () => {
      executeFn.mockRejectedValue(RetryLimitError);
      const op = new Operation('1');
      const rejected = vi.fn();
      opRepo._enqueueAndWait(op).catch(rejected);

      for (let i = 1; i < OP_REPO_MAX_WAITER_RETRIES; i++) await executeOps(opRepo);
      expect(rejected).not.toHaveBeenCalled();

      await executeOps(opRepo);
      await vi.waitUntil(() => rejected.mock.calls.length === 1);
      expect(rejected.mock.calls[0][0]._result).toBe(ExecutionResult._FailNoretry);
      expect(opRepo._queue).toEqual([
        { operation: op, bucket: 0, retries: OP_REPO_MAX_WAITER_RETRIES, resolver: undefined },
      ]);
      expect(mockOperationModelStore._list()).toEqual([op]);
    });

    test('drops operations when the executor throws another error', async () => {
      vi.spyOn(Log, '_error').mockImplementation(() => undefined);
      executeFn.mockRejectedValueOnce(new Error('executor error'));
      const op = new Operation('1');
      const rejected = vi.fn();
      opRepo._enqueueAndWait(op).catch(rejected);

      await executeOps(opRepo);

      expect(opRepo._queue).toEqual([]);
      expect(mockOperationModelStore._list()).toEqual([]);
      await vi.waitUntil(() => rejected.mock.calls.length === 1);
    });
  });

  describe('_delayBeforeNextExecution', () => {
    beforeEach(() => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
    });
    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    test.each([
      [0, 1, 0],
      [1, 1, OP_REPO_BASE_FAIL_RETRY_BACKOFF],
      [2, 1, OP_REPO_BASE_FAIL_RETRY_BACKOFF * 2],
      [3, 1, OP_REPO_BASE_FAIL_RETRY_BACKOFF * 4],
      [50, 1, OP_REPO_MAX_FAIL_RETRY_BACKOFF],
      [2, 0, OP_REPO_BASE_FAIL_RETRY_BACKOFF],
    ])('waits for retry %i with random %d', async (retries, random, expected) => {
      vi.mocked(Math.random).mockReturnValue(random);

      await opRepo._delayBeforeNextExecution(retries);

      if (expected) expect(delaySpy).toHaveBeenCalledWith(expected);
      else expect(delaySpy).not.toHaveBeenCalled();
    });

    test('waits for Retry-After when it is longer than the backoff', async () => {
      await opRepo._delayBeforeNextExecution(1, 30);

      expect(delaySpy).toHaveBeenCalledWith(30_000);
    });

    test('caps Retry-After', async () => {
      await opRepo._delayBeforeNextExecution(0, OP_REPO_MAX_RETRY_AFTER);

      expect(delaySpy).toHaveBeenCalledWith(OP_REPO_MAX_RETRY_AFTER);
    });
  });
});

const translateIdsFn = vi.fn();
class Operation extends OperationBase<{ value: string }> {
  private __groupComparisonTypeValue: GroupComparisonValue;
  private __createComparisonKey: string;
  private __modifyComparisonKey: string;
  private __applyToRecordId: string;
  private __canStartExecute: boolean;

  constructor(
    value: string,
    groupComparisonTypeValue: GroupComparisonValue = GroupComparisonType._None,
    createComparisonKey = '',
    modifyComparisonKey = '',
    applyToRecordId = '',
    canStartExecute = true,
  ) {
    super('mock-op', APP_ID, ONESIGNAL_ID);
    this.value = value;
    this.__groupComparisonTypeValue = groupComparisonTypeValue;
    this.__createComparisonKey = createComparisonKey;
    this.__modifyComparisonKey = modifyComparisonKey;
    this.__applyToRecordId = applyToRecordId;
    this.__canStartExecute = canStartExecute;
  }

  get value(): string {
    return this._getProperty('value');
  }
  set value(value: string) {
    this._setProperty('value', value);
  }

  get _groupComparisonType(): GroupComparisonValue {
    return this.__groupComparisonTypeValue;
  }

  get _createComparisonKey(): string {
    return this.__createComparisonKey;
  }

  get _modifyComparisonKey(): string {
    return this.__modifyComparisonKey;
  }

  get _applyToRecordId(): string {
    return this.__applyToRecordId;
  }

  set _applyToRecordId(value: string) {
    this.__applyToRecordId = value;
  }

  get _canStartExecute(): boolean {
    return this.__canStartExecute;
  }

  _translateIds() {
    translateIdsFn();
  }
}

const mockOperation = new Operation('1', GroupComparisonType._Create, 'abc', '', '123');
const executeFn: Mock<IOperationExecutor['_execute']> = vi.fn(() =>
  Promise.resolve({
    _result: ExecutionResult._Success,
  }),
);

const mockExecutor: IOperationExecutor = {
  _operations: [mockOperation._name],
  _execute: executeFn,
};
