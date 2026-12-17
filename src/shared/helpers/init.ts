import { ModelChangeTags } from 'src/core/types/models';

import Bell from '../../page/bell/Bell';
import type { AppConfig } from '../config/types';
import type { ContextInterface } from '../context/types';
import { db, getIdsValue, isReadwriteWedged } from '../database/client';
import { getSubscription, setSubscription } from '../database/subscription';
import type { OptionKey } from '../database/types';
import Log from '../libraries/Log';
import { CustomLinkManager } from '../managers/CustomLinkManager';
import { SubscriptionStrategyKind } from '../models/SubscriptionStrategyKind';
import { limitStorePut } from '../services/limitStore';
import OneSignalEvent from '../services/OneSignalEvent';
import { IS_SERVICE_WORKER } from '../utils/env';
import { once } from '../utils/utils';
import { getAppId } from './main';
import { incrementPageViewCount } from './pageview';
import { triggerNotificationPermissionChanged } from './permissions';
import { registerForPush } from './subscription';

/**
 * @param appStateReady False if initSaveState could not clear the previous app's state.
 */
export async function internalInit(appStateReady = true) {
  Log._debug('internalInit()');

  // Always check for an updated service worker
  await OneSignal._context._serviceWorkerManager._installWorker();

  const sessionManager = OneSignal._context._sessionManager;
  OneSignal._emitter.on(
    OneSignal.EVENTS.SESSION_STARTED,
    sessionManager._sendOnSessionUpdateFromPage.bind(sessionManager),
  );
  OneSignal._coreDirector._jwtTokenStore._addUpdateListener((externalId) => {
    void sessionManager._handleJwtUpdated(externalId);
  });
  incrementPageViewCount();

  if (document.visibilityState !== 'visible') {
    postponeSessionInitUntilPageIsInFocus(appStateReady);
    return;
  }

  await sessionInit(appStateReady);
}

function postponeSessionInitUntilPageIsInFocus(appStateReady: boolean): void {
  once(
    document,
    'visibilitychange',
    (_: unknown, destroyEventListener: () => void) => {
      if (document.visibilityState === 'visible') {
        destroyEventListener();
        void sessionInit(appStateReady);
      }
    },
    true,
  );
}

async function sessionInit(appStateReady: boolean): Promise<void> {
  Log._debug('sessionInit()');

  if (OneSignal._sessionInitAlreadyRunning) {
    Log._debug('sessionInit already running');
    return;
  }
  OneSignal._sessionInitAlreadyRunning = true;

  try {
    await doInitialize();
  } catch (err) {
    if (err instanceof Error) return;
    throw err;
  }

  /**
   * We don't want to resubscribe if the user is opted out, and we can't check on HTTP, because the promise will
   * prevent the popup from opening.
   */
  const optedOut = await OneSignal._context._subscriptionManager._isOptedOut();
  const isOptedOut = optedOut ?? false;
  // saves isOptedOut to localStorage. used for require user interaction functionality
  const subscription = await getSubscription();
  subscription.optedOut = optedOut as boolean | undefined;

  await setSubscription(subscription);
  await handleAutoResubscribe(optedOut);
  // After the breaker trips, the SDK drops IndexedDB writes, which can lose a queued
  // opt-in or opt-out update. A later load sends it if the stored model is out of date.
  // While wedged, the model can match the user's choice while the server does not, so
  // send the values even if none changed. An unknown opt-out reads as opted in, so skip
  // it, as handleAutoResubscribe does. Permission changes have their own update.
  // A model with no token, such as the placeholder from login, would send enabled false.
  // If the app ID changed and the reset did not finish, the model is from the previous app.
  if (
    appStateReady &&
    optedOut != null &&
    (await OneSignal._context._permissionManager._getPermissionStatus()) === 'granted' &&
    (await OneSignal._coreDirector._getPushSubscriptionModel())?.token
  ) {
    await OneSignal._context._subscriptionManager._updateNotificationTypes(isReadwriteWedged());
  }

  const isSubscribed = await OneSignal._context._subscriptionManager._isPushNotificationsEnabled();
  // saves isSubscribed to IndexedDb. used for require user interaction functionality
  await db.put('Options', { key: 'isPushEnabled', value: !!isSubscribed });

  if (OneSignal.config?.userConfig.promptOptions?.autoPrompt && !isOptedOut) {
    OneSignal._context._promptsManager._spawnAutoPrompts();
  }

  OneSignal._sessionInitAlreadyRunning = false;
  OneSignalEvent._trigger(OneSignal.EVENTS.SDK_INITIALIZED);
}

