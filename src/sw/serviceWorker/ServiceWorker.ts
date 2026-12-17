import * as OneSignalApiBase from 'src/shared/api/base';
import { downloadSWServerAppConfig } from 'src/shared/api/sw';
import { getServerAppConfig } from 'src/shared/config/app';
import type { AppConfig } from 'src/shared/config/types';
import { db, getCurrentSession, getOptionsValue } from 'src/shared/database/client';
import { getAppState, getDBAppConfig } from 'src/shared/database/config';
import {
  putNotificationClickedForOutcomes,
  putNotificationReceivedForOutcomes,
} from 'src/shared/database/notifications';
import { getSubscription } from 'src/shared/database/subscription';
import { getDeviceType } from 'src/shared/environment/detect';
import { FeatureFlag, isFeatureEnabledInWorker } from 'src/shared/features/featureFlags';
import { delay, redactJwt } from 'src/shared/helpers/general';
import {
  deactivateSession,
  sendSessionHeartbeat,
  serializeSessionRefresh,
  switchSessionUser,
  upsertSession,
} from 'src/shared/helpers/service-worker';
import Log from 'src/shared/libraries/Log';
import {
  type NotificationWillDisplayResponsePayload,
  WorkerMessengerCommand,
} from 'src/shared/libraries/workerMessenger/constants';
import { WorkerMessengerSW } from 'src/shared/libraries/workerMessenger/sw';
import type { WorkerMessengerMessage } from 'src/shared/libraries/workerMessenger/types';
import ContextSW from 'src/shared/models/ContextSW';
import type { DeliveryPlatformKindValue } from 'src/shared/models/DeliveryPlatformKind';
import { RawPushSubscription } from 'src/shared/models/RawPushSubscription';
import { SubscriptionStrategyKind } from 'src/shared/models/SubscriptionStrategyKind';
import type {
  IMutableOSNotification,
  IOSNotification,
  NotificationClickEventInternal,
} from 'src/shared/notifications/types';
import { SessionStatus } from 'src/shared/session/constants';
import { isBackgroundOrigin } from 'src/shared/session/helpers';
import {
  type PageVisibilityRequest,
  type PageVisibilityResponse,
  type SessionOriginValue,
  type UpsertOrDeactivateSessionPayload,
} from 'src/shared/session/types';
import { NotificationType } from 'src/shared/subscriptions/constants';
import type { NotificationTypeValue } from 'src/shared/subscriptions/types';
import { Browser } from 'src/shared/useragent/constants';
import { getBrowserName } from 'src/shared/useragent/detect';
import { VERSION } from 'src/shared/utils/env';
import { drainSessionRequests } from 'src/sw/sessionRequests/sender';

import { cancelableTimeout, type CancelableTimeoutPromise } from '../helpers/CancelableTimeout';
import { inlineImage } from '../helpers/inlineImage';
import {
  isValidPayload,
  toNativeNotificationAction,
  toOSNotification,
} from '../helpers/notifications';
import {
  notificationClick,
  notificationDismissed,
  notificationWillDisplay,
} from '../webhooks/notifications/webhookNotificationEvent';
import { getPushSubscriptionIdByToken } from './helpers';
import type {
  OSMinifiedNotificationPayload,
  OSServiceWorkerFields,
  SubscriptionChangeEvent,
} from './types';

declare const self: ServiceWorkerGlobalScope & OSServiceWorkerFields;

const MAX_CONFIRMED_DELIVERY_DELAY = 25;
// How long to wait for a visible page to answer the NotificationWillDisplay broadcast.
// A visible page that does not run the SDK never answers.
export const NOTIFICATION_WILL_DISPLAY_TIMEOUT_MS = 2_000;
const workerMessenger = new WorkerMessengerSW(undefined);

// Will-display checks waiting for a page's answer, keyed by notification id so
// that overlapping pushes each get their own answer.
const pendingDisplayChecks = new Map<string, (preventDefault: boolean) => void>();

async function getPushSubscriptionId(): Promise<string | undefined> {
  const pushSubscription = await self.registration.pushManager.getSubscription();
  const pushToken = pushSubscription?.endpoint;
  if (!pushToken) return undefined;
  return getPushSubscriptionIdByToken(pushToken);
}

/**
 * Service worker entry point.
 */
