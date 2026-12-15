import type { SubscriptionModel } from 'src/core/models/SubscriptionModel';
import { CreateSubscriptionOperation } from 'src/core/operations/CreateSubscriptionOperation';
import { LoginUserOperation } from 'src/core/operations/LoginUserOperation';
import { ModelChangeTags } from 'src/core/types/models';
import { ExecutionResult } from 'src/core/types/operation';
import { hasLoginOp } from 'src/onesignal/User';
import LoginManager from 'src/page/managers/LoginManager';
import FuturePushSubscriptionRecord from 'src/page/userModel/FuturePushSubscriptionRecord';
import type { ContextInterface } from 'src/shared/context/types';
import { getSubscription } from 'src/shared/database/subscription';
import {
  getOneSignalApiUrl,
  getStoredSafariLegacyToken,
  useSafariLegacyPush,
} from 'src/shared/environment/detect';
import {
  MissingSafariWebIdError,
  OperationFailedError,
  PermissionBlockedError,
  SWRegistrationError,
} from 'src/shared/errors/common';
import { getAppId } from 'src/shared/helpers/main';
import { incrementPageViewCount, isFirstPageView } from 'src/shared/helpers/pageview';
import { triggerNotificationPermissionChanged } from 'src/shared/helpers/permissions';
import { ServiceWorkerActiveState } from 'src/shared/helpers/service-worker';
import Log from 'src/shared/libraries/Log';
import { isCompleteSubscriptionObject } from 'src/shared/managers/utils';
import type { PushSubscriptionState } from 'src/shared/models/PushSubscriptionState';
import { RawPushSubscription } from 'src/shared/models/RawPushSubscription';
import type { SubscriptionStrategyKindValue } from 'src/shared/models/SubscriptionStrategyKind';
import {
  UnsubscriptionStrategy,
  type UnsubscriptionStrategyValue,
} from 'src/shared/models/UnsubscriptionStrategy';
import OneSignalEvent from 'src/shared/services/OneSignalEvent';
import { NotificationType } from 'src/shared/subscriptions/constants';
import type { NotificationTypeValue } from 'src/shared/subscriptions/types';
import { logMethodCall } from 'src/shared/utils/utils';

import { IDManager } from '../IDManager';
import { SubscriptionManagerBase } from './base';

type SubscriptionStateServiceWorkerNotIntalled = Exclude<
  NotificationTypeValue,
  typeof NotificationType._Subscribed | typeof NotificationType._UserOptedOut
>;

const NotImplementedError = new Error('Not implemented');

function executeCallback<T>(callback?: (...args: any[]) => T, ...args: any[]) {
  if (callback) {
    // eslint-disable-next-line prefer-spread
    return callback.apply(null, args);
  }
}

async function createSubscribedUser(pushModel: SubscriptionModel): Promise<void> {
  const identityModel = OneSignal._coreDirector._getIdentityModel();
  const appId = getAppId();

  // The executor rejects a batch with 2 login operations for one user.
  if (!hasLoginOp(identityModel._onesignalId)) {
    OneSignal._coreDirector._operationRepo._enqueue(
      new LoginUserOperation({
        appId,
        onesignalId: identityModel._onesignalId,
        externalId: identityModel._externalId,
      }),
    );
  }
  try {
    await OneSignal._coreDirector._operationRepo._enqueueAndWait(
      new CreateSubscriptionOperation({
        ...pushModel.toJSON(),
        appId,
        onesignalId: identityModel._onesignalId,
        externalId: identityModel._externalId,
        subscriptionId: pushModel.id!,
      }),
    );
  } catch (e) {
    // Under Identity Verification an anonymous visitor has no backend user yet. The
    // push model stays local and folds into the create-user request at login.
    if (e instanceof OperationFailedError && e._result === ExecutionResult._Suppressed) {
      return;
    }
    throw e;
  }
}