export async function registerForPushNotifications(): Promise<boolean> {
  return !!(await registerForPush());
}

/**
 * This event occurs after init.
 */
export async function onSdkInitialized() {
  const wasUserResubscribed: boolean = await processExpiringSubscriptions();

  /**
   * If user's subscription was expiring and we processed it, our backend would get a player#create request.
   * If user was not subscribed before and autoPrompting is on, user would get subscribed through player#create if
   *  he clicks allow in an automatic prompt.
   * If user has granted notification permissions but cleared the data and autoResubscribe is on, we will
   *  resubscribe with autoResubscribe flag.
   * In all other cases we would send an on_session request.
   */
  const isExistingUser: boolean =
    await OneSignal._context._subscriptionManager._isAlreadyRegisteredWithOneSignal();
  if (isExistingUser) {
    OneSignal._context._sessionManager._setupSessionEventListeners();
    if (!wasUserResubscribed) {
      await OneSignal._context._updateManager._sendOnSessionUpdate();
    }
  } else if (
    !OneSignal.config?.userConfig.promptOptions?.autoPrompt &&
    !OneSignal.config?.userConfig.autoResubscribe
  ) {
    await OneSignal._context._updateManager._sendOnSessionUpdate();
  }

  OneSignalEvent._trigger(OneSignal.EVENTS.SDK_INITIALIZED_PUBLIC);
}

/** Helper methods */
async function storeInitialValues() {
  const isPushEnabled = await OneSignal._context._subscriptionManager._isPushNotificationsEnabled();
  const notificationPermission = await OneSignal._context._permissionManager._getPermissionStatus();
  const isOptedOut = await OneSignal._context._subscriptionManager._isOptedOut();
  limitStorePut('subscription.optedOut', isOptedOut);
  await db.put('Options', {
    key: 'isPushEnabled',
    value: isPushEnabled,
  });
  await db.put('Options', {
    key: 'notificationPermission',
    value: notificationPermission,
  });
}

function setWelcomeNotificationFlag(): Promise<void> {
  /*
   * If the user has already granted permission, the user has previously
   * already subscribed. Don't show welcome notifications if the user is
   * automatically resubscribed.
   */
  const permission: NotificationPermission =
    OneSignal._context._permissionManager._getNotificationPermission(
      OneSignal._context._appConfig.safariWebId,
    );
  if (permission === 'granted') {
    OneSignal._doNotShowWelcomeNotification = true;
  }
  return Promise.resolve();
}

function establishServiceWorkerChannel(): Promise<void> {
  if (navigator.serviceWorker && window.isSecureContext) {
    try {
      OneSignal._context._serviceWorkerManager._establishServiceWorkerChannel();
    } catch (e) {
      Log._error(e);
    }
  }
  return Promise.resolve();
}

/** Entry method for any environment that sets expiring subscriptions. */
export async function processExpiringSubscriptions(): Promise<boolean> {
  const context: ContextInterface = OneSignal._context;

  Log._debug('Checking sub expiration');
  const isSubscriptionExpiring = await context._subscriptionManager._isSubscriptionExpiring();
  if (!isSubscriptionExpiring) {
    Log._debug('Sub not expired');
    return false;
  }

  Log._debug('Sub expiring');
  const rawPushSubscription = await context._subscriptionManager._subscribe(
    SubscriptionStrategyKind._SubscribeNew,
  );
  await context._subscriptionManager._registerSubscription(rawPushSubscription);
  return true;
}