export function run() {
  self.addEventListener('activate', onServiceWorkerActivated);
  self.addEventListener('online', () => void drainSessionRequests());
  self.addEventListener('push', onPushReceived);
  self.addEventListener('notificationclose', (event: NotificationEvent) =>
    event.waitUntil(onNotificationClosed(event)),
  );
  self.addEventListener('notificationclick', (event: NotificationEvent) =>
    event.waitUntil(onNotificationClicked(event)),
  );
  self.addEventListener('pushsubscriptionchange', (event: Event) => {
    (event as FetchEvent).waitUntil(
      onPushSubscriptionChange(event as unknown as SubscriptionChangeEvent),
    );
  });

  self.addEventListener('message', (event: ExtendableMessageEvent) => {
    const data: WorkerMessengerMessage = event.data;
    const payload = data?.payload;

    switch (data?.command) {
      case WorkerMessengerCommand._SessionUpsert:
        Log._debug('[SW] SessionUpsert');
        debounceRefreshSession(event, payload as UpsertOrDeactivateSessionPayload);
        break;
      case WorkerMessengerCommand._SessionDeactivate:
        Log._debug('[SW] SessionDeactivate');
        debounceRefreshSession(event, payload as UpsertOrDeactivateSessionPayload);
        break;
      case WorkerMessengerCommand._SessionHeartbeat:
        Log._debug('[SW] SessionHeartbeat');
        event.waitUntil(
          sendSessionHeartbeat(payload as UpsertOrDeactivateSessionPayload).catch((e) =>
            Log._error('[SW] heartbeat failed', e),
          ),
        );
        break;
      case WorkerMessengerCommand._SessionUserSwitch:
        Log._debug('[SW] SessionUserSwitch');
        lastUserSwitch = {
          payload: payload as UpsertOrDeactivateSessionPayload,
          seq: ++userSwitchSeq,
        };
        event.waitUntil(
          switchSessionUser(payload as UpsertOrDeactivateSessionPayload, () =>
            hasFocusedClient((payload as UpsertOrDeactivateSessionPayload).isSafari),
          ).catch((e) => Log._error('[SW] session user switch failed', e)),
        );
        break;
      default:
        return;
    }
  });
  /*
    According to
    https://w3c.github.io/ServiceWorker/#run-service-worker-algorithm:

    "user agents are encouraged to show a warning that the event listeners
    must be added on the very first evaluation of the worker script."

    We have to register our event handler statically (not within an
    asynchronous method) so that the browser can optimize not waking up the
    service worker for events that aren't known for sure to be listened for.

    Also see: https://github.com/w3c/ServiceWorker/issues/1156
  */
  Log._debug('Setting up message listeners');

  // delay for setting up test mocks like global.ServiceWorkerGlobalScope
  setTimeout(() => {
    // self.addEventListener('message') is statically added inside the listen() method
    workerMessenger._listen();

    // Install messaging event handlers for page <-> service worker communication
    setupMessageListeners();

    // Best effort: the worker may stop before this finishes, and the next start retries.
    void drainSessionRequests();
  }, 0);
}

export async function getAppId(): Promise<string> {
  if (self.location.search) {
    const match = self.location.search.match(/appId=([0-9a-z-]+)&?/i);
    // Successful regex matches are at position 1
    if (match && match.length > 1) {
      const appId = match[1];
      return appId;
    }
  }
  const { appId } = await getDBAppConfig();
  return appId;
}

function setupMessageListeners() {
  workerMessenger._on(WorkerMessengerCommand._WorkerVersion, () => {
    Log._debug('[SW] Worker version msg');
    void workerMessenger._broadcast(WorkerMessengerCommand._WorkerVersion, VERSION);
  });
  workerMessenger._on(WorkerMessengerCommand._Subscribe, async (appConfigBundle: AppConfig) => {
    const appConfig = appConfigBundle;
    Log._debug('[SW] Subscribe msg');
    const context = new ContextSW(appConfig);
    const rawSubscription = await context._subscriptionManager._subscribe(
      SubscriptionStrategyKind._ResubscribeExisting,
    );
    const subscription = await context._subscriptionManager._registerSubscription(rawSubscription);
    void workerMessenger._broadcast(WorkerMessengerCommand._Subscribe, subscription._serialize());
  });
  workerMessenger._on(WorkerMessengerCommand._SubscribeNew, async (appConfigBundle: AppConfig) => {
    const appConfig = appConfigBundle;
    Log._debug('[SW] Subscribe new msg');
    const context = new ContextSW(appConfig);
    const rawSubscription = await context._subscriptionManager._subscribe(
      SubscriptionStrategyKind._SubscribeNew,
    );
    const subscription = await context._subscriptionManager._registerSubscription(rawSubscription);

    void workerMessenger._broadcast(
      WorkerMessengerCommand._SubscribeNew,
      subscription._serialize(),
    );
  });

  workerMessenger._on(
    WorkerMessengerCommand._AreYouVisibleResponse,
    (payload: PageVisibilityResponse) => {
      Log._debug('[SW] AreYouVisible response', payload);

      const timestamp = payload.timestamp;
      if (payload.focused) focusPolls.get(timestamp)?.(true);
      if (self.clientsStatus?.timestamp !== timestamp) {
        return;
      }

      self.clientsStatus.receivedResponsesCount++;
      if (payload.focused) {
        self.clientsStatus.hasAnyActiveSessions = true;
      }
    },
  );
  workerMessenger._on(WorkerMessengerCommand._SetLogging, (payload: { shouldLog: boolean }) => {
    if (payload.shouldLog) {
      self.shouldLog = true;
    } else {
      self.shouldLog = false;
    }
  });

  workerMessenger._on(
    WorkerMessengerCommand._NotificationWillDisplayResponse,
    (payload: NotificationWillDisplayResponsePayload) => {
      Log._debug('[SW] NotifWillDisplay response', payload);
      pendingDisplayChecks.get(payload.notificationId)?.(payload.preventDefault);
    },
  );

  workerMessenger._on(
    WorkerMessengerCommand._DisplayNotification,
    async (payload: { notification: IOSNotification }) => {
      Log._debug('[SW] DisplayNotification', payload);
      await displayNotification(payload.notification as IMutableOSNotification);
    },
  );
}