export const updatePushSubscriptionModelWithRawSubscription = async (
  rawPushSubscription: RawPushSubscription,
) => {
  // incase a login op was called before user accepts the notifcations permissions, we need to wait for it to finish
  // otherwise there would be two login ops in the same bucket for LoginOperationExecutor which would error
  await LoginManager._switchingUsersPromise;

  // for new Anonymous/not-logged-in users, we need to create a new push subscription model and also save its push id to IndexedDB
  let pushModel = await OneSignal._coreDirector._getPushSubscriptionModel();
  if (!pushModel) {
    pushModel = OneSignal._coreDirector._generatePushSubscriptionModel(rawPushSubscription);
    return createSubscribedUser(pushModel);
  }
  // in case of notification state changes, we need to update its web_auth, web_p256, and other keys
  const serializedSubscriptionRecord = new FuturePushSubscriptionRecord(
    rawPushSubscription,
  )._serialize();
  // A local model can be the placeholder that a login adds with an empty token. Its
  // create operation must hold the token, so hydrate the model instead of an update.
  const isLocal = IDManager._isLocalId(pushModel.id);
  for (const key in serializedSubscriptionRecord) {
    const modelKey = key as keyof typeof serializedSubscriptionRecord;
    pushModel._setProperty(
      modelKey,
      serializedSubscriptionRecord[modelKey],
      isLocal ? ModelChangeTags._Hydrate : undefined,
    );
  }

  // for users with data failed to create a user or user + subscription on the server
  if (isLocal) return createSubscribedUser(pushModel);
};

export class SubscriptionManagerPage extends SubscriptionManagerBase<ContextInterface> {
  private _safariPermissionPromptFailed = false;

  public async _isPushNotificationsEnabled(): Promise<boolean> {
    const subscriptionState = await this._getSubscriptionState();
    return subscriptionState.subscribed && !subscriptionState.optedOut;
  }

  async _updateNotificationTypes(): Promise<void> {
    const notificationTypes = await this._getNotificationTypes();
    await this._updatePushSubscriptionNotificationTypes(notificationTypes);
  }

  async _updatePushSubscriptionNotificationTypes(
    notificationTypes: NotificationTypeValue,
  ): Promise<void> {
    const pushModel = await OneSignal._coreDirector._getPushSubscriptionModel();
    if (!pushModel) {
      Log._info('No push sub to update notification_types');
      return;
    }

    pushModel._notification_types = notificationTypes;
    pushModel.enabled = notificationTypes === NotificationType._Subscribed;
  }

  async _getNotificationTypes(): Promise<NotificationTypeValue> {
    const { optedOut } = await getSubscription();
    if (optedOut) {
      return NotificationType._UserOptedOut;
    }

    const permission = await OneSignal._context._permissionManager._getPermissionStatus();
    if (permission === 'granted') {
      return NotificationType._Subscribed;
    }

    return NotificationType._NoNativePermission;
  }

  /**
   * isOptedIn - true if the user has granted permission and has not opted out.
   * IMPORTANT: This method is not the same as isPushNotificationsEnabled(). isPushNotificationsEnabled() represents
   * the current state of the user's subscription, while isOptedIn() represents the user's intention.
   * @returns {Promise<boolean>}
   */
  async _isOptedIn(): Promise<boolean> {
    const subscriptionState = await this._getSubscriptionState();
    const permission = await OneSignal._context._permissionManager._getPermissionStatus();
    return permission === 'granted' && !subscriptionState.optedOut;
  }

  /**
   * Legacy method for determining if the user is subscribed.
   * @param callback
   * @returns
   */
  async _isOptedOut(
    callback?: (optedOut: boolean | undefined | null) => void,
  ): Promise<boolean | undefined | null> {
    logMethodCall('isOptedOut', callback);
    const { optedOut } = await getSubscription();
    executeCallback(callback, optedOut);
    return optedOut;
  }

  /**
   * Returns a promise that resolves to true if all required conditions for push messaging are met; otherwise, false.
   * @returns {Promise<boolean>}
   */

  public _unsubscribe(strategy: UnsubscriptionStrategyValue) {
    if (strategy === UnsubscriptionStrategy._DestroySubscription) {
      throw NotImplementedError;
    } else if (strategy === UnsubscriptionStrategy._MarkUnsubscribed) {
      throw NotImplementedError;
    } else {
      throw NotImplementedError;
    }
  }

