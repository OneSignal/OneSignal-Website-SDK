import { APP_ID, PUSH_TOKEN } from '__test__/constants';
import TestContext from '__test__/support/environment/TestContext';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import { setupSubModelStore } from '__test__/support/environment/TestEnvironmentHelpers';
import { UpdateSubscriptionOperation } from 'src/core/operations/UpdateSubscriptionOperation';
import { ModelChangeTags } from 'src/core/types/models';
import Context from 'src/page/models/Context';
import { type AppConfig } from 'src/shared/config/types';
import { IDManager } from 'src/shared/managers/IDManager';
import { NotificationType } from 'src/shared/subscriptions/constants';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from 'vite-plus/test';

import * as clientModule from '../database/client';
import { db } from '../database/client';
import { getAppState } from '../database/config';
import * as InitHelper from './init';
import { registerForPush } from './subscription';

vi.mock('../database/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../database/client')>();
  return {
    ...actual,
    isReadwriteWedged: vi.fn(() => false),
  };
});

vi.mock('./subscription', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./subscription')>()),
  registerForPush: vi.fn(() => Promise.resolve(null)),
}));

let isSubscriptionExpiringSpy: MockInstance;

beforeEach(() => {
  TestEnvironment.initialize();
  isSubscriptionExpiringSpy = vi.spyOn(
    OneSignal._context._subscriptionManager,
    '_isSubscriptionExpiring',
  );
});

test('internalInit: a stored token reaches the session manager', async () => {
  vi.spyOn(OneSignal._context._serviceWorkerManager, '_installWorker').mockResolvedValue(undefined);
  // Hidden, so the session init waits for a visibility change and the test stays small.
  const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const jwtUpdatedSpy = vi
    .spyOn(OneSignal._context._sessionManager, '_handleJwtUpdated')
    .mockResolvedValue();

  await InitHelper.internalInit();
  visibilitySpy.mockRestore();
  OneSignal._coreDirector._jwtTokenStore._putJwt('jd-1', 'jwt');

  expect(jwtUpdatedSpy).toHaveBeenCalledExactlyOnceWith('jd-1');
});

/** onSdkInitialized */
test('onSdkInitialized: ensure public sdk initialized triggered', async () => {
  OneSignal._emitter.on(OneSignal.EVENTS.SDK_INITIALIZED_PUBLIC, () => {
    expect(true).toBe(true);
  });
  await InitHelper.onSdkInitialized();
  expect.assertions(1);
});

test('onSdkInitialized: processes expiring subscriptions', async () => {
  await InitHelper.onSdkInitialized();
  expect(isSubscriptionExpiringSpy).toHaveBeenCalledTimes(1);
});

test('onSdkInitialized: sends on session update only if both autoPrompt and autoResubscribe are false', async () => {
  const spy = vi
    .spyOn(OneSignal._context._updateManager, '_sendOnSessionUpdate')
    .mockResolvedValue();

  OneSignal.config!.userConfig.promptOptions!.autoPrompt = false;
  OneSignal.config!.userConfig.autoResubscribe = false;

  await InitHelper.onSdkInitialized();

  expect(spy).toHaveBeenCalledTimes(1);
});

test('onSdkInitialized: does not send on session update', async () => {
  const spy = vi
    .spyOn(OneSignal._context._updateManager, '_sendOnSessionUpdate')
    .mockResolvedValue();

  OneSignal.config!.userConfig.promptOptions!.autoPrompt = true;
  OneSignal.config!.userConfig.autoResubscribe = true;

  await InitHelper.onSdkInitialized();

  expect(spy).not.toHaveBeenCalled();

  OneSignal.config!.userConfig.promptOptions!.autoPrompt = false;
  OneSignal.config!.userConfig.autoResubscribe = true;

  await InitHelper.onSdkInitialized();

  expect(spy).not.toHaveBeenCalled();

  OneSignal.config!.userConfig.promptOptions!.autoPrompt = true;
  OneSignal.config!.userConfig.autoResubscribe = false;

  await InitHelper.onSdkInitialized();

  expect(spy).not.toHaveBeenCalled();
});