/**
 * Checks for visible window clients and, if any exist, broadcasts the
 * notification event and waits for the page's preventDefault response.
 * Returns false (show notification) immediately when no visible clients
 * are present, skipping the broadcast entirely.
 *
 * Since preventDefault() is synchronous, the page responds immediately
 * after receiving the broadcast. If no page responds in time (e.g. the
 * visible page does not load the SDK), the notification is shown.
 */
async function shouldPreventNotificationDisplay(notif: IOSNotification): Promise<boolean> {
  const clients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });

  if (clients.length === 0) {
    Log._debug('[SW] No window clients, showing notif');
    return false;
  }

  const visibleClients = clients.filter(
    (client) => (client as WindowClient).visibilityState === 'visible',
  );

  if (visibleClients.length === 0) {
    Log._debug('[SW] No visible clients, showing notif');
    return false;
  }

  Log._debug(`[SW] ${visibleClients.length} visible clients, awaiting preventDefault`);

  // Deferred promise: store the resolve callback so the
  // _NotificationWillDisplayResponse handler can settle it.
  // Must be created BEFORE broadcasting to avoid a race condition.
  const preventDefaultPromise = new Promise<boolean>((resolve) => {
    const settle = (preventDefault: boolean) => {
      clearTimeout(timer);
      pendingDisplayChecks.delete(notif.notificationId);
      resolve(preventDefault);
    };
    // Show the notification if no page responds in time
    const timer = setTimeout(() => settle(false), NOTIFICATION_WILL_DISPLAY_TIMEOUT_MS);
    pendingDisplayChecks.set(notif.notificationId, settle);
  });

  await workerMessenger
    ._broadcast(WorkerMessengerCommand._NotificationWillDisplay, {
      notification: notif,
    })
    .catch((e) => Log._error(e));

  return preventDefaultPromise;
}

/**
 * Occurs when a push message is received.
 * This method handles the receipt of a push signal on all web browsers except Safari, which uses the OS to handle
 * notifications.
 */
function onPushReceived(event: PushEvent): void {
  Log._debug('onPushReceived:', event);

  event.waitUntil(
    parseOrFetchNotifications(event)
      .then(async (rawNotificationsArray: OSMinifiedNotificationPayload[]) => {
        //Display push notifications in the order we received them
        const notificationEventPromiseFns = [];
        const notificationReceivedPromises: Promise<void>[] = [];
        const appId = await getAppId();

        for (const rawNotification of rawNotificationsArray) {
          Log._debug('Raw Notification:', rawNotification);
          const notification = toOSNotification(rawNotification);

          notificationReceivedPromises.push(
            putNotificationReceivedForOutcomes(appId, notification),
          );
          // TODO: decide what to do with all the notif received promises
          // Probably should have it's own error handling but not blocking the rest of the execution?

          // Never nest the following line in a callback from the point of entering from retrieveNotifications
          notificationEventPromiseFns.push(
            (async (notif: IOSNotification) => {
              const shouldPreventDisplay = await shouldPreventNotificationDisplay(notif);

              const pushSubscriptionId = await getPushSubscriptionId();
              void notificationWillDisplay(notif, pushSubscriptionId);

              if (shouldPreventDisplay) {
                Log._debug(`[SW] Display prevented: ${notif.notificationId}`);
                // Still send confirmed delivery even if display is prevented
                return sendConfirmedDelivery(notif);
              }

              return displayNotification(notif)
                .then(() => sendConfirmedDelivery(notif))
                .catch((e) => Log._error(e));
            }).bind(null, notification),
          );
        }

        // @ts-expect-error - TODO: improve type
        return notificationEventPromiseFns.reduce((p, fn) => {
          // @ts-expect-error - TODO: improve type
          return (p = p.then(fn));
        }, Promise.resolve());
      })
      .catch((e) => {
        Log._debug('Failed to display notif:', e);
      }),
  );
}

/**
 * Confirmed Delivery isn't supported on Safari since they are very strict about the amount
 * of time you have to finish the onpush event. Spending to much time in the onpush event
 * will cause the push endpoint to become revoked!, causing the device to stop receiving pushes!
 *
 * iPadOS 16.4 it was observed to be only about 10 secounds.
 * macOS 13.3 didn't seem to have this restriction when testing up to a 25 secound delay, however
 * to be safe we are disabling it for all Safari browsers.
 */
function browserSupportsConfirmedDelivery(): boolean {
  return getBrowserName() !== Browser._Safari;
}

/**
 * Makes a PUT call to log the delivery of the notification
 * @param notification A JSON object containing notification details.
 * @returns {Promise}
 */
