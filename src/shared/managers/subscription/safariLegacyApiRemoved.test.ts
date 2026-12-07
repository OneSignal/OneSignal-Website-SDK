import {
  BASE_SUB,
  DEFAULT_USER_AGENT,
  ONESIGNAL_ID,
  SUB_ID,
  USER_AGENTS,
} from '__test__/constants';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import {
  createSubscriptionFn,
  createUserFn,
  setUpdateSubscriptionResponse,
  updateSubscriptionFn,
} from '__test__/support/helpers/requests';
import MockNotification from '__test__/support/mocks/MockNotification';
import {
  mockPushManager,
  mockPushSubscription,
  MockServiceWorker,
} from '__test__/support/mocks/MockServiceWorker';
import { SubscriptionModel } from 'src/core/models/SubscriptionModel';
import { ModelChangeTags } from 'src/core/types/models';
import { db } from 'src/shared/database/client';
import { getAppState, setAppState } from 'src/shared/database/config';
import { getSubscription, setSubscription } from 'src/shared/database/subscription';
import * as detect from 'src/shared/environment/detect';
import { internalInit } from 'src/shared/helpers/init';
import { getCurrentPushToken } from 'src/shared/helpers/main';
import { triggerNotificationPermissionChanged } from 'src/shared/helpers/permissions';
import { registerForPush } from 'src/shared/helpers/subscription';
import { checkAndTriggerSubscriptionChanged } from 'src/shared/listeners';
import { DeliveryPlatformKind } from 'src/shared/models/DeliveryPlatformKind';
import { SubscriptionType } from 'src/shared/subscriptions/constants';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { DEFAULT_DEVICE_ID } from './constants';

const SAFARI_WEB_ID = 'web.onesignal.auto.017d7a1b-f1ef-4fce-a00c-21a546b5491d';
const LEGACY_DEVICE_TOKEN = 'aabbccdd11223344';

const setUserAgent = (userAgent: string) => {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, writable: true });
};

// The state that an earlier Safari version, with the legacy API, left in the SDK storage.
const loadLegacySubscriber = async (permission: NotificationPermission) => {
  TestEnvironment.initialize({
    initOneSignalId: true,
    permission,
    overrideServerConfig: { config: { safari_web_id: SAFARI_WEB_ID } },
  });

  const pushModel = new SubscriptionModel();
  pushModel._initializeFromJson({
    ...BASE_SUB,
    id: SUB_ID,
    onesignalId: ONESIGNAL_ID,
    token: LEGACY_DEVICE_TOKEN,
    type: SubscriptionType._SafariLegacyPush,
  });
  OneSignal._coreDirector._subscriptionModelStore._replaceAll(
    [pushModel],
    ModelChangeTags._NoPropogate,
  );

  const subscription = await getSubscription();
  subscription.deviceId = DEFAULT_DEVICE_ID;
  subscription.subscriptionToken = LEGACY_DEVICE_TOKEN;
  subscription.optedOut = false;
  await setSubscription(subscription);

  await db.put('Options', { key: 'notificationPermission', value: 'granted' });
  await setAppState({
    ...(await getAppState()),
    lastKnownPushEnabled: true,
    lastKnownPushId: SUB_ID,
    lastKnownPushToken: LEGACY_DEVICE_TOKEN,
    lastKnownOptedIn: true,
  });

  return pushModel;
};

const lastUpdateRequest = () => updateSubscriptionFn.mock.lastCall?.[0]?.subscription;