test('correct degree of persistNotification setting should be stored', async () => {
  TestEnvironment.initialize();

  const appConfig = TestContext.getFakeMergedConfig();
  OneSignal._context = new Context(appConfig);
  OneSignal.config = appConfig;
  const config: AppConfig = OneSignal.config;

  // If not set, default to true
  delete config.userConfig.persistNotification;
  await InitHelper.saveInitOptions();
  let persistNotification = (await db.get('Options', 'persistNotification'))?.value;
  expect(persistNotification).toBe(true);

  // If set to false, ensure value is false
  config.userConfig.persistNotification = false;
  await InitHelper.saveInitOptions();
  persistNotification = (await db.get('Options', 'persistNotification'))?.value;
  expect(persistNotification).toBe(false);

  // If set to true, ensure value is true
  config.userConfig.persistNotification = true;
  await InitHelper.saveInitOptions();
  persistNotification = (await db.get('Options', 'persistNotification'))?.value;
  expect(persistNotification).toBe(true);
});

describe('initSaveState: default icon', () => {
  test('stores the site default icon url for the worker', async () => {
    OneSignal.config!.defaultIconUrl = 'https://example.com/icon.png';

    await InitHelper.initSaveState();

    expect((await db.get('Options', 'defaultIcon'))?.value).toBe('https://example.com/icon.png');
  });

  test('clears a stale default icon when the app has none', async () => {
    await db.put('Options', { key: 'defaultIcon', value: 'https://example.com/old.png' });
    OneSignal.config!.defaultIconUrl = null;

    await InitHelper.initSaveState();

    expect((await db.get('Options', 'defaultIcon'))?.value).toBeNull();
  });
});

describe('sessionInit: auto-resubscribe', () => {
  beforeEach(() => {
    localStorage.clear();
    TestEnvironment.initialize({ permission: 'granted' });
    OneSignal.config!.userConfig.autoResubscribe = true;
    OneSignal.config!.userConfig.notifyButton = { enable: false };
    vi.spyOn(OneSignal._context._serviceWorkerManager, '_installWorker').mockResolvedValue(
      undefined,
    );
    vi.mocked(registerForPush).mockClear();
  });

  afterEach(() => {
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(false);
  });

  test('resubscribes when the user is known to be opted in', async () => {
    localStorage.setItem('os_optedOut', 'false');

    await InitHelper.internalInit();

    expect(registerForPush).toHaveBeenCalledTimes(1);
  });

  test('does not resubscribe while the opt-out is unknown because IndexedDB is wedged', async () => {
    await db.put('Options', { key: 'optedOut', value: true });
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(registerForPush).not.toHaveBeenCalled();
    expect(localStorage.getItem('os_optedOut')).toBeNull();
  });
});

describe('sessionInit: push subscription update', () => {
  let enqueueSpy: MockInstance;
  const updateOps = () =>
    enqueueSpy.mock.calls
      .map(([op]) => op)
      .filter((op) => op instanceof UpdateSubscriptionOperation);

  beforeEach(() => {
    localStorage.clear();
    TestEnvironment.initialize({ permission: 'granted' });
    OneSignal.config!.userConfig.notifyButton = { enable: false };
    vi.spyOn(OneSignal._context._serviceWorkerManager, '_installWorker').mockResolvedValue(
      undefined,
    );
    enqueueSpy = vi.spyOn(OneSignal._coreDirector._operationRepo, '_enqueue');
  });

  afterEach(() => {
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(false);
  });

  test('sends the opt-in again when the stored model already matches', async () => {
    await setupSubModelStore();
    localStorage.setItem('os_optedOut', 'false');
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(1);
    expect(updateOps()[0]).toMatchObject({
      enabled: true,
      notification_types: NotificationType._Subscribed,
    });
  });

  test('sends the opt-out again when the stored model already matches', async () => {
    const pushModel = await setupSubModelStore();
    pushModel._setProperty('enabled', false, ModelChangeTags._NoPropogate);
    pushModel._setProperty(
      'notification_types',
      NotificationType._UserOptedOut,
      ModelChangeTags._NoPropogate,
    );
    localStorage.setItem('os_optedOut', 'true');
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(1);
    expect(updateOps()[0]).toMatchObject({
      enabled: false,
      notification_types: NotificationType._UserOptedOut,
    });
  });

  test('sends nothing when the breaker did not trip and the stored model matches', async () => {
    await setupSubModelStore();
    localStorage.setItem('os_optedOut', 'false');

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(0);
  });

  test('sends an out-of-date opt-out as 1 update when the breaker did not trip', async () => {
    await setupSubModelStore();
    localStorage.setItem('os_optedOut', 'true');

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(1);
    expect(updateOps()[0]).toMatchObject({
      enabled: false,
      notification_types: NotificationType._UserOptedOut,
    });
  });

  test('sends an out-of-date opt-in as 1 update while the breaker is tripped', async () => {
    const pushModel = await setupSubModelStore();
    pushModel._setProperty('enabled', false, ModelChangeTags._NoPropogate);
    pushModel._setProperty(
      'notification_types',
      NotificationType._UserOptedOut,
      ModelChangeTags._NoPropogate,
    );
    localStorage.setItem('os_optedOut', 'false');
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(1);
    expect(updateOps()[0]).toMatchObject({
      enabled: true,
      notification_types: NotificationType._Subscribed,
    });
  });

  test('sends nothing when permission is not granted', async () => {
    await setupSubModelStore();
    localStorage.setItem('os_optedOut', 'false');
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);
    vi.spyOn(OneSignal._context._permissionManager, '_getPermissionStatus').mockResolvedValue(
      'default',
    );

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(0);
  });

  test('sends nothing while the opt-out is unknown', async () => {
    await setupSubModelStore();
    await db.put('Options', { key: 'optedOut', value: true });
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(0);
  });

  test('sends nothing for a subscription with a local id', async () => {
    await setupSubModelStore({ id: IDManager._createLocalId() });
    localStorage.setItem('os_optedOut', 'false');
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(0);
  });

  test('sends nothing for a subscription with no token', async () => {
    const pushModel = await setupSubModelStore({ token: '' });
    pushModel._setProperty('notification_types', undefined, ModelChangeTags._NoPropogate);
    localStorage.setItem('os_optedOut', 'false');

    await InitHelper.internalInit();

    expect(updateOps()).toHaveLength(0);
    expect(pushModel._notification_types).toBeUndefined();
  });
});