async function sendConfirmedDelivery(notification: IOSNotification): Promise<void | null> {
  if (!notification) return;

  if (!browserSupportsConfirmedDelivery()) return null;

  if (!notification.confirmDelivery) return;

  const appId = await getAppId();
  const pushSubscriptionId = await getPushSubscriptionId();

  // app and notification ids are required, decided to exclude deviceId from required params
  // In rare case we don't have it we can still report as confirmed to backend to increment count
  const hasRequiredParams = !!(appId && notification.notificationId);
  if (!hasRequiredParams) return;

  // JSON.stringify() does not include undefined values
  // Our response will not contain those fields here which have undefined values
  const postData = {
    player_id: pushSubscriptionId,
    app_id: appId,
    device_type: getDeviceType(),
  };

  Log._debug('sendConfirmedDelivery:', notification);

  await delay(Math.floor(Math.random() * MAX_CONFIRMED_DELIVERY_DELAY * 1_000));
  await OneSignalApiBase.put(
    ['notifications', notification.notificationId, 'report_received'],
    postData,
  );
}

/**
 * Gets an array of window clients
 * @returns {Promise}
 */
async function getWindowClients(): Promise<ReadonlyArray<WindowClient>> {
  return await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
}

/** Pending focus polls by request timestamp. */
const focusPolls = new Map<number, (focused: boolean) => void>();

/** Safari reports every client as unfocused, so there each page is asked. */
async function hasFocusedClient(isSafari: boolean | undefined): Promise<boolean> {
  const clients = await getWindowClients();
  if (!isSafari) return clients.some((c) => c.focused);
  const timestamp = Date.now();
  const payload: PageVisibilityRequest = { timestamp };
  return new Promise((resolve) => {
    focusPolls.set(timestamp, resolve);
    setTimeout(() => {
      focusPolls.delete(timestamp);
      resolve(false);
    }, 500);
    clients.forEach((c) =>
      c.postMessage({ command: WorkerMessengerCommand._AreYouVisible, payload }),
    );
  });
}

async function updateSessionBasedOnHasActive(
  event: ExtendableMessageEvent,
  hasAnyActiveSessions: boolean,
  options: UpsertOrDeactivateSessionPayload,
  userSwitchSeqAtMessage: number,
) {
  debouncedBackgroundOrigin = undefined;
  const cancelableFinalize = await serializeSessionRefresh<CancelableTimeoutPromise | void>(() =>
    hasAnyActiveSessions ? upsertSession(options) : deactivateSession(options),
  );
  if (cancelableFinalize) {
    self.cancel = cancelableFinalize.cancel;
    event.waitUntil(cancelableFinalize.promise);
  }
  // The refresh used a payload from before the switch, so it may have started
  // the session for the previous user. A switch for the user it follows is a no-op.
  if (lastUserSwitch && lastUserSwitch.seq > userSwitchSeqAtMessage) {
    const { payload } = lastUserSwitch;
    await switchSessionUser(payload, () => hasFocusedClient(payload.isSafari));
  }
}

async function refreshSession(
  event: ExtendableMessageEvent,
  options: UpsertOrDeactivateSessionPayload,
  userSwitchSeqAtMessage: number,
): Promise<void> {
  Log._debug('[SW] refreshSession');
  /**
   * getWindowClients -> check for the first focused
   * unfortunately, not enough for safari, it always returns false for focused state of a client
   * have to workaround it with messaging to the client.
   */
  const windowClients = await getWindowClients();

  if (options.isSafari) {
    checkIfAnyClientsFocusedAndUpdateSession(event, windowClients, options, userSwitchSeqAtMessage);
  } else {
    const hasAnyActiveSessions: boolean = windowClients.some((w) => (w as WindowClient).focused);
    Log._debug('[SW] hasAnyActive', hasAnyActiveSessions);
    await updateSessionBasedOnHasActive(
      event,
      hasAnyActiveSessions,
      options,
      userSwitchSeqAtMessage,
    );
  }
}

function checkIfAnyClientsFocusedAndUpdateSession(
  event: ExtendableMessageEvent,
  windowClients: ReadonlyArray<Client>,
  sessionInfo: UpsertOrDeactivateSessionPayload,
  userSwitchSeqAtMessage: number,
): void {
  const timestamp = new Date().getTime();
  self.clientsStatus = {
    timestamp,
    sentRequestsCount: 0,
    receivedResponsesCount: 0,
    hasAnyActiveSessions: false,
  };
  const payload: PageVisibilityRequest = { timestamp };
  windowClients.forEach((c) => {
    // keeping track of number of sent requests mostly for debugging purposes
    self.clientsStatus!.sentRequestsCount++;
    c.postMessage({ command: WorkerMessengerCommand._AreYouVisible, payload });
  });
  const updateOnHasActive = async () => {
    Log._debug('updateSessionBasedOnHasActive', self.clientsStatus);
    await updateSessionBasedOnHasActive(
      event,
      self.clientsStatus!.hasAnyActiveSessions,
      sessionInfo,
      userSwitchSeqAtMessage,
    );
    self.clientsStatus = undefined;
  };
  const getClientStatusesCancelable = cancelableTimeout(updateOnHasActive, 0.5);
  self.cancel = getClientStatusesCancelable.cancel;
  event.waitUntil(getClientStatusesCancelable.promise);
}

/**
 * A hiding tab sends both blur and hidden, in either order, and the debounce
 * keeps only the last payload. Kept until the refresh queues its session
 * update, so a blur that lands last, or cancels the Safari visibility poll,
 * still counts as the tab hiding. Cleared before that update waits on an
 * earlier one, so a later blur is not taken as a hide.
 */
