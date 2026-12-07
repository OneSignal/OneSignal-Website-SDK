import { DEFAULT_USER_AGENT, USER_AGENTS } from '__test__/constants';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import {
  createSubscriptionFn,
  createUserFn,
  getNotificationIcons,
  setCreateUserResponse,
} from '__test__/support/helpers/requests';
import { setupLoadStylesheet } from '__test__/support/helpers/setup';
import { MockServiceWorker } from '__test__/support/mocks/MockServiceWorker';
import Bell from 'src/page/bell/Bell';
import { PushNotSupportedError } from 'src/shared/errors/common';
import Log from 'src/shared/libraries/Log';
import { CustomLinkManager } from 'src/shared/managers/CustomLinkManager';
import { SubscriptionStrategyKind } from 'src/shared/models/SubscriptionStrategyKind';
import {
  CUSTOM_LINK_CSS_CLASSES,
  CUSTOM_LINK_CSS_SELECTORS,
  SLIDEDOWN_CSS_IDS,
} from 'src/shared/slidedown/constants';
import { SubscriptionType } from 'src/shared/subscriptions/constants';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

const SAFARI_WEB_ID = 'web.onesignal.auto.017d7a1b-f1ef-4fce-a00c-21a546b5491d';
const LEGACY_DEVICE_TOKEN = 'aabbccdd11223344';

const setUserAgent = (userAgent: string) => {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, writable: true });
};

const setSafariWindow = (value: Window['safari']) => {
  Object.defineProperty(window, 'safari', { value, writable: true, configurable: true });
};

// jsdom has no PushSubscriptionOptions, so the browser in these tests has no standard Web Push.
const loadBrowserWithOnlyLegacyPush = (
  permission: NotificationPermission,
  deviceToken: string | null,
) => {
  TestEnvironment.initialize({
    initOneSignalId: true,
    overrideServerConfig: { config: { safari_web_id: SAFARI_WEB_ID } },
  });
  const requestPermission = vi.fn(
    (_url: string, _webId: string | undefined, _data: unknown, callback: (data: any) => void) =>
      callback({ permission: 'granted', deviceToken: LEGACY_DEVICE_TOKEN }),
  );
  setSafariWindow({
    pushNotification: {
      permission: () => ({ permission, deviceToken }),
      requestPermission,
    } as NonNullable<Window['safari']>['pushNotification'],
  });
  return requestPermission;
};

const subscribe = () =>
  OneSignal._context._subscriptionManager._subscribe(SubscriptionStrategyKind._ResubscribeExisting);

describe('Safari with only legacy push', () => {
  beforeEach(() => {
    setUserAgent(USER_AGENTS.SAFARI_MAC);
    document.body.innerHTML = '';
    localStorage.clear();
    createUserFn.mockClear();
    createSubscriptionFn.mockClear();
    getNotificationIcons();
    vi.spyOn(Log, '_error').mockImplementation(() => '');
  });

  afterEach(() => {
    setUserAgent(DEFAULT_USER_AGENT);
    setSafariWindow(undefined);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('user with no legacy grant', () => {
    test('a subscribe call fails and shows no legacy prompt', async () => {
      const requestPermission = loadBrowserWithOnlyLegacyPush('default', null);
      const onPromptDisplayed = vi.fn();
      OneSignal._emitter.on(OneSignal.EVENTS.PERMISSION_PROMPT_DISPLAYED, onPromptDisplayed);

      await expect(subscribe()).rejects.toBe(PushNotSupportedError);

      expect(requestPermission).not.toHaveBeenCalled();
      expect(onPromptDisplayed).not.toHaveBeenCalled();
      expect(OneSignal._coreDirector._subscriptionModelStore._list()).toEqual([]);
    });

    test('Notifications.requestPermission() resolves to false and sends no request', async () => {
      const requestPermission = loadBrowserWithOnlyLegacyPush('default', null);

      await expect(OneSignal.Notifications.requestPermission()).resolves.toBe(false);

      expect(requestPermission).not.toHaveBeenCalled();
      expect(createUserFn).not.toHaveBeenCalled();
      expect(createSubscriptionFn).not.toHaveBeenCalled();
    });

    test('Notifications.isPushSupported() returns false', () => {
      loadBrowserWithOnlyLegacyPush('default', null);

      expect(OneSignal.Notifications.isPushSupported()).toBe(false);
    });

    test('the push slidedown does not show', async () => {
      loadBrowserWithOnlyLegacyPush('default', null);
      setupLoadStylesheet();

      await OneSignal.Slidedown.promptPush();

      expect(document.getElementById(SLIDEDOWN_CSS_IDS._Container)).toBeNull();
    });

    test('the bell does not show', async () => {
      loadBrowserWithOnlyLegacyPush('default', null);
      setupLoadStylesheet();
      vi.stubGlobal('CSS', { supports: () => true });

      await new Bell({ enable: true })._create();

      expect(document.getElementById('onesignal-bell-container')).toBeNull();
    });

    test('the custom link does not show', async () => {
      loadBrowserWithOnlyLegacyPush('default', null);
      setupLoadStylesheet();
      const containerClass = CUSTOM_LINK_CSS_SELECTORS._ContainerSelector.replace('.', '');
      document.body.innerHTML = `<div class="${containerClass}"></div>`;

      await new CustomLinkManager({
        enabled: true,
        unsubscribeEnabled: true,
        text: { explanation: 'hello', subscribe: 'Subscribe', unsubscribe: 'Unsubscribe' },
      })._initialize();

      const container = document.querySelector<HTMLElement>(`.${containerClass}`);
      expect(container?.classList.contains(CUSTOM_LINK_CSS_CLASSES._Hide)).toBe(true);
      expect(container?.children.length).toBe(0);
    });
  });

  describe('user with a legacy grant and no stored OneSignal data', () => {
    test('a subscribe call uses the device token of the grant and shows no prompt', async () => {
      const requestPermission = loadBrowserWithOnlyLegacyPush(
        'granted',
        LEGACY_DEVICE_TOKEN.toUpperCase(),
      );
      setCreateUserResponse();

      const rawPushSubscription = await subscribe();

      expect(rawPushSubscription.safariDeviceToken).toBe(LEGACY_DEVICE_TOKEN);
      expect(requestPermission).not.toHaveBeenCalled();
      expect(OneSignal._coreDirector._subscriptionModelStore._list()).toMatchObject([
        { type: SubscriptionType._SafariLegacyPush, token: LEGACY_DEVICE_TOKEN },
      ]);
    });

    test('Notifications.isPushSupported() returns true', () => {
      loadBrowserWithOnlyLegacyPush('granted', LEGACY_DEVICE_TOKEN);

      expect(OneSignal.Notifications.isPushSupported()).toBe(true);
    });

    test('the push slidedown shows', async () => {
      loadBrowserWithOnlyLegacyPush('granted', LEGACY_DEVICE_TOKEN);
      setupLoadStylesheet();

      await OneSignal.Slidedown.promptPush();

      expect(document.getElementById(SLIDEDOWN_CSS_IDS._Container)).not.toBeNull();
    });
  });
});

Object.defineProperty(global.navigator, 'serviceWorker', {
  value: new MockServiceWorker(),
  writable: true,
});