/** initSaveState – App ID migration */
describe('initSaveState: App ID migration', () => {
  const OLD_APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const NEW_APP_ID = APP_ID; // the default test app id used in TestEnvironment

  afterEach(() => {
    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(false);
  });

  async function seedStaleState() {
    await db.put('Ids', { type: 'appId', id: OLD_APP_ID });
    await db.put('Options', { key: 'isPushEnabled', value: true });
    await db.put('Options', { key: 'lastPushId', value: 'old-push-id' });
    await db.put('Options', {
      key: 'lastPushToken',
      value: 'old-push-token',
    });
    await db.put('Options', { key: 'lastOptedIn', value: true });
    await db.put('Ids', { type: 'registrationId', id: 'old-reg-token' });
  }

  test('clears stale lastKnown* values when App ID changes', async () => {
    await seedStaleState();

    await InitHelper.initSaveState();

    const appState = await getAppState();
    expect(appState.lastKnownPushEnabled).toBeNull();
    expect(appState.lastKnownPushId).toBeUndefined();
    expect(appState.lastKnownPushToken).toBeUndefined();
    expect(appState.lastKnownOptedIn).toBeNull();
  });

  test('clears subscription models when App ID changes', async () => {
    await setupSubModelStore({ id: 'old-sub-id', token: 'old-token' });
    expect(OneSignal._coreDirector._subscriptionModelStore._list().length).toBeGreaterThan(0);

    await seedStaleState();
    await InitHelper.initSaveState();

    expect(OneSignal._coreDirector._subscriptionModelStore._list()).toHaveLength(0);
  });

  test('clears stale registrationId and deviceId when App ID changes', async () => {
    await seedStaleState();
    await db.put('Ids', { type: 'userId', id: 'old-device-id' });

    await InitHelper.initSaveState();

    const regId = await db.get('Ids', 'registrationId');
    expect(regId?.id).toBeNull();
    const userId = await db.get('Ids', 'userId');
    expect(userId?.id).toBeNull();
  });

  test('saves the new App ID after migration', async () => {
    await seedStaleState();

    await InitHelper.initSaveState();

    const storedAppId = await db.get('Ids', 'appId');
    expect(storedAppId?.id).toBe(NEW_APP_ID);
  });

  test('does NOT clear state when App ID has not changed', async () => {
    await db.put('Ids', { type: 'appId', id: NEW_APP_ID });
    await db.put('Options', { key: 'isPushEnabled', value: true });
    await db.put('Options', { key: 'lastPushId', value: 'current-id' });
    await db.put('Options', {
      key: 'lastPushToken',
      value: 'current-token',
    });
    await db.put('Options', { key: 'lastOptedIn', value: true });

    await InitHelper.initSaveState();

    const appState = await getAppState();
    expect(appState.lastKnownPushEnabled).toBe(true);
    expect(appState.lastKnownPushId).toBe('current-id');
    expect(appState.lastKnownPushToken).toBe('current-token');
    expect(appState.lastKnownOptedIn).toBe(true);
  });

  test('does NOT clear state on first-ever initialization (no previous App ID)', async () => {
    await db.put('Options', { key: 'isPushEnabled', value: true });

    await InitHelper.initSaveState();

    const appState = await getAppState();
    expect(appState.lastKnownPushEnabled).toBe(true);

    const storedAppId = await db.get('Ids', 'appId');
    expect(storedAppId?.id).toBe(NEW_APP_ID);
  });

  test('defers App ID commit when readwrite breaker is tripped', async () => {
    await setupSubModelStore({ token: PUSH_TOKEN });
    await seedStaleState();
    await db.put('Ids', { type: 'userId', id: 'old-user-id' });
    // initSaveState clears the last push token, so only the browser's token finds the model.
    vi.spyOn(OneSignal._context._serviceWorkerManager, '_getRegistration').mockResolvedValue({
      pushManager: { getSubscription: () => Promise.resolve({ endpoint: PUSH_TOKEN }) },
    } as unknown as ServiceWorkerRegistration);
    localStorage.setItem('os_optedOut', 'false');
    OneSignal.config!.userConfig.notifyButton = { enable: false };
    vi.spyOn(OneSignal._context._serviceWorkerManager, '_installWorker').mockResolvedValue(
      undefined,
    );
    vi.spyOn(OneSignal._context._permissionManager, '_getPermissionStatus').mockResolvedValue(
      'granted',
    );
    const enqueueSpy = vi.spyOn(OneSignal._coreDirector._operationRepo, '_enqueue');

    vi.mocked(clientModule.isReadwriteWedged).mockReturnValue(true);

    const appStateReady = await InitHelper.initSaveState();
    await InitHelper.internalInit(appStateReady);

    expect(appStateReady).toBe(false);
    expect((await db.get('Ids', 'appId'))?.id).toBe(OLD_APP_ID);
    expect((await db.get('Ids', 'registrationId'))?.id).toBe('old-reg-token');
    expect((await db.get('Ids', 'userId'))?.id).toBe('old-user-id');
    const updateOps = enqueueSpy.mock.calls
      .map(([op]) => op)
      .filter((op) => op instanceof UpdateSubscriptionOperation);
    expect(updateOps).toHaveLength(0);
  });
});