let debouncedBackgroundOrigin: SessionOriginValue | undefined;

/**
 * Upserts and deactivates wait out the debounce, but a switch runs at once. A
 * login right after load can thus reach the worker before the upsert that
 * starts the session, so that refresh runs the last switch again.
 */
let lastUserSwitch: { payload: UpsertOrDeactivateSessionPayload; seq: number } | undefined;
let userSwitchSeq = 0;

function debounceRefreshSession(
  event: ExtendableMessageEvent,
  payload: UpsertOrDeactivateSessionPayload,
) {
  Log._debug('[SW] debounceRefresh', redactJwt(payload));
  if (isBackgroundOrigin(payload.sessionOrigin)) debouncedBackgroundOrigin = payload.sessionOrigin;
  const userSwitchSeqAtMessage = userSwitchSeq;

  if (self.cancel) {
    self.cancel();
    self.cancel = undefined;
  }

  const executeRefreshSession = async () => {
    const sessionOrigin = debouncedBackgroundOrigin ?? payload.sessionOrigin;
    await refreshSession(event, { ...payload, sessionOrigin }, userSwitchSeqAtMessage);
  };

  const cancelableRefreshSession = cancelableTimeout(executeRefreshSession, 1);
  self.cancel = cancelableRefreshSession.cancel;
  event.waitUntil(cancelableRefreshSession.promise);
}

/**
 * Given an image URL, returns a proxied HTTPS image using the https://images.weserv.nl service.
 * For a null image, returns null so that no icon is displayed.
 * If the image protocol is HTTPS, or origin contains localhost or starts with 192.168.*.*, we do not proxy the image.
 * @param imageUrl An HTTP or HTTPS image URL.
 */
function ensureImageResourceHttps(imageUrl?: string) {
  if (imageUrl) {
    try {
      const parsedImageUrl = new URL(imageUrl);
      if (
        parsedImageUrl.hostname === 'localhost' ||
        parsedImageUrl.hostname.indexOf('192.168') !== -1 ||
        parsedImageUrl.hostname === '127.0.0.1' ||
        parsedImageUrl.protocol === 'https:'
      ) {
        return imageUrl;
      }
      if (
        parsedImageUrl.hostname === 'i0.wp.com' ||
        parsedImageUrl.hostname === 'i1.wp.com' ||
        parsedImageUrl.hostname === 'i2.wp.com' ||
        parsedImageUrl.hostname === 'i3.wp.com'
      ) {
        /* Their site already uses Jetpack, just make sure Jetpack is HTTPS */
        return `https://${parsedImageUrl.hostname}${parsedImageUrl.pathname}`;
      }
      /* HTTPS origin hosts can be used by prefixing the hostname with ssl: */
      const replacedImageUrl = parsedImageUrl.host + parsedImageUrl.pathname;
      return `https://i0.wp.com/${replacedImageUrl}`;
    } catch (e) {
      // A URL the parser rejects may still load in the browser, so keep it.
      Log._error('ensureImageHttps:', e);
      return imageUrl;
    }
  }
  return undefined;
}

/**
 * Given a structured notification object, HTTPS-ifies the notification icons and action button icons, if they exist.
 */
function ensureNotificationResourcesHttps(notification: IMutableOSNotification) {
  if (notification) {
    if (notification.icon) {
      notification.icon = ensureImageResourceHttps(notification.icon);
    }
    if (notification.image) {
      notification.image = ensureImageResourceHttps(notification.image);
    }
    if (notification.actionButtons && notification.actionButtons.length > 0) {
      for (const button of notification.actionButtons) {
        if (button.icon) {
          button.icon = ensureImageResourceHttps(button.icon);
        }
      }
    }
  }
}

// Workaround: For Chromium browsers displaying an extra notification, even
// when background rules are followed.
// For reference, the notification body is "This site has been updated in the background".
// https://issues.chromium.org/issues/378103918
function requiresMacOS15ChromiumAfterDisplayWorkaround(): boolean {
  const userAgentData = (navigator as any).userAgentData;
  const isMacOS = userAgentData?.platform === 'macOS';
  const isChromium = !!userAgentData?.brands?.some(
    (item: { brand: string }) => item.brand === 'Chromium',
  );
  return isMacOS && isChromium;
}

/**
 * Actually displays a visible notification to the user.
 * Any event needing to display a notification calls this so that all the display options can be centralized here.
 * @param notification A structured notification object.
 */
