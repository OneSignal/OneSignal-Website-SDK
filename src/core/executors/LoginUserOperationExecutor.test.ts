import {
  APP_ID,
  BASE_IDENTITY,
  DEVICE_OS,
  EXTERNAL_ID,
  ONESIGNAL_ID,
  ONESIGNAL_ID_2,
  PUSH_TOKEN,
  PUSH_TOKEN_2,
  SUB_ID,
  SUB_ID_2,
} from '__test__/constants';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import { SomeOperation } from '__test__/support/helpers/executors';
import {
  addAliasFn,
  createUserFn,
  setAddAliasError,
  setAddAliasResponse,
  setCreateUserError,
  setCreateUserResponse,
} from '__test__/support/helpers/requests';
import { updateIdentityModel, updatePropertiesModel } from '__test__/support/helpers/setup';
import { JwtRequirement } from 'src/shared/config/jwtRequirement';
import { getPushToken, setPushToken } from 'src/shared/database/subscription';
import { setJwtRequirement } from 'src/shared/helpers/localStorage';
import { IDManager } from 'src/shared/managers/IDManager';
import { NotificationType, SubscriptionType } from 'src/shared/subscriptions/constants';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { IdentityConstants, OPERATION_NAME } from '../constants';
import { RebuildUserService } from '../modelRepo/RebuildUserService';
import { IdentityModel } from '../models/IdentityModel';
import { PropertiesModel } from '../models/PropertiesModel';
import { SubscriptionModel } from '../models/SubscriptionModel';
import { IdentityModelStore } from '../modelStores/IdentityModelStore';
import { PropertiesModelStore } from '../modelStores/PropertiesModelStore';
import { SubscriptionModelStore } from '../modelStores/SubscriptionModelStore';
import { NewRecordsState } from '../operationRepo/NewRecordsState';
import type { SubscriptionWithAppId } from '../operations/BaseFullSubscriptionOperation';
import { CreateSubscriptionOperation } from '../operations/CreateSubscriptionOperation';
import { DeleteSubscriptionOperation } from '../operations/DeleteSubscriptionOperation';
import { LoginUserOperation } from '../operations/LoginUserOperation';
import { RefreshUserOperation } from '../operations/RefreshUserOperation';
import { TransferSubscriptionOperation } from '../operations/TransferSubscriptionOperation';
import { UpdateSubscriptionOperation } from '../operations/UpdateSubscriptionOperation';
import { ModelChangeTags } from '../types/models';
import { ExecutionResult } from '../types/operation';
import { IdentityOperationExecutor } from './IdentityOperationExecutor';
import { LoginUserOperationExecutor } from './LoginUserOperationExecutor';

let identityModelStore: IdentityModelStore;
let propertiesModelStore: PropertiesModelStore;
let subscriptionModelStore: SubscriptionModelStore;
let rebuildUserService: RebuildUserService;

vi.mock('src/shared/libraries/Log');