// Keep last: the circuit breaker stays tripped for the rest of the file.
test('sessionInit: sends the opt-in again after the real breaker trips', async () => {
  localStorage.clear();
  TestEnvironment.initialize({ permission: 'granted' });
  OneSignal.config!.userConfig.notifyButton = { enable: false };
  vi.spyOn(OneSignal._context._serviceWorkerManager, '_installWorker').mockResolvedValue(undefined);
  const enqueueSpy = vi.spyOn(OneSignal._coreDirector._operationRepo, '_enqueue');
  await setupSubModelStore({ token: PUSH_TOKEN });
  localStorage.setItem('os_optedOut', 'false');

  const actual = await vi.importActual<typeof import('../database/client')>('../database/client');
  vi.mocked(clientModule.isReadwriteWedged).mockImplementation(actual.isReadwriteWedged);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const _db = await actual.getDb();
  vi.spyOn(_db, 'put').mockImplementation(() => new Promise(() => {}));
  const stalledWrite = db.put('Options', { key: 'pageTitle', value: 'title' });
  await vi.advanceTimersByTimeAsync(2000);
  await stalledWrite;
  vi.useRealTimers();
  expect(clientModule.isReadwriteWedged()).toBe(true);
  // The stored last push token reads as empty now, so only the browser's token finds the model.
  vi.spyOn(OneSignal._context._serviceWorkerManager, '_getRegistration').mockResolvedValue({
    pushManager: { getSubscription: () => Promise.resolve({ endpoint: PUSH_TOKEN }) },
  } as unknown as ServiceWorkerRegistration);

  await InitHelper.internalInit();

  const updateOps = enqueueSpy.mock.calls
    .map(([op]) => op)
    .filter((op) => op instanceof UpdateSubscriptionOperation);
  expect(updateOps).toHaveLength(1);
  expect(updateOps[0]).toMatchObject({
    enabled: true,
    notification_types: NotificationType._Subscribed,
  });
});