async function displayNotification(notification: IMutableOSNotification) {
  Log._debug('displayNotification:', notification);

  // Use the default title if one isn't provided
  const defaultTitle = await getTitle();
  const inline = await isFeatureEnabledInWorker(FeatureFlag._InlineNotificationImages);
  // Use the default icon if one isn't provided. The page stores it for every
  // app, so the worker uses it only while the flag is on.
  const defaultIcon = inline ? await getOptionsValue<string>('defaultIcon') : null;
  // Get option of whether we should leave notification displaying indefinitely
  const persistNotification = await getOptionsValue<boolean>('persistNotification');

  // Get app ID for tag value
  const appId = await getAppId();

  notification.title = notification.title ? notification.title : defaultTitle;
  notification.icon = notification.icon ? notification.icon : defaultIcon ? defaultIcon : undefined;

  ensureNotificationResourcesHttps(notification);

  // `data` and the click handlers keep the remote URLs; only the display
  // options get the inlined bytes.
  // On Chrome for macOS the server sets the icon to the notification image
  // when one is present. That icon is not inlined.
  const iconIsImage = !!notification.image && notification.icon === notification.image;
  const [icon, badge] = inline
    ? await Promise.all([
        iconIsImage ? notification.icon : inlineImage(notification.icon),
        inlineImage(notification.badgeIcon),
      ])
    : [notification.icon, notification.badgeIcon];

  const notificationOptions: NotificationOptions = {
    body: notification.body,
    icon,
    /*
     On Chrome 56, a large image can be displayed:
     https://bugs.chromium.org/p/chromium/issues/detail?id=614456
     */
    // @ts-expect-error - image is not standard?
    image: notification.image,
    /*
     On Chrome 44+, use this property to store extra information which
     you can read back when the notification gets invoked from a
     notification click or dismissed event. We serialize the
     notification in the 'data' field and read it back in other events.
     See:
     https://developers.google.com/web/updates/2015/05/notifying-you-of-changes-to-notifications?hl=en
     */
    data: notification,
    /*
     On Chrome 48+, action buttons show below the message body of the
     notification. Clicking either button takes the user to a link. See:
     https://developers.google.com/web/updates/2016/01/notification-actions
     */
    actions: toNativeNotificationAction(notification.actionButtons),
    /*
     Tags are any string value that groups notifications together. Two
     or notifications sharing a tag replace each other.
     */
    tag: notification.topic || appId,
    /*
     On Chrome 47+ (desktop), notifications will be dismissed after 20
     seconds unless requireInteraction is set to true. See:
     https://developers.google.com/web/updates/2015/10/notification-requireInteractiom
     */
    requireInteraction: persistNotification !== false,
    /*
     On Chrome 50+, by default notifications replacing
     identically-tagged notifications no longer vibrate/signal the user
     that a new notification has come in. This flag allows subsequent
     notifications to re-alert the user. See:
     https://developers.google.com/web/updates/2016/03/notifications
     */
    renotify: true,
    /*
     On Chrome 53+, returns the URL of the image used to represent the
     notification when there is not enough space to display the
     notification itself.

     The URL of an image to represent the notification when there is not
     enough space to display the notification itself such as, for
     example, the Android Notification Bar. On Android devices, the
     badge should accommodate devices up to 4x resolution, about 96 by
     96 px, and the image will be automatically masked.
     */
    badge,
  };

  await self.registration.showNotification(notification.title, notificationOptions);

  if (requiresMacOS15ChromiumAfterDisplayWorkaround()) {
    await delay(1_000);
  }
}

/**
 * Returns false if the given URL matches a few special URLs designed to skip opening a URL when clicking a
 * notification. Otherwise returns true and the link will be opened.
 * @param url
 */
function shouldOpenNotificationUrl(url: string) {
  return (
    url !== 'javascript:void(0);' && url !== 'do_not_open' && !url.includes('_osp=do_not_open')
  );
}

/**
 * Occurs when a notification is dismissed by the user (clicking the 'X') or all notifications are cleared.
 * Supported on: Chrome 50+ only
 */
async function onNotificationClosed(event: NotificationEvent) {
  Log._debug('onNotificationClosed:', event);
  const notification = event.notification.data as IOSNotification;

  workerMessenger
    ._broadcast(WorkerMessengerCommand._NotificationDismissed, notification)
    .catch((e) => Log._error(e));
  const pushSubscriptionId = await getPushSubscriptionId();

  void notificationDismissed(notification, pushSubscriptionId);
}

/**
 * After clicking a notification, determines the URL to open based on whether an action button was clicked or the
 * notification body was clicked.
 */
async function getNotificationUrlToOpen(
  notification: IOSNotification,
  actionId?: string,
): Promise<string> {
  // If the user clicked an action button, use the URL provided by the action button.
  // Unless the action button URL is null
  if (actionId) {
    const clickedButton = notification?.actionButtons?.find(
      (button) => button.actionId === actionId,
    );
    if (clickedButton?.launchURL && clickedButton.launchURL !== '') {
      return clickedButton.launchURL;
    }
  }

  if (notification.launchURL && notification.launchURL !== '') {
    return notification.launchURL;
  }

  const { defaultNotificationUrl: dbDefaultNotificationUrl } = await getAppState();
  if (dbDefaultNotificationUrl) {
    return dbDefaultNotificationUrl;
  }

  return location.origin;
}

/**
 * Occurs when the notification's body or action buttons are clicked. Does not occur if the notification is
 * dismissed by clicking the 'X' icon. See the notification close event for the dismissal event.
 */