describe('LoginUserOperationExecutor', () => {
  beforeAll(() => {
    TestEnvironment.initialize();
  });

  beforeEach(() => {
    identityModelStore = OneSignal._coreDirector._identityModelStore;
    propertiesModelStore = OneSignal._coreDirector._propertiesModelStore;
    subscriptionModelStore = OneSignal._coreDirector._subscriptionModelStore;
    rebuildUserService = new RebuildUserService(
      identityModelStore,
      propertiesModelStore,
      subscriptionModelStore,
    );
  });

  const getExecutor = () => {
    const jwtTokenStore = OneSignal._coreDirector._jwtTokenStore;
    return new LoginUserOperationExecutor(
      new IdentityOperationExecutor(
        identityModelStore,
        rebuildUserService,
        new NewRecordsState(),
        jwtTokenStore,
      ),
      identityModelStore,
      propertiesModelStore,
      subscriptionModelStore,
      jwtTokenStore,
    );
  };

  test('should return correct operations (names)', () => {
    const executor = getExecutor();

    expect(executor._operations).toEqual([OPERATION_NAME._LoginUser]);
  });

  test('should validate operations', async () => {
    const executor = getExecutor();

    const someOp = new SomeOperation();

    // with invalid ops
    const ops = [someOp];
    const result = executor._execute(ops);
    await expect(() => result).rejects.toThrow(`Unrecognized operation: ${someOp._name}`);
  });

  describe('create user', () => {
    beforeEach(() => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
    });

    test('should fail if there are invalid operations', async () => {
      const executor = getExecutor();

      // login op with create subscription op and no externalId
      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });

      // login op with subscription op and random operation
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: mockSubscriptionOpInfo.subscriptionId,
      });
      const someOp = new SomeOperation();
      const ops2 = [loginOp, transferSubOp, someOp];
      const res2 = executor._execute(ops2);
      await expect(res2).rejects.toThrow(`Unrecognized operation: ${someOp._name}`);
    });

    test('a second login for the same user in the batch does not stop the create', async () => {
      createUserFn.mockClear();
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID_2 });
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);
      const secondLoginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID_2 });

      const res = await executor._execute([loginOp, createSubOp, secondLoginOp]);

      expect(res._result).toBe(ExecutionResult._Success);
      expect(createUserFn).toHaveBeenCalledTimes(1);
      expect(createUserFn.mock.lastCall?.[0].subscriptions).toEqual([
        expect.objectContaining({ token: mockSubscriptionOpInfo.token }),
      ]);
    });

    test('can create user if there is no onesignal id or externalId', async () => {
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID_2 });
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const ops = [loginOp, createSubOp];
      const res = await executor._execute(ops);

      expect(res).toEqual({
        _result: ExecutionResult._Success,
        _idTranslations: {
          [ONESIGNAL_ID_2]: ONESIGNAL_ID,
        },
      });
    });

    test('can create user with existing subscription and follow up operations', async () => {
      const someSubscription = {
        app_id: APP_ID,
        id: SUB_ID_2,
        type: SubscriptionType._ChromePush,
        token: PUSH_TOKEN,
      };
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [someSubscription],
      });

      // have identity model, config, properties model have the same onesignalId to check
      // that their properties are updated
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      updatePropertiesModel('onesignalId', ONESIGNAL_ID);
      await setPushToken(PUSH_TOKEN);

      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._setProperty('id', SUB_ID, ModelChangeTags._NoPropogate);
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      // perform operations with old onesignal id
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const ops = [loginOp, createSubOp];
      const res = await executor._execute(ops);

      // should update model properties
      expect(identityModelStore._model._getProperty(IdentityConstants._OneSignalID)).toEqual(
        ONESIGNAL_ID_2,
      );
      expect(propertiesModelStore._model._getProperty('onesignalId')).toEqual(ONESIGNAL_ID_2);
      expect(await getPushToken()).toEqual(PUSH_TOKEN);
      expect(subscriptionModel._getProperty('id')).toEqual(SUB_ID_2);

      // should have a refresh user operation that carries the owner
      const refreshOp = new RefreshUserOperation(APP_ID, ONESIGNAL_ID_2, EXTERNAL_ID);
      refreshOp._modelId = res._operations![0]._modelId;
      expect(res).toEqual({
        _result: ExecutionResult._Success,
        _operations: [refreshOp],
        _idTranslations: {
          [ONESIGNAL_ID]: ONESIGNAL_ID_2,
          [SUB_ID]: SUB_ID_2,
        },
      });
    });

    test('matches subscriptions when the response order differs from the request order', async () => {
      const EMAIL = 'test@example.com';
      const pushLocalId = IDManager._createLocalId();
      const emailLocalId = IDManager._createLocalId();
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);

      const pushModel = new SubscriptionModel();
      pushModel._setProperty('id', pushLocalId, ModelChangeTags._NoPropogate);
      subscriptionModelStore._add(pushModel, ModelChangeTags._NoPropogate);
      const emailModel = new SubscriptionModel();
      emailModel._setProperty('id', emailLocalId, ModelChangeTags._NoPropogate);
      subscriptionModelStore._add(emailModel, ModelChangeTags._NoPropogate);

      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [
          { id: 'backend-email', type: SubscriptionType._Email, token: EMAIL.toUpperCase() },
          { id: 'backend-push', type: SubscriptionType._ChromePush, token: PUSH_TOKEN },
        ],
      });

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);
      const createPushOp = new CreateSubscriptionOperation({
        ...mockSubscriptionOpInfo,
        subscriptionId: pushLocalId,
      });
      const createEmailOp = new CreateSubscriptionOperation({
        ...mockSubscriptionOpInfo,
        subscriptionId: emailLocalId,
        token: EMAIL,
        type: SubscriptionType._Email,
      });

      const res = await getExecutor()._execute([loginOp, createPushOp, createEmailOp]);

      expect(pushModel._getProperty('id')).toBe('backend-push');
      expect(emailModel._getProperty('id')).toBe('backend-email');
      expect(res._idTranslations).toEqual({
        [ONESIGNAL_ID]: ONESIGNAL_ID_2,
        [pushLocalId]: 'backend-push',
        [emailLocalId]: 'backend-email',
      });
    });

    test('matches every token before a push with no token takes the blank-token push', async () => {
      const blankLocalId = IDManager._createLocalId();
      const tokenLocalId = IDManager._createLocalId();
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [
          { id: 'backend-token', type: SubscriptionType._ChromePush, token: PUSH_TOKEN_2 },
          { id: 'backend-blank', type: SubscriptionType._ChromePush, token: '' },
        ],
      });

      const res = await getExecutor()._execute([
        new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID }),
        new CreateSubscriptionOperation({
          ...mockSubscriptionOpInfo,
          subscriptionId: blankLocalId,
          token: '',
        }),
        new CreateSubscriptionOperation({
          ...mockSubscriptionOpInfo,
          subscriptionId: tokenLocalId,
          token: PUSH_TOKEN_2,
        }),
      ]);

      expect(res._idTranslations).toEqual({
        [ONESIGNAL_ID]: ONESIGNAL_ID_2,
        [blankLocalId]: 'backend-blank',
        [tokenLocalId]: 'backend-token',
      });
    });

    test('does not give a push with no token the push of another device', async () => {
      const blankLocalId = IDManager._createLocalId();
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [
          { id: 'other-device', type: SubscriptionType._ChromePush, token: PUSH_TOKEN_2 },
        ],
      });

      const res = await getExecutor()._execute([
        new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID }),
        new CreateSubscriptionOperation({
          ...mockSubscriptionOpInfo,
          subscriptionId: blankLocalId,
          token: '',
        }),
      ]);

      expect(res._idTranslations).toEqual({ [ONESIGNAL_ID]: ONESIGNAL_ID_2 });
    });

    test('skips a response subscription with no id', async () => {
      const pushLocalId = IDManager._createLocalId();
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [{ type: SubscriptionType._ChromePush, token: PUSH_TOKEN }],
      });

      const res = await getExecutor()._execute([
        new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID }),
        new CreateSubscriptionOperation({
          ...mockSubscriptionOpInfo,
          subscriptionId: pushLocalId,
        }),
      ]);

      expect(res._idTranslations).toStrictEqual({ [ONESIGNAL_ID]: ONESIGNAL_ID_2 });
    });

    // A concurrent login() can swap the properties model while createNewUser
    // is in flight; the response must not hydrate onto the new user's model.
    test('does not hydrate properties onto a model that was swapped mid-request', async () => {
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      updatePropertiesModel('onesignalId', ONESIGNAL_ID);

      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
        properties: {
          tags: { from: 'userA' },
          language: 'fr',
          timezone_id: 'Europe/Paris',
          country: 'FR',
        },
      });

      const executor = getExecutor();
      const loginOpA = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const resultPromise = executor._execute([loginOpA, createSubOp]);

      const newIdentityModel = new IdentityModel();
      newIdentityModel._onesignalId = ONESIGNAL_ID_2;
      const newPropertiesModel = new PropertiesModel();
      newPropertiesModel._onesignalId = ONESIGNAL_ID_2;
      identityModelStore._replace(newIdentityModel);
      propertiesModelStore._replace(newPropertiesModel);

      await resultPromise;

      expect(propertiesModelStore._model._getProperty('onesignalId')).toEqual(ONESIGNAL_ID_2);
      expect(propertiesModelStore._model._getProperty('tags')).toBeUndefined();
      expect(propertiesModelStore._model._getProperty('language')).toBeUndefined();
      expect(propertiesModelStore._model._getProperty('timezone_id')).toBeUndefined();
      expect(propertiesModelStore._model._getProperty('country')).toBeUndefined();
    });

    // Subscription models persist across logins (only identity + properties
    // are swapped), so a stale response must not stamp the prior user's
    // backend ids onto a subscription the new user is now sharing.
    // idTranslations must still be returned so pending ops can be rewritten.
    test('does not hydrate subscription onto a model after a mid-request user swap', async () => {
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      updatePropertiesModel('onesignalId', ONESIGNAL_ID);

      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._setProperty('id', SUB_ID, ModelChangeTags._NoPropogate);
      subscriptionModel._setProperty('onesignalId', ONESIGNAL_ID, ModelChangeTags._NoPropogate);
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [{ id: SUB_ID_2, type: SubscriptionType._ChromePush, token: PUSH_TOKEN }],
      });

      const executor = getExecutor();
      const loginOpA = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const resultPromise = executor._execute([loginOpA, createSubOp]);

      const newIdentityModel = new IdentityModel();
      newIdentityModel._onesignalId = ONESIGNAL_ID_2;
      const newPropertiesModel = new PropertiesModel();
      newPropertiesModel._onesignalId = ONESIGNAL_ID_2;
      identityModelStore._replace(newIdentityModel);
      propertiesModelStore._replace(newPropertiesModel);

      const res = await resultPromise;

      expect(subscriptionModel._getProperty('id')).toEqual(SUB_ID);
      expect(subscriptionModel._getProperty('onesignalId')).toEqual(ONESIGNAL_ID);

      expect(res._idTranslations).toEqual({
        [ONESIGNAL_ID]: ONESIGNAL_ID_2,
        [SUB_ID]: SUB_ID_2,
      });
    });

    test('should handle network errors', async () => {
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const ops = [loginOp, createSubOp];

      // retryable error
      setCreateUserError({ status: 429, retryAfter: 10 });
      const res = await executor._execute(ops);
      expect(res).toEqual({
        _result: ExecutionResult._FailRetry,
        _retryAfterSeconds: 10,
      });

      // unauthorized error
      setCreateUserError({ status: 401, retryAfter: 15 });
      const res2 = await executor._execute(ops);
      expect(res2).toEqual({
        _result: ExecutionResult._FailUnauthorized,
        _retryAfterSeconds: 15,
      });

      // others errors - pause repo
      setCreateUserError({ status: 400, retryAfter: 20 });
      const res3 = await executor._execute(ops);
      expect(res3).toEqual({
        _result: ExecutionResult._FailPauseOpRepo,
        _retryAfterSeconds: undefined,
      });
    });
  });

  describe('login user', () => {
    test('can add/set alias when logging in a user with existing onesignal id', async () => {
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      updatePropertiesModel('onesignalId', ONESIGNAL_ID);

      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      // different id for testing id translations
      loginOp._setProperty('existingOnesignalId', ONESIGNAL_ID_2);
      setAddAliasResponse({ onesignalId: ONESIGNAL_ID_2 });

      const ops = [loginOp];
      const res = await executor._execute(ops);

      // should update model properties
      expect(identityModelStore._model._getProperty(IdentityConstants._OneSignalID)).toEqual(
        ONESIGNAL_ID_2,
      );
      expect(propertiesModelStore._model._getProperty('onesignalId')).toEqual(ONESIGNAL_ID_2);

      expect(res).toEqual({
        _result: ExecutionResult._SuccessStartingOnly,
        _idTranslations: {
          [ONESIGNAL_ID]: ONESIGNAL_ID_2,
        },
      });
    });

    test('can handle network errors', async () => {
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);
      loginOp._setProperty('existingOnesignalId', ONESIGNAL_ID);

      // Conflict error - should create user
      setAddAliasError({ status: 409 });
      setCreateUserResponse({
        onesignalId: '123',
      });

      const res = await executor._execute([loginOp]);
      expect(res).toMatchObject({
        _result: ExecutionResult._Success,
        _idTranslations: {
          [ONESIGNAL_ID]: '123',
        },
      });

      // Fail no retry - should create user
      setAddAliasError({ status: 400 });
      setCreateUserResponse({
        onesignalId: '456',
      });

      const res2 = await executor._execute([loginOp]);
      expect(res2).toMatchObject({
        _result: ExecutionResult._Success,
        _idTranslations: {
          [ONESIGNAL_ID]: '456',
        },
      });

      // Some other error
      setAddAliasError({ status: 401 });

      const res3 = await executor._execute([loginOp]);
      expect(res3).toMatchObject({
        _result: ExecutionResult._FailUnauthorized,
      });
    });

    describe('under Identity Verification', () => {
      beforeEach(() => setJwtRequirement(JwtRequirement._Required));
      afterEach(() => setJwtRequirement(JwtRequirement._NotRequired));

      test('goes straight to create-user, even with an existing onesignal id', async () => {
        setAddAliasResponse({ onesignalId: ONESIGNAL_ID_2 });
        setCreateUserResponse({ onesignalId: ONESIGNAL_ID_2, externalId: EXTERNAL_ID });
        const executor = getExecutor();
        const loginOp = new LoginUserOperation({
          appId: APP_ID,
          onesignalId: ONESIGNAL_ID,
          externalId: EXTERNAL_ID,
          existingOnesignalId: ONESIGNAL_ID_2,
        });

        const res = await executor._execute([loginOp]);

        expect(addAliasFn).not.toHaveBeenCalled();
        expect(createUserFn).toHaveBeenCalledWith(
          expect.objectContaining({ identity: { external_id: EXTERNAL_ID } }),
        );
        expect(res).toMatchObject({
          _result: ExecutionResult._Success,
          _idTranslations: { [ONESIGNAL_ID]: ONESIGNAL_ID_2 },
        });
      });

      test('the follow-up RefreshUserOperation carries externalId so it can be signed', async () => {
        setCreateUserResponse({ onesignalId: ONESIGNAL_ID_2, externalId: EXTERNAL_ID });
        const executor = getExecutor();
        const loginOp = new LoginUserOperation({
          appId: APP_ID,
          onesignalId: ONESIGNAL_ID,
          externalId: EXTERNAL_ID,
          existingOnesignalId: ONESIGNAL_ID_2,
        });

        const res = await executor._execute([loginOp]);

        const [refreshOp] = res._operations ?? [];
        expect(refreshOp).toBeInstanceOf(RefreshUserOperation);
        expect(refreshOp._onesignalId).toBe(ONESIGNAL_ID_2);
        expect(refreshOp._externalId).toBe(EXTERNAL_ID);
      });
    });
  });

  describe('create subscriptions', () => {
    test('can create a subscriptions', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);

      const ops = [loginOp, createSubOp];
      await executor._execute(ops);

      expect(createUserFn).toHaveBeenCalledWith({
        identity: {
          external_id: EXTERNAL_ID,
        },
        ...BASE_IDENTITY,
        subscriptions: [
          {
            device_model: '',
            device_os: DEVICE_OS,
            sdk: __VERSION__,
            token: mockSubscriptionOpInfo.token,
            type: mockSubscriptionOpInfo.type,
          },
        ],
      });
    });

    test('can update a subscription', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      // needs to be created first for update to do anything
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);
      const updates = {
        enabled: false,
        notification_types: NotificationType._NotSubscribed,
        token: PUSH_TOKEN_2,
      };
      const updateSubOp = new UpdateSubscriptionOperation({
        ...mockSubscriptionOpInfo,
        ...updates,
      });

      // with create sub op
      const ops = [loginOp, createSubOp, updateSubOp];
      await executor._execute(ops);

      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [
            {
              device_model: '',
              device_os: DEVICE_OS,
              sdk: __VERSION__,
              type: mockSubscriptionOpInfo.type,
              ...updates,
            },
          ],
        }),
      );

      // with no create sub op
      createUserFn.mockClear();
      await executor._execute([loginOp, updateSubOp]);
      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [],
        }),
      );
    });

    test('can transfer a subscription', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      // need to create subscription first to test transfer
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: createSubOp._subscriptionId,
      });

      const ops = [loginOp, createSubOp, transferSubOp];
      await executor._execute(ops);

      // should have id in the subscription
      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [
            {
              device_model: '',
              device_os: DEVICE_OS,
              id: SUB_ID,
              sdk: __VERSION__,
              type: mockSubscriptionOpInfo.type,
              token: mockSubscriptionOpInfo.token,
            },
          ],
        }),
      );
    });

    // The backend rejects local IDs as invalid UUIDs, so a transfer op whose
    // subscription ID was not translated yet must not add it to the payload.
    test('does not send a subscription with only a local ID when transferring', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: IDManager._createLocalId(),
      });

      await executor._execute([loginOp, transferSubOp]);

      expect(createUserFn).toHaveBeenCalledWith(expect.objectContaining({ subscriptions: [] }));
    });

    test('omits the id but keeps the subscription data when the transfer ID is local', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      const localSubId = IDManager._createLocalId();
      const createSubOp = new CreateSubscriptionOperation({
        ...mockSubscriptionOpInfo,
        subscriptionId: localSubId,
      });
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: localSubId,
      });

      await executor._execute([loginOp, createSubOp, transferSubOp]);

      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [
            {
              device_model: '',
              device_os: DEVICE_OS,
              sdk: __VERSION__,
              type: mockSubscriptionOpInfo.type,
              token: mockSubscriptionOpInfo.token,
            },
          ],
        }),
      );
    });

    // logout shape: a login op with no externalId grouped with a transfer op.
    // The payload must carry the subscription data so the backend accepts the
    // request and creates the subscription for the new anonymous user.
    test('rebuilds subscription data from the model when transferring with a local ID', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const localSubId = IDManager._createLocalId();
      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._mergeData({
        id: localSubId,
        enabled: true,
        notification_types: NotificationType._Subscribed,
        token: PUSH_TOKEN,
        type: SubscriptionType._ChromePush,
      });
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: localSubId,
      });

      await executor._execute([loginOp, transferSubOp]);

      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: {},
          subscriptions: [
            {
              enabled: true,
              device_model: '',
              device_os: DEVICE_OS,
              notification_types: NotificationType._Subscribed,
              sdk: __VERSION__,
              token: PUSH_TOKEN,
              type: SubscriptionType._ChromePush,
            },
          ],
        }),
      );
    });

    // If the subscription was deleted on the backend, the backend creates it from
    // this body, so it needs the same fields as a new subscription, not only the ID.
    test('sends the subscription data from the model when transferring with a backend ID', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      subscriptionModelStore._replaceAll([], ModelChangeTags._NoPropogate);
      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._mergeData({
        id: SUB_ID,
        enabled: true,
        notification_types: NotificationType._Subscribed,
        token: PUSH_TOKEN,
        type: SubscriptionType._ChromePush,
        web_auth: 'some-web-auth',
        web_p256: 'some-web-p256',
      });
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });

      await executor._execute([loginOp, transferSubOp]);

      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          subscriptions: [
            {
              enabled: true,
              device_model: '',
              device_os: DEVICE_OS,
              id: SUB_ID,
              notification_types: NotificationType._Subscribed,
              sdk: __VERSION__,
              token: PUSH_TOKEN,
              type: SubscriptionType._ChromePush,
              web_auth: 'some-web-auth',
              web_p256: 'some-web-p256',
            },
          ],
        }),
      );
    });

    // The deleted subscription case: the backend cannot find the ID, creates a
    // new subscription from the body and returns it with a new ID. The token is
    // the only link between the two.
    test('moves to the new ID when the backend replaces a transferred subscription', async () => {
      updateIdentityModel('onesignal_id', ONESIGNAL_ID);

      subscriptionModelStore._replaceAll([], ModelChangeTags._NoPropogate);
      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._mergeData({
        id: SUB_ID,
        token: PUSH_TOKEN,
        type: SubscriptionType._ChromePush,
      });
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID_2,
        subscriptions: [{ id: SUB_ID_2, type: SubscriptionType._ChromePush, token: PUSH_TOKEN }],
      });

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });

      const res = await getExecutor()._execute([loginOp, transferSubOp]);

      expect(subscriptionModel._getProperty('id')).toBe(SUB_ID_2);
      expect(subscriptionModelStore._getBySubscriptionId(SUB_ID)).toBeUndefined();
      expect(res._idTranslations).toEqual({
        [ONESIGNAL_ID]: ONESIGNAL_ID_2,
        [SUB_ID]: SUB_ID_2,
      });
    });

    test('drops an anonymous create user instead of an empty payload', async () => {
      createUserFn.mockClear();
      const executor = getExecutor();

      // transfer op with a local ID and no subscription model to rebuild from
      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: IDManager._createLocalId(),
      });

      const res = await executor._execute([loginOp, transferSubOp]);

      expect(createUserFn).not.toHaveBeenCalled();
      expect(res).toEqual({ _result: ExecutionResult._FailNoretry });
    });

    test('skips a local subscription with no token when transferring', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
      });
      const executor = getExecutor();

      const localSubId = IDManager._createLocalId();
      const subscriptionModel = new SubscriptionModel();
      subscriptionModel._mergeData({
        id: localSubId,
        enabled: true,
        token: '',
        type: SubscriptionType._ChromePush,
      });
      subscriptionModelStore._add(subscriptionModel, ModelChangeTags._NoPropogate);

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);
      const transferSubOp = new TransferSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: localSubId,
      });

      await executor._execute([loginOp, transferSubOp]);

      expect(createUserFn).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: { external_id: EXTERNAL_ID },
          subscriptions: [],
        }),
      );
    });

    test('can delete a subscription', async () => {
      setCreateUserResponse({
        onesignalId: ONESIGNAL_ID,
        subscriptions: [mockSubscriptionOpInfo],
      });
      const executor = getExecutor();

      const loginOp = new LoginUserOperation({ appId: APP_ID, onesignalId: ONESIGNAL_ID });
      loginOp._setProperty('externalId', EXTERNAL_ID);

      // need to create subscription first to test delete
      const createSubOp = new CreateSubscriptionOperation(mockSubscriptionOpInfo);
      const deleteSubOp = new DeleteSubscriptionOperation({
        appId: APP_ID,
        onesignalId: ONESIGNAL_ID,
        subscriptionId: createSubOp._subscriptionId,
      });

      const ops = [loginOp, createSubOp, deleteSubOp];
      await executor._execute(ops);

      expect(createUserFn).toHaveBeenCalledWith(expect.objectContaining({ subscriptions: [] }));
    });
  });
});

const mockSubscriptionOpInfo = {
  appId: APP_ID,
  onesignalId: ONESIGNAL_ID,
  subscriptionId: SUB_ID,
  token: PUSH_TOKEN,
  type: SubscriptionType._ChromePush,
} satisfies SubscriptionWithAppId;