async function doInitialize(): Promise<void> {
  const promises: Promise<void>[] = [];

  // Store initial values of notification permission, user ID, and manual subscription status
  // This is done so that the values can be later compared to see if anything changed
  promises.push(storeInitialValues());
  promises.push(installNativePromptPermissionChangedHook());
  promises.push(setWelcomeNotificationFlag());
  promises.push(establishServiceWorkerChannel());
  showNotifyButton();
  promises.push(showPromptsFromWebConfigEditor());

  try {
    await Promise.all(promises);
  } catch (e) {
    Log._error(e);
    throw new Error('Unknown init error');
  }
}

function showNotifyButton() {
  if (!IS_SERVICE_WORKER && !OneSignal._notifyButton) {
    OneSignal.config!.userConfig.notifyButton = OneSignal.config!.userConfig.notifyButton || {};
    if (OneSignal.config!.userConfig.bell) {
      // If both bell and notifyButton, notifyButton's options take precedence
      OneSignal.config!.userConfig.bell = {
        ...OneSignal.config!.userConfig.bell,
        ...OneSignal.config!.userConfig.notifyButton,
      };
      OneSignal.config!.userConfig.notifyButton = {
        ...OneSignal.config!.userConfig.notifyButton,
        ...OneSignal.config!.userConfig.bell,
      };
    }

    const displayPredicate = OneSignal.config!.userConfig.notifyButton!.displayPredicate;
    if (displayPredicate && typeof displayPredicate === 'function') {
      OneSignal._emitter.once(OneSignal.EVENTS.SDK_INITIALIZED, async () => {
        const predicateValue = await Promise.resolve(
          OneSignal.config!.userConfig.notifyButton!.displayPredicate?.(),
        );
        if (predicateValue !== false) {
          OneSignal._notifyButton = new Bell(OneSignal.config!.userConfig.notifyButton!);
          void OneSignal._notifyButton._create();
        } else {
          Log._debug('Notify button predicate returned false');
        }
      });
    } else {
      OneSignal._notifyButton = new Bell(OneSignal.config!.userConfig.notifyButton!);
      void OneSignal._notifyButton._create();
    }
  }
}

async function showPromptsFromWebConfigEditor() {
  const config: AppConfig = OneSignal.config!;
  if (config.userConfig.promptOptions) {
    await new CustomLinkManager(config.userConfig.promptOptions.customlink)._initialize();
  }
}

async function installNativePromptPermissionChangedHook() {
  try {
    if (navigator.permissions) {
      const permissionStatus = await navigator.permissions.query({
        name: 'notifications',
      });
      // NOTE: Safari 16.4 has a bug where onchange callback never fires
      permissionStatus.onchange = function () {
        void triggerNotificationPermissionChanged();
      };
    }
  } catch (e) {
    // Some browsers (Safari 16.3 and older) have the API navigator.permissions.query, but don't support the
    // { name: 'notifications' } param and throws.
    Log._warn(`Permission change hook failed: ${String(e)}`);
  }
}