async function onNotificationClicked(event: NotificationEvent) {
  Log._debug('onNotificationClicked:', event);

  // Close the notification first here, before we do anything that might fail
  event.notification.close();

  const osNotification = event.notification.data as IOSNotification;

  let notificationClickHandlerMatch = 'exact';
  let notificationClickHandlerAction = 'navigate';

  const matchPreference = await getOptionsValue<string>('notificationClickHandlerMatch');
  if (matchPreference) notificationClickHandlerMatch = matchPreference;

  const actionPreference = await getOptionsValue<string>('notificationClickHandlerAction');
  if (actionPreference) notificationClickHandlerAction = actionPreference;

  const launchUrl = await getNotificationUrlToOpen(osNotification, event.action);
  const notificationOpensLink: boolean = shouldOpenNotificationUrl(launchUrl);
  const appId = await getAppId();
  const deviceType = getDeviceType();

  const notificationClickEvent: NotificationClickEventInternal = {
    notification: osNotification,
    result: {
      actionId: event.action,
      url: launchUrl,
    },
    timestamp: new Date().getTime(),
  };

  Log._info('NotificationClicked', notificationClickEvent);
  const saveNotificationClickedPromise = (async (notificationClickEvent) => {
    try {
      const existingSession = await getCurrentSession();
      if (existingSession && existingSession.status === SessionStatus._Active) {
        return;
      }

      // The session row is left alone: a finalize can delete it during this
      // write, and writing it back would restore an ended session. The upsert
      // that follows reads the click when it starts a new session.
      await putNotificationClickedForOutcomes(appId, notificationClickEvent);
    } catch (e) {
      Log._error('Failed to save click', e);
    }
  })(notificationClickEvent);

  // Start making REST API requests BEFORE self.clients.openWindow is called.
  // It will cause the service worker to stop on Chrome for Android when site is added to the home screen.
  const pushSubscriptionId = await getPushSubscriptionId();
  const convertedAPIRequests = sendConvertedAPIRequests(
    appId,
    pushSubscriptionId,
    notificationClickEvent,
    deviceType,
  );

  /*
   Check if we can focus on an existing tab instead of opening a new url.
   If an existing tab with exactly the same URL already exists, then this existing tab is focused instead of
   an identical new tab being created. With a special setting, any existing tab matching the origin will
   be focused instead of an identical new tab being created.
   */
  const activeClients = await getWindowClients();
  let doNotOpenLink = false;
  for (const client of activeClients) {
    const clientUrl = client.url;
    let clientOrigin = '';
    try {
      clientOrigin = new URL(clientUrl).origin;
    } catch (e) {
      Log._error('Failed to get origin:', e);
    }
    let launchOrigin = null;
    try {
      // Check if the launchUrl is valid; it can be null
      launchOrigin = new URL(launchUrl).origin;
    } catch (e) {
      Log._error('Failed parse URL:', e);
    }

    if (
      (notificationClickHandlerMatch === 'exact' && clientUrl === launchUrl) ||
      (notificationClickHandlerMatch === 'origin' && clientOrigin === launchOrigin)
    ) {
      if (
        client.url === launchUrl ||
        (notificationClickHandlerAction === 'focus' && clientOrigin === launchOrigin)
      ) {
        workerMessenger._unicast(
          WorkerMessengerCommand._NotificationClicked,
          notificationClickEvent,
          client,
        );
        try {
          if (client instanceof WindowClient) await client.focus();
        } catch (e) {
          Log._error('Failed to focus:', client, e);
        }
      } else {
        /*
        We must focus first; once the client navigates away, it may not be on a domain the same domain, and
        the client ID may change, making it unable to focus.

        client.navigate() is available on Chrome 49+ and Firefox 50+.
         */
        if (client instanceof WindowClient && client.navigate) {
          try {
            Log._debug('Attempting focus()');
            if (client instanceof WindowClient) await client.focus();
          } catch (e) {
            Log._error('Failed to focus:', client, e);
          }
          try {
            if (notificationOpensLink) {
              Log._debug(`Redirecting to ${launchUrl}`);
              await client.navigate(launchUrl);
            } else {
              Log._debug('Skipping nav, special link');
            }
          } catch (e) {
            Log._error('Failed to navigate:', client, launchUrl, e);
          }
        } else {
          // If client.navigate() isn't available, we have no other option but to open a new tab to the URL.
          await openUrl(launchUrl);
        }
      }
      doNotOpenLink = true;
      break;
    }
  }

  if (notificationOpensLink && !doNotOpenLink) {
    await openUrl(launchUrl);
  }
  if (saveNotificationClickedPromise) {
    await saveNotificationClickedPromise;
  }

  return await convertedAPIRequests;
}

/**
 * Makes network calls for the notification open event to;
 *    1. OneSignal.com to increase the notification open count.
 *    2. A website developer defined webhook URL, if set.
 */
async function sendConvertedAPIRequests(
  appId: string | undefined | null,
  pushSubscriptionId: string | undefined,
  notificationClickEvent: NotificationClickEventInternal,
  deviceType: DeliveryPlatformKindValue,
): Promise<void> {
  const notificationData = notificationClickEvent.notification;

  if (!notificationData.notificationId) {
    console.error('No notification id, skipping networks calls to report open!');
    return;
  }

  let onesignalRestPromise: Promise<any> | undefined;

  if (appId) {
    onesignalRestPromise = OneSignalApiBase.put(
      ['notifications', notificationData.notificationId],
      {
        app_id: appId,
        player_id: pushSubscriptionId,
        opened: true,
        device_type: deviceType,
      },
    );
  } else {
    console.error('No app Id, skipping OneSignal API call for notification open!');
  }

  await notificationClick(notificationClickEvent, pushSubscriptionId);
  if (onesignalRestPromise) await onesignalRestPromise;
}