  /**
   * Returns an object describing the user's actual push subscription state and opt-out status.
   */
  public async _getSubscriptionState(): Promise<PushSubscriptionState> {
    const { optedOut, subscriptionToken } = await getSubscription();

    const pushSubscriptionModel = await OneSignal._coreDirector._getPushSubscriptionModel();
    const isValidPushSubscription = isCompleteSubscriptionObject(pushSubscriptionModel);

    if (useSafariLegacyPush()) {
      const subscriptionState = window.safari?.pushNotification?.permission(
        this._config.safariWebId,
      );
      const isSubscribedToSafari = !!(
        isValidPushSubscription &&
        subscriptionToken &&
        subscriptionState?.permission === 'granted' &&
        subscriptionState?.deviceToken
      );

      return {
        subscribed: isSubscribedToSafari,
        optedOut: !!optedOut,
      };
    }

    // Safari does not need the service worker to show a push for a legacy token.
    if (await getStoredSafariLegacyToken()) {
      return {
        subscribed: !!(isValidPushSubscription && subscriptionToken),
        optedOut: !!optedOut,
      };
    }

    const workerRegistration =
      await this._context._serviceWorkerManager._getOneSignalRegistration();
    const notificationPermission = this._context._permissionManager._getNotificationPermission(
      this._context._appConfig.safariWebId,
    );
    if (!workerRegistration) {
      /* You can't be subscribed without a service worker registration */
      return {
        subscribed: false,
        optedOut: !!optedOut,
      };
    }

    /*
     * Removing pushSubscription from this method due to inconsistent behavior between browsers.
     * Doesn't matter for re-subscribing, worker is present and active.
     * Previous implementation for reference:
     * const pushSubscription = await workerRegistration.pushManager.getSubscription();
     * const isPushEnabled = !!(
     *   pushSubscription &&
     *   deviceId &&
     *   notificationPermission === NotificationPermission.Granted
     * );
     */
    const isPushEnabled = !!(
      isValidPushSubscription &&
      subscriptionToken &&
      notificationPermission === 'granted'
    );

    return {
      subscribed: isPushEnabled,
      optedOut: !!optedOut,
    };
  }

  /**
   * Subscribes for a web push subscription.
   *
   * This method can be called from the page context or a webpage a service worker context
   * and will select the correct method.
   */
  public async _subscribe(
    subscriptionStrategy: SubscriptionStrategyKindValue,
  ): Promise<RawPushSubscription> {
    let rawPushSubscription: RawPushSubscription;

    /*
        Check our notification permission before subscribing.

        - If notifications are blocked, we can't subscribe.
        - If notifications are granted, the user should be completely resubscribed.
        - If notifications permissions are untouched, the user will be prompted and then
          subscribed.

        Subscribing is only possible on the top-level frame, so there's no permission ambiguity
        here.
      */
    if ((await OneSignal._context._permissionManager._getPermissionStatus()) === 'denied')
      throw PermissionBlockedError;

    const storedLegacyToken = await getStoredSafariLegacyToken();
    if (storedLegacyToken) {
      rawPushSubscription = new RawPushSubscription();
      rawPushSubscription._setFromSafariSubscription(storedLegacyToken);
      await updatePushSubscriptionModelWithRawSubscription(rawPushSubscription);
    } else if (useSafariLegacyPush()) {
      rawPushSubscription = await this._subscribeSafari();
      await updatePushSubscriptionModelWithRawSubscription(rawPushSubscription);
      /* Now that permissions have been granted, install the service worker */
      Log._info('Installing SW on Safari');
      try {
        await this._context._serviceWorkerManager._installWorker();
        Log._info('Safari SW installed');
      } catch {
        Log._error('Safari SW install failed');
      }
    } else {
      rawPushSubscription = await this._subscribeFcmFromPage(subscriptionStrategy);
      await updatePushSubscriptionModelWithRawSubscription(rawPushSubscription);
    }

    return rawPushSubscription;
  }