describe('legacy Safari subscriber on a Safari version without window.safari', () => {
  beforeEach(() => {
    setUserAgent(USER_AGENTS.SAFARI_MAC);
    Object.defineProperty(window, 'safari', {
      value: undefined,
      writable: true,
      configurable: true,
    });
    updateSubscriptionFn.mockClear();
    createUserFn.mockClear();
    createSubscriptionFn.mockClear();
    mockPushManager.subscribe.mockClear();
    mockPushManager.getSubscription.mockResolvedValue(null as unknown as PushSubscription);
    setUpdateSubscriptionResponse({ subscriptionId: SUB_ID });
  });

  afterEach(() => {
    setUserAgent(DEFAULT_USER_AGENT);
    delete (globalThis as any).PushSubscriptionOptions;
    mockPushManager.getSubscription.mockResolvedValue(mockPushSubscription);
    mockPushManager.subscribe.mockResolvedValue(mockPushSubscription);
    MockNotification.permission = 'default';
    vi.restoreAllMocks();
  });

  test('Notification.permission "default": the SDK sets the legacy subscription to not subscribed', async () => {
    const pushModel = await loadLegacySubscriber('default');

    await triggerNotificationPermissionChanged();

    await vi.waitUntil(() => lastUpdateRequest()?.enabled === false, { interval: 1 });
    expect(lastUpdateRequest()).toMatchObject({
      type: SubscriptionType._SafariLegacyPush,
      token: LEGACY_DEVICE_TOKEN,
      enabled: false,
    });
    expect(pushModel.id).toBe(SUB_ID);
    expect(pushModel.enabled).toBe(false);
    expect(createUserFn).not.toHaveBeenCalled();
    expect(createSubscriptionFn).not.toHaveBeenCalled();
  });

  test('Notification.permission "granted": a subscribe call keeps the legacy subscription', async () => {
    const pushModel = await loadLegacySubscriber('granted');
    // detect.ts reads PushSubscriptionOptions once, when the module loads, and jsdom
    // does not define it. The last test in this file checks the real detection.
    vi.spyOn(detect, 'getSubscriptionType').mockReturnValue(SubscriptionType._SafariPush);

    expect(detect.useSafariLegacyPush()).toBe(false);
    expect(await registerForPush()).toMatchObject({ subscriptionToken: LEGACY_DEVICE_TOKEN });

    await vi.waitUntil(() => updateSubscriptionFn.mock.calls.length > 0, { interval: 1 });
    expect(mockPushManager.subscribe).not.toHaveBeenCalled();
    updateSubscriptionFn.mock.calls.forEach(([request]) => {
      expect(request.subscription).toEqual({
        type: SubscriptionType._SafariLegacyPush,
        token: LEGACY_DEVICE_TOKEN,
        enabled: true,
        notification_types: BASE_SUB.notification_types,
      });
    });
    expect(pushModel.id).toBe(SUB_ID);
    expect(pushModel.type).toBe(SubscriptionType._SafariLegacyPush);
    expect(pushModel.token).toBe(LEGACY_DEVICE_TOKEN);
    expect((await getSubscription()).subscriptionToken).toBe(LEGACY_DEVICE_TOKEN);
    expect(createUserFn).not.toHaveBeenCalled();
    expect(createSubscriptionFn).not.toHaveBeenCalled();
  });

  test('Notification.permission "granted": the subscription check finds no change with no service worker', async () => {
    await loadLegacySubscriber('granted');
    expect(
      await OneSignal._context._serviceWorkerManager._getOneSignalRegistration(),
    ).toBeUndefined();
    const onChange = vi.fn();
    OneSignal._emitter.on(OneSignal.EVENTS.SUBSCRIPTION_CHANGED, onChange);

    expect(await getCurrentPushToken()).toBe(LEGACY_DEVICE_TOKEN);
    expect(await OneSignal._context._subscriptionManager._isPushNotificationsEnabled()).toBe(true);
    await checkAndTriggerSubscriptionChanged();

    expect(onChange).not.toHaveBeenCalled();
    expect((await getAppState()).lastKnownPushToken).toBe(LEGACY_DEVICE_TOKEN);
    expect(updateSubscriptionFn).not.toHaveBeenCalled();
  });

  test('permission "default", then a new grant: the SDK does a VAPID subscribe on the same subscription', async () => {
    const pushModel = await loadLegacySubscriber('default');
    vi.spyOn(detect, 'getSubscriptionType').mockReturnValue(SubscriptionType._SafariPush);
    await triggerNotificationPermissionChanged();
    await vi.waitUntil(() => lastUpdateRequest()?.enabled === false, { interval: 1 });

    MockNotification.permission = 'granted';
    expect(await getCurrentPushToken()).toBeUndefined();
    await registerForPush();

    expect(mockPushManager.subscribe).toHaveBeenCalled();
    await vi.waitUntil(() => lastUpdateRequest()?.type === SubscriptionType._SafariPush, {
      interval: 1,
    });
    expect(lastUpdateRequest()).toMatchObject({
      type: SubscriptionType._SafariPush,
      token: mockPushSubscription.endpoint,
      enabled: true,
    });
    expect(pushModel.id).toBe(SUB_ID);
    expect(createUserFn).not.toHaveBeenCalled();
    expect(createSubscriptionFn).not.toHaveBeenCalled();
  });

  test('permission "denied", then "granted" with no prompt: the SDK keeps the legacy subscription', async () => {
    const pushModel = await loadLegacySubscriber('denied');
    vi.spyOn(detect, 'getSubscriptionType').mockReturnValue(SubscriptionType._SafariPush);
    await triggerNotificationPermissionChanged();
    await vi.waitUntil(() => lastUpdateRequest()?.enabled === false, { interval: 1 });

    MockNotification.permission = 'granted';
    expect(await registerForPush()).toMatchObject({ subscriptionToken: LEGACY_DEVICE_TOKEN });

    expect(mockPushManager.subscribe).not.toHaveBeenCalled();
    await vi.waitUntil(() => lastUpdateRequest()?.enabled === true, { interval: 1 });
    expect(lastUpdateRequest()).toMatchObject({
      type: SubscriptionType._SafariLegacyPush,
      token: LEGACY_DEVICE_TOKEN,
      enabled: true,
    });
    expect(pushModel.id).toBe(SUB_ID);
  });

  test('page load with the permission "default": the SDK records that the legacy grant is gone', async () => {
    await loadLegacySubscriber('default');
    await db.put('Options', { key: 'notificationPermission', value: 'default' });
    OneSignal.config!.userConfig.notifyButton = { enable: false };

    await internalInit();

    MockNotification.permission = 'granted';
    expect(await getCurrentPushToken()).toBeUndefined();
  });

  // Keep this test last: vi.resetModules() gives later imports a new module graph.
  test('detects SafariPush when the browser supports VAPID', async () => {
    TestEnvironment.initialize({
      initOneSignalId: true,
      overrideServerConfig: { config: { safari_web_id: SAFARI_WEB_ID } },
    });
    (globalThis as any).PushSubscriptionOptions = {
      prototype: { applicationServerKey: undefined },
    };
    vi.resetModules();
    const freshDetect = await import('src/shared/environment/detect');

    expect(freshDetect.useSafariLegacyPush()).toBe(false);
    expect(freshDetect.getSubscriptionType()).toBe(SubscriptionType._SafariPush);
    expect(freshDetect.getDeviceType()).toBe(DeliveryPlatformKind._SafariVapid);
  });
});

Object.defineProperty(global.navigator, 'serviceWorker', {
  value: new MockServiceWorker(),
  writable: true,
});