/**
 * Attempts to open the given url in a new browser tab. Called when a notification is clicked.
 * @param url May not be well-formed.
 */
async function openUrl(url: string): Promise<Client | null> {
  Log._debug('Opening URL:', url);
  try {
    return await self.clients.openWindow(url);
  } catch (e) {
    Log._warn(`Failed to open URL '${url}':`, e);
    return null;
  }
}

/**
 * Fires when the ServiceWorker can control pages.
 * @param event
 */
function onServiceWorkerActivated(event: ExtendableEvent) {
  Log._info(`Service Worker activated (version ${VERSION})`);
  event.waitUntil(self.clients.claim());
}

async function onPushSubscriptionChange(event: SubscriptionChangeEvent) {
  Log._debug('onPushSubscriptionChange:', event);

  const appId = await getAppId();
  if (!appId) {
    // Without an app ID, we can't make any calls
    return;
  }
  const appConfig = await getServerAppConfig({ appId }, downloadSWServerAppConfig);
  if (!appConfig) {
    // Without a valid app config (e.g. deleted app), we can't make any calls
    return;
  }
  const context = new ContextSW(appConfig);

  const deviceIdExists = !!(await getSubscription()).deviceId;

  // Get our new push subscription
  let rawPushSubscription: RawPushSubscription | undefined;

  // Set it initially by the provided new push subscription
  const providedNewSubscription = event.newSubscription;
  if (providedNewSubscription) {
    rawPushSubscription = RawPushSubscription._setFromW3cSubscription(providedNewSubscription);
  } else {
    // Otherwise set our push registration by resubscribing
    try {
      rawPushSubscription = await context._subscriptionManager._subscribe(
        SubscriptionStrategyKind._SubscribeNew,
      );
    } catch {
      // Let rawPushSubscription be null
    }
  }
  const hasNewSubscription = !!rawPushSubscription;

  if (!deviceIdExists && !hasNewSubscription) {
    await db.delete('Ids', 'userId');
    await db.delete('Ids', 'registrationId');
  } else {
    /*
      Determine subscription state we should set new record to.

      If the permission is revoked, we should set the subscription state to permission revoked.
     */
    let subscriptionState: null | NotificationTypeValue = null;
    const pushPermission = Notification.permission;

    if (pushPermission !== 'granted') {
      subscriptionState = NotificationType._PermissionRevoked;
    } else if (!rawPushSubscription) {
      /*
        If it's not a permission revoked issue, the subscription expired or was revoked by the
        push server.
       */
      subscriptionState = NotificationType._PushSubscriptionRevoked;
    }

    // rawPushSubscription may be null if no push subscription was retrieved
    await context._subscriptionManager._registerSubscription(
      rawPushSubscription,
      subscriptionState,
    );
  }
}

/**
 * Returns a promise that is fulfilled with either the default title from the database (first priority) or the page title from the database (alternate result).
 */
function getTitle(): Promise<string> {
  return new Promise((resolve) => {
    void Promise.all([
      getOptionsValue<string>('defaultTitle'),
      getOptionsValue<string>('pageTitle'),
    ]).then(([defaultTitle, pageTitle]) => {
      if (defaultTitle !== null) {
        resolve(defaultTitle);
      } else if (pageTitle != null) {
        resolve(pageTitle);
      } else {
        resolve('');
      }
    });
  });
}

/**
 * Returns true if the raw data payload is a OneSignal push message in the format of the new web push protocol.
 * Otherwise returns false.
 * @param rawData The raw PushMessageData from the push event's event.data, not already parsed to JSON.
 */
function isValidPushPayload(rawData: PushMessageData) {
  try {
    const payload = rawData.json();
    if (isValidPayload(payload)) {
      return true;
    } else {
      Log._debug('Valid JSON missing UUID:', payload);
      return false;
    }
  } catch (e) {
    Log._debug('JSON parse failed:', e);
    return false;
  }
}

/**
 * Returns an array of raw notification objects, read from the event.data.payload property
 * @param event
 * @returns An array of notifications. The new web push protocol will only ever contain one notification, however
 * an array is returned for backwards compatibility with the rest of the service worker plumbing.
 */
function parseOrFetchNotifications(event: PushEvent): Promise<OSMinifiedNotificationPayload[]> {
  if (!event || !event.data) {
    return Promise.reject('Missing event.data on push payload!');
  }

  const isValidPayload = isValidPushPayload(event.data);
  if (isValidPayload) {
    const payload: OSMinifiedNotificationPayload = event.data.json();
    return Promise.resolve([payload]);
  }

  /*
   We received a push message payload from another service provider or a malformed
   payload. The last received notification will be displayed.
  */
  return Promise.reject(`Unexpected push message payload received: ${JSON.stringify(event.data)}`);
}