export async function saveInitOptions() {
  const opPromises: Promise<any>[] = [];

  const persistNotification = OneSignal.config?.userConfig.persistNotification;
  opPromises.push(
    db.put('Options', {
      key: 'persistNotification',
      value: persistNotification != null ? persistNotification : true,
    }),
  );

  const webhookOptions = OneSignal.config?.userConfig.webhooks;
  ['notification.willDisplay', 'notification.clicked', 'notification.dismissed'].forEach(
    (event) => {
      if (webhookOptions && webhookOptions[event as keyof typeof webhookOptions]) {
        opPromises.push(
          db.put('Options', {
            key: `webhooks.${event}` as OptionKey,
            value: webhookOptions[event as keyof typeof webhookOptions],
          }),
        );
      } else {
        opPromises.push(
          db.put('Options', {
            key: `webhooks.${event}` as OptionKey,
            value: false,
          }),
        );
      }
    },
  );
  if (webhookOptions && webhookOptions.cors) {
    opPromises.push(db.put('Options', { key: `webhooks.cors`, value: true }));
  } else {
    opPromises.push(db.put('Options', { key: `webhooks.cors`, value: false }));
  }

  if (OneSignal.config?.userConfig.notificationClickHandlerMatch) {
    opPromises.push(
      db.put('Options', {
        key: 'notificationClickHandlerMatch',
        value: OneSignal.config.userConfig.notificationClickHandlerMatch,
      }),
    );
  } else {
    opPromises.push(
      db.put('Options', {
        key: 'notificationClickHandlerMatch',
        value: 'exact',
      }),
    );
  }

  if (OneSignal.config?.userConfig.notificationClickHandlerAction) {
    opPromises.push(
      db.put('Options', {
        key: 'notificationClickHandlerAction',
        value: OneSignal.config.userConfig.notificationClickHandlerAction,
      }),
    );
  } else {
    opPromises.push(
      db.put('Options', {
        key: 'notificationClickHandlerAction',
        value: 'navigate',
      }),
    );
  }
  return Promise.all(opPromises);
}

/**
 * @returns False if the app ID changed and the SDK could not clear the previous app's state.
 */
export async function initSaveState(overridingPageTitle?: string): Promise<boolean> {
  const appId = getAppId();
  const config: AppConfig = OneSignal.config!;

  const previousAppId = await getIdsValue<string>('appId');
  if (previousAppId && previousAppId !== appId) {
    Log._info(`App ID changed ${previousAppId} -> ${appId}, clearing state`);
    await db.put('Options', { key: 'isPushEnabled', value: null });
    await db.put('Options', { key: 'lastPushId', value: null });
    await db.put('Options', { key: 'lastPushToken', value: null });
    await db.put('Options', { key: 'lastOptedIn', value: null });
    // Bail out if the reset writes got circuit-broken. Committing the new
    // appId now would strand the previous app's metadata under it, and the
    // `previousAppId !== appId` gate above would keep us out of this branch
    // on later loads — leaving the stale values permanent. Skipping the
    // appId commit instead lets a future non-wedged load complete the reset.
    if (isReadwriteWedged()) return false;
    await db.put('Ids', { type: 'registrationId', id: null });
    await db.put('Ids', { type: 'userId', id: null });
    OneSignal._coreDirector._subscriptionModelStore._clear(ModelChangeTags._Hydrate);
  }

  await db.put('Ids', { type: 'appId', id: appId });
  const pageTitle: string =
    overridingPageTitle || config.siteName || document.title || 'Notification';
  await db.put('Options', { key: 'pageTitle', value: pageTitle });
  Log._info(`Set pageTitle to be '${pageTitle}'.`);
  // The worker reads this key only while the inline images flag is on there.
  await db.put('Options', { key: 'defaultIcon', value: config.defaultIconUrl ?? null });
  return true;
}

async function handleAutoResubscribe(isOptedOut: boolean | null | undefined) {
  Log._info('handleAutoResubscribe', {
    autoResubscribe: OneSignal.config?.userConfig.autoResubscribe,
    isOptedOut,
  });
  // An unknown opt-out (IndexedDB wedged before the localStorage migration) must not
  // resubscribe: registering saves optedOut false and hides the legacy value.
  if (OneSignal.config?.userConfig.autoResubscribe && isOptedOut === false) {
    const currentPermission: NotificationPermission =
      OneSignal._context._permissionManager._getNotificationPermission(
        OneSignal._context._appConfig.safariWebId,
      );
    if (currentPermission == 'granted') {
      await registerForPush();
    }
  }
}

export function errorIfInitAlreadyCalled() {
  if (OneSignal._initCalled) throw new Error('SDK already initialized');
  OneSignal._initCalled = true;
}