  private async _subscribeSafari(): Promise<RawPushSubscription> {
    const pushSubscriptionDetails = new RawPushSubscription();
    if (!this._config.safariWebId) {
      throw MissingSafariWebIdError;
    }

    const { deviceToken: existingDeviceToken } =
      window.safari?.pushNotification?.permission(this._config.safariWebId) || {};

    if (existingDeviceToken) {
      pushSubscriptionDetails._setFromSafariSubscription(existingDeviceToken.toLowerCase());
      return pushSubscriptionDetails;
    }

    /*
      We're about to show the Safari native permission request. It can fail for a number of
      reasons, e.g.:
        - Setup-related reasons when developers just starting to get set up
          - Address bar URL doesn't match safari certificate allowed origins (case-sensitive)
          - Safari web ID doesn't match provided web ID
          - Browsing in a Safari private window
          - Bad icon DPI

      but shouldn't fail for sites that have already gotten Safari working.

      We'll show the permissionPromptDisplay event if the Safari user isn't already subscribed,
      otherwise an already subscribed Safari user would not see the permission request again.
    */
    OneSignalEvent._trigger(OneSignal.EVENTS.PERMISSION_PROMPT_DISPLAYED);
    const deviceToken = await this._subscribeSafariPromptPermission();
    void triggerNotificationPermissionChanged();
    if (deviceToken) {
      pushSubscriptionDetails._setFromSafariSubscription(deviceToken);
    } else {
      this._safariPermissionPromptFailed = true;
      throw new Error('Safari url/icon/certificate invalid or in private mode');
    }
    return pushSubscriptionDetails;
  }

  private async _subscribeSafariPromptPermission(): Promise<string | null> {
    const requestPermission = (url: string) => {
      return new Promise<string | null>((resolve) => {
        window.safari?.pushNotification?.requestPermission(
          url,
          this._config.safariWebId,
          { app_id: this._config.appId },
          (response) => {
            if (response && response.deviceToken) {
              resolve(response.deviceToken.toLowerCase());
            } else {
              resolve(null);
            }
          },
        );
      });
    };

    if (!this._safariPermissionPromptFailed) {
      return requestPermission(
        `${getOneSignalApiUrl({
          legacy: true,
        }).toString()}safari/apps/${this._config.appId}`,
      );
    } else {
      // If last attempt failed, retry with the legacy URL
      return requestPermission(
        `${getOneSignalApiUrl({
          legacy: true,
        }).toString()}safari`,
      );
    }
  }

  async _subscribeFcmFromPage(
    subscriptionStrategy: SubscriptionStrategyKindValue,
  ): Promise<RawPushSubscription> {
    /*
      Before installing the service worker, request notification permissions. If
      the visitor doesn't grant permissions, this saves bandwidth bleeding from
      an unused install service worker periodically fetching an updated version
      from our CDN.
    */

    /*
      Trigger the permissionPromptDisplay event to the best of our knowledge.
    */
    if (Notification.permission === 'default') {
      OneSignalEvent._trigger(OneSignal.EVENTS.PERMISSION_PROMPT_DISPLAYED);
      const permission = await SubscriptionManagerPage._requestPresubscribeNotificationPermission();

      /*
        The native event handler does not broadcast an event for dismissing the
        prompt, because going from "default" permissions to "default"
        permissions isn't a change. We specifically broadcast "default" to "default" changes.
       */
      const forcePermissionChangeEvent = permission === 'default';
      await triggerNotificationPermissionChanged(forcePermissionChangeEvent);

      // If the user did not grant push permissions, throw and exit
      switch (permission) {
        case 'default':
          Log._debug('Permission dismissed, exiting subscription');
          OneSignal._sessionInitAlreadyRunning = false;
          throw new Error('Permission dismissed');
        case 'denied':
          Log._debug('Permission blocked, exiting subscription');
          OneSignal._sessionInitAlreadyRunning = false;
          throw PermissionBlockedError;
      }
    }

    /* Now that permissions have been granted, install the service worker */
    let workerRegistration: ServiceWorkerRegistration | undefined | null;
    try {
      workerRegistration = await this._context._serviceWorkerManager._installWorker();
    } catch (err) {
      if (err instanceof SWRegistrationError) {
        // TODO: This doesn't register the subscription any more, most likely broke
        // in some refactoring in the v16 major release. It would be useful if a
        // subscription was created so the customer knows this failed by seeing
        // subscriptions in this state on the OneSignal dashboard.
        if (err.status === 403) {
          this._context._subscriptionManager._registerFailedSubscription(
            NotificationType._ServiceWorkerStatus403,
          );
        } else if (err.status === 404) {
          this._context._subscriptionManager._registerFailedSubscription(
            NotificationType._ServiceWorkerStatus404,
          );
        }
      }
      throw err;
    }

    if (!workerRegistration) {
      throw new Error('OneSignal service worker not found!');
    }
    Log._debug('SW ready, continuing subscription');

    return await this._subscribeWithVapidKey(workerRegistration.pushManager, subscriptionStrategy);
  }

