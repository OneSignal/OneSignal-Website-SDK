import { APP_ID, DEFAULT_USER_AGENT, SUB_ID, USER_AGENTS } from '__test__/constants';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import MockNotification from '__test__/support/mocks/MockNotification';
import { SubscriptionModel } from 'src/core/models/SubscriptionModel';
import { ModelChangeTags } from 'src/core/types/models';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { db } from '../database/client';
import { getAppState, setAppState } from '../database/config';
import { SubscriptionType } from '../subscriptions/constants';
import type { SubscriptionTypeValue } from '../subscriptions/types';
import { encodeRFC3986URIComponent } from '../utils/encode';
import {
  forgetRemovedSafariLegacyGrant,
  getStoredSafariLegacyToken,
  getSubscriptionType,
  useSafariLegacyPush,
} from './detect';

let getOneSignalApiUrl: typeof import('src/shared/environment/detect').getOneSignalApiUrl;

const resetModules = async () => {
  vi.resetModules();
  getOneSignalApiUrl = (await import('src/shared/environment/detect')).getOneSignalApiUrl;
};

const FAKE_SAFARI_WEB_ID = 'web.onesignal.auto.017d7a1b-f1ef-4fce-a00c-21a546b5491d';

const mockSafariPushNotification = (
  permission: 'default' | 'granted' | 'denied',
  deviceToken: string | null,
) => {
  Object.defineProperty(window, 'safari', {
    value: {
      pushNotification: {
        permission: () => ({ permission, deviceToken }),
      },
    },
    writable: true,
    configurable: true,
  });
};

const clearSafariWindow = () => {
  Object.defineProperty(window, 'safari', {
    value: undefined,
    writable: true,
    configurable: true,
  });
};

const mockVapidSupport = () => {
  window.PushSubscriptionOptions = {
    prototype: {
      // @ts-expect-error - we're mocking the PushSubscriptionOptions type
      applicationServerKey: undefined,
    },
  };
};

const clearVapidSupport = () => {
  delete (globalThis as any).PushSubscriptionOptions;
};

describe('Environment Helper', () => {
  test('can get api url ', async () => {
    // staging
    (global as any).__API_TYPE__ = 'staging';
    (global as any).__API_ORIGIN__ = 'onesignal-staging.com';
    await resetModules();
    expect(getOneSignalApiUrl().toString()).toBe('https://onesignal-staging.com/api/v1/');

    // development -  turbine endpoint
    (global as any).__API_ORIGIN__ = 'localhost';
    (global as any).__API_TYPE__ = 'development';
    await resetModules();
    expect(getOneSignalApiUrl().toString()).toBe('http://localhost:3000/api/v1/');
    expect(
      getOneSignalApiUrl({
        action: 'outcomes',
      }).toString(),
    ).toBe('http://localhost:18080/api/v1/');
    // base.ts passes the percent-encoded path, so the match has to survive the encoder.
    const featuresAction = ['apps', APP_ID, 'sdk', 'features', 'web', '160610']
      .map(encodeRFC3986URIComponent)
      .join('/');
    expect(getOneSignalApiUrl({ action: featuresAction }).toString()).toBe(
      'http://localhost:18080/api/v1/',
    );

    // production
    (global as any).__API_TYPE__ = 'production';
    await resetModules();
    expect(getOneSignalApiUrl().toString()).toBe('https://api.onesignal.com/');

    // production - legacy
    expect(
      getOneSignalApiUrl({
        legacy: true,
      }).toString(),
    ).toBe('https://onesignal.com/api/v1/');
  });
});

