import { db, getOptionsValue } from '../database/client';
import {
  DeliveryPlatformKind,
  type DeliveryPlatformKindValue,
} from '../models/DeliveryPlatformKind';
import { SubscriptionType } from '../subscriptions/constants';
import type { SubscriptionTypeValue } from '../subscriptions/types';
import { Browser } from '../useragent/constants';
import { getBrowserName, getBrowserVersion } from '../useragent/detect';
import { API_ORIGIN, API_TYPE, IS_SERVICE_WORKER } from '../utils/env';

export const isBrowser = () => typeof window !== 'undefined';

export const hasSafariWindow = () => isBrowser() && typeof window.safari !== 'undefined';

export const supportsServiceWorkers = () => {
  if (IS_SERVICE_WORKER) return true;
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
};

export const windowEnvString = IS_SERVICE_WORKER ? 'Service Worker' : 'Browser';

/**
 * Returns true when the legacy Safari push path should be used.
 *
 * Safari 16.4+ supports standard Web Push (VAPID), but `window.safari.pushNotification`
 * was never removed. Previously this function returned true whenever that API existed,
 * which forced ALL macOS Safari users onto the legacy path — even on browsers that
 * fully support VAPID. Now we check the actual permission state: only users who have
 * already granted legacy push (and have a deviceToken) stay on the legacy path, because
 * Safari doesn't support migrating from legacy push to standard web push.
 *
 * On Safari < 16.4, VAPID is not available so the legacy path is the only option.
 */
export const useSafariLegacyPush = (): boolean => {
  if (!isBrowser() || window.safari?.pushNotification == undefined) {
    return false;
  }
  const safariWebId = OneSignal?.config?.safariWebId;
  if (!safariWebId) return false;

  const hasVapidSupport =
    typeof PushSubscriptionOptions !== 'undefined' &&
    PushSubscriptionOptions.prototype.hasOwnProperty('applicationServerKey');
  if (!hasVapidSupport) return true;

  const { permission, deviceToken } = window.safari.pushNotification.permission(safariWebId);
  return permission === 'granted' && deviceToken != null;
};

// The model store is in memory, so this check does not read IndexedDB.
const hasLegacyModelWithoutLegacyApi = (): boolean =>
  window.safari?.pushNotification == undefined &&
  OneSignal._coreDirector._subscriptionModelStore
    ._list()
    .some((model) => model.type === SubscriptionType._SafariLegacyPush);

/**
 * Records that the legacy Safari grant is gone. With the permission "default", the next
 * grant comes from a Safari prompt, and Safari then shows notifications for a VAPID token.
 *
 * The permission "denied" does not record this, because the user can allow the site again
 * in the Safari settings with no prompt.
 */
export const forgetRemovedSafariLegacyGrant = async (
  permission: NotificationPermission,
): Promise<void> => {
  if (permission === 'default' && hasLegacyModelWithoutLegacyApi()) {
    await db.put('Options', { key: 'safariLegacyGrantRemoved', value: true });
  }
};

/**
 * Returns the token of the stored legacy Safari subscription when the browser has no
 * `window.safari.pushNotification` API to report the legacy grant.
 *
 * A VAPID subscribe for a user with a legacy grant stops the notifications of that user,
 * because of a Safari bug. Without the legacy API, the stored subscription is the only
 * record of the grant.
 */
export const getStoredSafariLegacyToken = async (): Promise<string | undefined> => {
  if (
    !isBrowser() ||
    getBrowserName() !== Browser._Safari ||
    Notification.permission !== 'granted' ||
    !hasLegacyModelWithoutLegacyApi() ||
    (await getOptionsValue<boolean>('safariLegacyGrantRemoved'))
  ) {
    return undefined;
  }

  const pushModel = await OneSignal._coreDirector._getPushSubscriptionModelByLastKnownToken();
  if (pushModel?.type !== SubscriptionType._SafariLegacyPush) return undefined;
  return pushModel.token || undefined;
};

export const supportsVapidPush =
  typeof PushSubscriptionOptions !== 'undefined' &&
  // eslint-disable-next-line no-prototype-builtins
  PushSubscriptionOptions.prototype.hasOwnProperty('applicationServerKey');

export const useSafariVapidPush = () =>
  getBrowserName() === Browser._Safari && supportsVapidPush && !useSafariLegacyPush();

// for determing the api url
const API_URL_PORT = 3000;
const TURBINE_API_URL_PORT = 18080;

export const getOneSignalApiUrl = ({
  action,
  legacy = false,
}: {
  action?: string;
  legacy?: boolean;
} = {}): URL => {
  // using if statements to have better dead code elimination
  if (API_TYPE === 'development') {
    return isTurbineEndpoint(action)
      ? new URL(`http://${API_ORIGIN}:${TURBINE_API_URL_PORT}/api/v1/`)
      : new URL(`http://${API_ORIGIN}:${API_URL_PORT}/api/v1/`);
  }

  if (API_TYPE === 'staging') return new URL(`https://${API_ORIGIN}/api/v1/`);

  if (API_TYPE === 'production')
    return new URL(legacy ? 'https://onesignal.com/api/v1/' : 'https://api.onesignal.com/');

  throw new Error('Invalid API type');
};

const TURBINE_ENDPOINTS = ['outcomes', 'on_focus', 'sdk/features'];
const isTurbineEndpoint = (action?: string): boolean => {
  if (!action) {
    return false;
  }

  return TURBINE_ENDPOINTS.some((turbine_endpoint) => action.indexOf(turbine_endpoint) > -1);
};

export const getSubscriptionType = (): SubscriptionTypeValue => {
  const isFirefox = getBrowserName() === Browser._Firefox;
  if (isFirefox) {
    return SubscriptionType._FirefoxPush;
  }
  if (useSafariVapidPush()) {
    return SubscriptionType._SafariPush;
  }
  if (useSafariLegacyPush()) {
    return SubscriptionType._SafariLegacyPush;
  }
  // Other browsers, like Edge, are Chromium based so we consider them "Chrome".
  return SubscriptionType._ChromePush;
};

/**
 * Get the legacy player.device_type
 * NOTE: Use getSubscriptionType() instead when possible.
 */
export function getDeviceType(): DeliveryPlatformKindValue {
  switch (getSubscriptionType()) {
    case SubscriptionType._FirefoxPush:
      return DeliveryPlatformKind._Firefox;
    case SubscriptionType._SafariLegacyPush:
      return DeliveryPlatformKind._SafariLegacy;
    case SubscriptionType._SafariPush:
      return DeliveryPlatformKind._SafariVapid;
  }
  return DeliveryPlatformKind._ChromeLike;
}

export function getDeviceOS(): string {
  return String(getBrowserVersion());
}

export function getDeviceModel(): string {
  return navigator.platform;
}