  /**
   * Broadcasting to the server the fact user tried to subscribe but there was an error during service worker registration.
   * Do it only once for the first page view.
   * @param subscriptionState Describes what went wrong with the service worker installation.
   */
  public _registerFailedSubscription(subscriptionState: SubscriptionStateServiceWorkerNotIntalled) {
    if (isFirstPageView()) {
      void this._context._subscriptionManager._registerSubscription(
        new RawPushSubscription(),
        subscriptionState,
      );
      incrementPageViewCount();
    }
  }

  /**
   * Used before subscribing for push, we request notification permissions
   * before installing the service worker to prevent non-subscribers from
   * querying our server for an updated service worker every 24 hours.
   */
  private static async _requestPresubscribeNotificationPermission(): Promise<NotificationPermission> {
    return await SubscriptionManagerPage._requestNotificationPermission();
  }

  /**
   * Calls Notification.requestPermission(), but returns a Promise instead of
   * accepting a callback like the actual Notification.requestPermission();
   *
   * window.Notification.requestPermission: The callback was deprecated since Gecko 46 in favor of a Promise
   */
  public static async _requestNotificationPermission(): Promise<NotificationPermission> {
    const results = await window.Notification.requestPermission();
    // TODO: Clean up our custom NotificationPermission
    //         in favor of TS union type NotificationPermission instead of converting
    return results as NotificationPermission;
  }

  public async _isSubscriptionExpiring(): Promise<boolean> {
    const serviceWorkerState = await this._context._serviceWorkerManager._getActiveState();
    if (!(serviceWorkerState === ServiceWorkerActiveState._OneSignalWorker)) {
      /* If the service worker isn't activated, there's no subscription to look for */
      return false;
    }

    const serviceWorkerRegistration =
      await this._context._serviceWorkerManager._getOneSignalRegistration();
    if (!serviceWorkerRegistration) return false;

    // It's possible to get here in Safari 11.1+ version
    //   since they released support for service workers but not push api.
    if (!serviceWorkerRegistration.pushManager) return false;

    const pushSubscription = await serviceWorkerRegistration.pushManager.getSubscription();
    // Not subscribed to web push
    if (!pushSubscription) return false;

    // No push subscription expiration time
    if (!pushSubscription.expirationTime) return false;

    let { createdAt: subscriptionCreatedAt } = await getSubscription();

    if (!subscriptionCreatedAt) {
      /* If we don't have a record of when the subscription was created, set it into the future to
      guarantee expiration and obtain a new subscription */
      const ONE_YEAR = 1000 * 60 * 60 * 24 * 365;
      subscriptionCreatedAt = new Date().getTime() + ONE_YEAR;
    }

    const midpointExpirationTime =
      subscriptionCreatedAt + (pushSubscription.expirationTime - subscriptionCreatedAt) / 2;

    return (
      !!pushSubscription.expirationTime &&
      /* The current time (in UTC) is past the expiration time (also in UTC) */
      (new Date().getTime() >= pushSubscription.expirationTime ||
        new Date().getTime() >= midpointExpirationTime)
    );
  }
}