describe('useSafariLegacyPush', () => {
  beforeEach(() => {
    TestEnvironment.initialize();
    clearSafariWindow();
    mockVapidSupport();
  });
  test('returns false when window.safari is undefined', () => {
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns false when safari.pushNotification is undefined', () => {
    Object.defineProperty(window, 'safari', {
      value: {},
      writable: true,
      configurable: true,
    });
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns false when safariWebId is not configured', () => {
    mockSafariPushNotification('granted', 'abc123');
    OneSignal.config!.safariWebId = undefined;
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns false when legacy permission is "default" (new user on Safari 16.4+)', () => {
    mockSafariPushNotification('default', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns false when legacy permission is "denied"', () => {
    mockSafariPushNotification('denied', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns false when permission is "granted" but deviceToken is null', () => {
    mockSafariPushNotification('granted', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(useSafariLegacyPush()).toBe(false);
  });

  test('returns true when user has an active legacy subscription', () => {
    mockSafariPushNotification('granted', 'aabbccdd11223344');
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(useSafariLegacyPush()).toBe(true);
  });

  test('returns true on Safari < 16.4 (no VAPID support) even for new users', () => {
    clearVapidSupport();
    mockSafariPushNotification('default', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(useSafariLegacyPush()).toBe(true);
  });
});

describe('getSubscriptionType', () => {
  beforeEach(() => {
    TestEnvironment.initialize();
    clearSafariWindow();
    mockVapidSupport();
  });

  test('returns SafariLegacyPush for existing legacy Safari subscribers', () => {
    mockSafariPushNotification('granted', 'aabbccdd11223344');
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(getSubscriptionType()).toBe(SubscriptionType._SafariLegacyPush);
  });

  test('returns SafariPush (VAPID) for new Safari users on Safari 16.4+', () => {
    mockSafariPushNotification('default', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(getSubscriptionType()).not.toBe(SubscriptionType._SafariLegacyPush);
  });

  test('does not return SafariLegacyPush when safari window exists but no legacy subscription', () => {
    mockSafariPushNotification('denied', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(getSubscriptionType()).not.toBe(SubscriptionType._SafariLegacyPush);
  });

  test('returns SafariLegacyPush on Safari < 16.4 (no VAPID support)', () => {
    clearVapidSupport();
    mockSafariPushNotification('default', null);
    OneSignal.config!.safariWebId = FAKE_SAFARI_WEB_ID;
    expect(getSubscriptionType()).toBe(SubscriptionType._SafariLegacyPush);
  });
});

describe('getStoredSafariLegacyToken', () => {
  const LEGACY_DEVICE_TOKEN = 'aabbccdd11223344';

  const setUserAgent = (userAgent: string) => {
    Object.defineProperty(navigator, 'userAgent', { value: userAgent, writable: true });
  };

  const storePushSubscription = async (
    permission: NotificationPermission,
    type: SubscriptionTypeValue = SubscriptionType._SafariLegacyPush,
  ) => {
    TestEnvironment.initialize({ permission });
    const pushModel = new SubscriptionModel();
    pushModel._initializeFromJson({ id: SUB_ID, token: LEGACY_DEVICE_TOKEN, type });
    OneSignal._coreDirector._subscriptionModelStore._replaceAll(
      [pushModel],
      ModelChangeTags._NoPropogate,
    );
    await setAppState({ ...(await getAppState()), lastKnownPushToken: LEGACY_DEVICE_TOKEN });
  };

  beforeEach(() => {
    setUserAgent(USER_AGENTS.SAFARI_MAC);
    clearSafariWindow();
  });

  afterEach(() => {
    setUserAgent(DEFAULT_USER_AGENT);
    MockNotification.permission = 'default';
    vi.restoreAllMocks();
  });

  test('returns the token of a stored legacy subscription when window.safari is undefined', async () => {
    await storePushSubscription('granted');
    expect(await getStoredSafariLegacyToken()).toBe(LEGACY_DEVICE_TOKEN);
  });

  test('returns undefined when the permission is not "granted"', async () => {
    await storePushSubscription('default');
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });

  test('returns undefined when the stored subscription is a VAPID subscription', async () => {
    await storePushSubscription('granted', SubscriptionType._SafariPush);
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });

  test('does not read IndexedDB when no legacy subscription is stored', async () => {
    await storePushSubscription('granted', SubscriptionType._SafariPush);
    const dbGet = vi.spyOn(db, 'get');

    await getStoredSafariLegacyToken();

    expect(dbGet).not.toHaveBeenCalled();
  });

  test('returns undefined after the SDK saw the permission "default"', async () => {
    await storePushSubscription('default');
    await forgetRemovedSafariLegacyGrant('default');

    MockNotification.permission = 'granted';
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });

  test('returns the token after the SDK saw the permission "denied"', async () => {
    await storePushSubscription('denied');
    await forgetRemovedSafariLegacyGrant('denied');

    MockNotification.permission = 'granted';
    expect(await getStoredSafariLegacyToken()).toBe(LEGACY_DEVICE_TOKEN);
  });

  test('the permission "default" does not change a browser that has the legacy Safari API', async () => {
    await storePushSubscription('default');
    mockSafariPushNotification('default', null);
    await forgetRemovedSafariLegacyGrant('default');

    clearSafariWindow();
    MockNotification.permission = 'granted';
    expect(await getStoredSafariLegacyToken()).toBe(LEGACY_DEVICE_TOKEN);
  });

  test('returns undefined when no push subscription is stored', async () => {
    TestEnvironment.initialize({ permission: 'granted' });
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });

  test('returns undefined when the legacy Safari API is available', async () => {
    await storePushSubscription('granted');
    mockSafariPushNotification('granted', LEGACY_DEVICE_TOKEN);
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });

  test('returns undefined on a browser that is not Safari', async () => {
    await storePushSubscription('granted');
    setUserAgent(DEFAULT_USER_AGENT);
    expect(await getStoredSafariLegacyToken()).toBeUndefined();
  });
});
