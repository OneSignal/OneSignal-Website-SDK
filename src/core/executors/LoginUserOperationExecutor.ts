import { ModelChangeTags } from 'src/core/types/models';
import { ExecutionResult, type IOperationExecutor } from 'src/core/types/operation';
import { getBrowserLanguage } from 'src/shared/helpers/general';
import { getResponseStatusType, ResponseStatusType } from 'src/shared/helpers/network';
import Log from 'src/shared/libraries/Log';
import {
  checkAndTriggerSubscriptionChanged,
  checkAndTriggerUserChanged,
} from 'src/shared/listeners';
import { IDManager } from 'src/shared/managers/IDManager';
import { SubscriptionType } from 'src/shared/subscriptions/constants';

import { IdentityConstants, OPERATION_NAME } from '../constants';
import { isIvBehaviorActive } from '../identityVerification';
import { type JwtTokenStore } from '../JwtTokenStore';
import { type IPropertiesModelKeys } from '../models/PropertiesModel';
import { type SubscriptionModel } from '../models/SubscriptionModel';
import { type IdentityModelStore } from '../modelStores/IdentityModelStore';
import { PropertiesModelStore } from '../modelStores/PropertiesModelStore';
import { type SubscriptionModelStore } from '../modelStores/SubscriptionModelStore';
import { CreateSubscriptionOperation } from '../operations/CreateSubscriptionOperation';
import { DeleteSubscriptionOperation } from '../operations/DeleteSubscriptionOperation';
import { LoginUserOperation } from '../operations/LoginUserOperation';
import { type Operation } from '../operations/Operation';
import { RefreshUserOperation } from '../operations/RefreshUserOperation';
import { SetAliasOperation } from '../operations/SetAliasOperation';
import { TransferSubscriptionOperation } from '../operations/TransferSubscriptionOperation';
import { UpdateSubscriptionOperation } from '../operations/UpdateSubscriptionOperation';
import { createNewUser } from '../requests/api';
import type {
  ICreateUserIdentity,
  ICreateUserSubscription,
  ISubscription,
  IUserProperties,
} from '../types/api';
import type { ExecutionResponse } from '../types/operation';
import { type IdentityOperationExecutor } from './IdentityOperationExecutor';
import { resolveJwt } from './ivResolver';

type SubscriptionMap = Record<string, ICreateUserSubscription & { id?: string }>;

// Implements logic similar to Android's SDK's LoginUserOperationExecutor
// Reference: https://github.com/OneSignal/OneSignal-Android-SDK/blob/5.1.31/OneSignalSDK/onesignal/core/src/main/java/com/onesignal/user/internal/operations/impl/executors/LoginUserOperationExecutor.kt
export class LoginUserOperationExecutor implements IOperationExecutor {
  private _identityOperationExecutor: IdentityOperationExecutor;
  private _identityModelStore: IdentityModelStore;
  private _propertiesModelStore: PropertiesModelStore;
  private _subscriptionsModelStore: SubscriptionModelStore;
  private _jwtTokenStore: JwtTokenStore;

  constructor(
    _identityOperationExecutor: IdentityOperationExecutor,
    _identityModelStore: IdentityModelStore,
    _propertiesModelStore: PropertiesModelStore,
    _subscriptionsModelStore: SubscriptionModelStore,
    _jwtTokenStore: JwtTokenStore,
  ) {
    this._identityOperationExecutor = _identityOperationExecutor;
    this._identityModelStore = _identityModelStore;
    this._propertiesModelStore = _propertiesModelStore;
    this._subscriptionsModelStore = _subscriptionsModelStore;
    this._jwtTokenStore = _jwtTokenStore;
  }

  get _operations(): string[] {
    return [OPERATION_NAME._LoginUser];
  }

  async _execute(operations: Operation[]): Promise<ExecutionResponse> {
    Log._debug(`LoginUserOpExec(${JSON.stringify(operations)})`);
    const startingOp = operations[0];

    if (startingOp instanceof LoginUserOperation)
      return this._loginUser(startingOp, operations.slice(1));

    throw new Error(`Unrecognized operation: ${startingOp._name}`);
  }

  private async _loginUser(
    loginUserOp: LoginUserOperation,
    operations: Operation[],
  ): Promise<ExecutionResponse> {
    // When there is no existing user to attempt to associate with the externalId provided, we go right to
    // createUser.  If there is no externalId provided this is an insert, if there is this will be an
    // "upsert with retrieval" as the user may already exist.
    //
    // Under IV the identify step is skipped too: it addresses the user by
    // onesignal_id, and the IV alias switch would rewrite that to an external_id
    // the server does not know yet. Create-user with external_id in the
    // identity map is an upsert on the server, so it covers both cases.
    const externalId = loginUserOp._externalId;
    if (!loginUserOp._existingOnesignalId || !externalId || isIvBehaviorActive()) {
      return this._createUser(loginUserOp, operations);
    }

    const result = await this._identityOperationExecutor._execute([
      new SetAliasOperation({
        appId: loginUserOp._appId,
        onesignalId: loginUserOp._existingOnesignalId,
        label: IdentityConstants._ExternalID,
        value: externalId,
        externalId,
      }),
    ]);

    switch (result._result) {
      case ExecutionResult._Success: {
        const backendOneSignalId = loginUserOp._existingOnesignalId;
        const opOneSignalId = loginUserOp._onesignalId;

        if (this._identityModelStore._model._onesignalId === opOneSignalId) {
          this._identityModelStore._model._setProperty(
            IdentityConstants._OneSignalID,
            backendOneSignalId,
            ModelChangeTags._Hydrate,
          );
        }

        if (this._propertiesModelStore._model._onesignalId === opOneSignalId) {
          this._propertiesModelStore._model._setProperty(
            'onesignalId',
            backendOneSignalId,
            ModelChangeTags._Hydrate,
          );
        }
        return {
          _result: ExecutionResult._SuccessStartingOnly,
          _idTranslations: {
            [loginUserOp._onesignalId]: backendOneSignalId,
          },
        };
      }

      case ExecutionResult._FailConflict:
        Log._debug(`409 conflict: ${loginUserOp._externalId}`);
        return this._createUser(loginUserOp, operations);

      case ExecutionResult._FailNoretry:
        Log._error(`SetAlias failed: ${loginUserOp._externalId}`);
        return this._createUser(loginUserOp, operations);

      default:
        return { _result: result._result };
    }
  }

  private async _createUser(
    createUserOperation: LoginUserOperation,
    operations: Operation[],
  ): Promise<ExecutionResponse> {
    const identity: ICreateUserIdentity = {};
    let subscriptions: SubscriptionMap = {};
    const properties: IUserProperties = {
      timezone_id: getTimeZoneId(),
      language: getBrowserLanguage(),
    };

    if (createUserOperation._externalId) {
      identity[IdentityConstants._ExternalID] = createUserOperation._externalId;
    }

    for (const operation of operations) {
      if (
        operation instanceof CreateSubscriptionOperation ||
        operation instanceof TransferSubscriptionOperation ||
        operation instanceof UpdateSubscriptionOperation ||
        operation instanceof DeleteSubscriptionOperation
      ) {
        subscriptions = this._createSubscriptionsFromOperation(operation, subscriptions);
      } else if (!(operation instanceof LoginUserOperation)) {
        // The batch groups by onesignalId, so a second login is for the same user.
        // A queue saved before a reload can have one, so skip it.
        throw new Error(`Unrecognized operation: ${operation._name}`);
      }
    }

    const subscriptionList = Object.entries(subscriptions);

    // The backend rejects a create user request that has no identity and no
    // subscriptions, so drop the operation instead of a request that always
    // fails. The Android SDK has the same guard.
    if (Object.keys(identity).length === 0 && subscriptionList.length === 0) {
      Log._debug('CreateUser: skipped, no identity and no subscriptions');
      return { _result: ExecutionResult._FailNoretry };
    }

    // POST /users has no alias in the path, so only the token applies.
    const jwt = resolveJwt(createUserOperation, this._jwtTokenStore);
    const response = await createNewUser(
      { appId: createUserOperation._appId, jwt },
      {
        identity,
        subscriptions: subscriptionList.map(([, sub]) => sub),
        properties,
      },
    );

    if (response.ok) {
      const backendOneSignalId = response.result.identity.onesignal_id;
      const opOneSignalId = createUserOperation._onesignalId;

      const idTranslations: Record<string, string> = {
        [createUserOperation._onesignalId]: backendOneSignalId,
      };

      // Checked once before any writes so a concurrent login() that swapped
      // the stores mid-request doesn't hydrate this response onto the new
      // user. idTranslations is populated unconditionally so pending ops can
      // still be rewritten.
      const stillCurrent = this._identityModelStore._model._onesignalId === opOneSignalId;

      if (stillCurrent) {
        this._identityModelStore._model._setProperty(
          IdentityConstants._OneSignalID,
          backendOneSignalId,
          ModelChangeTags._Hydrate,
        );

        this._propertiesModelStore._model._setProperty(
          'onesignalId',
          backendOneSignalId,
          ModelChangeTags._Hydrate,
        );

        const resultProperties = response.result.properties;
        if (resultProperties) {
          for (const [key, value] of Object.entries(resultProperties)) {
            this._propertiesModelStore._model._setProperty(
              key as IPropertiesModelKeys,
              value,
              ModelChangeTags._Hydrate,
            );
          }
        }
      }

      const matches = matchBackendSubscriptions(
        subscriptionList,
        response.result.subscriptions ?? [],
      );
      subscriptionList.forEach(([localId]) => {
        const backendSub = matches.get(localId);
        if (!backendSub) return;
        idTranslations[localId] = backendSub.id;

        if (!stillCurrent) return;

        const model = this._subscriptionsModelStore._getBySubscriptionId(localId);
        model?._setProperty('id', backendSub.id, ModelChangeTags._Hydrate);
        model?._setProperty('onesignalId', backendOneSignalId, ModelChangeTags._Hydrate);
      });

      void checkAndTriggerUserChanged();
      if (stillCurrent && subscriptionList.length) {
        checkAndTriggerSubscriptionChanged().catch(Log._error);
      }

      const followUp =
        Object.keys(identity).length > 0
          ? [
              new RefreshUserOperation(
                createUserOperation._appId,
                backendOneSignalId,
                createUserOperation._externalId,
              ),
            ]
          : undefined;

      return {
        _result: ExecutionResult._Success,
        _operations: followUp,
        _idTranslations: idTranslations,
      };
    }

    const { status, retryAfterSeconds } = response;
    const responseType = getResponseStatusType(status);

    switch (responseType) {
      case ResponseStatusType._Retryable:
        return {
          _result: ExecutionResult._FailRetry,
          _retryAfterSeconds: retryAfterSeconds,
        };
      case ResponseStatusType._Unauthorized:
        return {
          _result: ExecutionResult._FailUnauthorized,
          _retryAfterSeconds: retryAfterSeconds,
        };
      default:
        return { _result: ExecutionResult._FailPauseOpRepo };
    }
  }

  private _createSubscriptionsFromOperation(
    operation:
      | CreateSubscriptionOperation
      | DeleteSubscriptionOperation
      | TransferSubscriptionOperation
      | UpdateSubscriptionOperation,
    currentSubs: SubscriptionMap,
  ): SubscriptionMap {
    switch (true) {
      case operation instanceof CreateSubscriptionOperation: {
        const subscriptionId = operation._subscriptionId;
        return {
          ...currentSubs,
          [subscriptionId]: toSubscription(operation),
        };
      }

      case operation instanceof UpdateSubscriptionOperation: {
        const subscriptionId = operation._subscriptionId;

        if (currentSubs[subscriptionId]) {
          return {
            ...currentSubs,
            [subscriptionId]: {
              ...currentSubs[subscriptionId],
              enabled: operation.enabled,
              notification_types: operation.notification_types,
              token: operation.token,
            },
          };
        }
        return currentSubs;
      }

      case operation instanceof TransferSubscriptionOperation: {
        const subscriptionId = operation._subscriptionId;

        // A local ID means the subscription does not exist on the backend yet,
        // so there is nothing to transfer and the backend rejects local IDs as
        // invalid UUIDs. Send the subscription data from its model instead so
        // the backend creates it. A grouped create operation already has it.
        if (IDManager._isLocalId(subscriptionId)) {
          if (currentSubs[subscriptionId]) return currentSubs;

          const model = this._subscriptionsModelStore._getBySubscriptionId(subscriptionId);
          if (!model?.token) return currentSubs;

          return {
            ...currentSubs,
            [subscriptionId]: toSubscription(model),
          };
        }

        // If the backend no longer has this subscription, it creates a new one
        // from this body, so send the subscription data from its model with the ID.
        const model = this._subscriptionsModelStore._getBySubscriptionId(subscriptionId);
        return {
          ...currentSubs,
          [subscriptionId]: {
            ...(model && toSubscription(model)),
            ...currentSubs[subscriptionId],
            id: subscriptionId,
          },
        };
      }

      case operation instanceof DeleteSubscriptionOperation: {
        const subs = { ...currentSubs };
        delete subs[operation._subscriptionId];
        return subs;
      }

      default:
        return currentSubs;
    }
  }
}

const getTimeZoneId = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// A subscription model and a create subscription operation hold the same data,
// but the model names the notification types _notification_types.
const toSubscription = (
  source: ICreateUserSubscription & Pick<Partial<SubscriptionModel>, '_notification_types'>,
): ICreateUserSubscription => ({
  enabled: source.enabled,
  device_model: source.device_model,
  device_os: source.device_os,
  notification_types: source.notification_types ?? source._notification_types,
  sdk: source.sdk,
  token: source.token,
  type: source.type,
  web_auth: source.web_auth,
  web_p256: source.web_p256,
});

/**
 * The create user response does not list subscriptions in the request order,
 * so match every subscription by ID first, then by token. The response can also
 * include subscriptions of the user on other devices. So an unmatched push only
 * takes a push of the same type with a blank token, and only if it is the only one.
 */
function matchBackendSubscriptions(
  localSubs: [string, SubscriptionMap[string]][],
  backendSubs: ISubscription[],
): Map<string, ISubscription> {
  const remaining = backendSubs.filter((sub) => !!sub.id);
  const matches = new Map<string, ISubscription>();
  const matchEach = (
    find: (localId: string, local: SubscriptionMap[string]) => ISubscription | undefined,
  ) =>
    localSubs.forEach(([localId, local]) => {
      if (matches.has(localId)) return;
      const sub = find(localId, local);
      if (!sub) return;
      matches.set(localId, sub);
      remaining.splice(remaining.indexOf(sub), 1);
    });

  matchEach((localId) => remaining.find((sub) => sub.id === localId));
  matchEach((_, local) => {
    if (!local.token) return undefined;
    const normalize = (token?: string) =>
      local.type === SubscriptionType._Email ? token?.toLowerCase() : token;
    return remaining.find((sub) => normalize(sub.token) === normalize(local.token));
  });
  matchEach((_, local) => {
    if (local.type === SubscriptionType._Email || local.type === SubscriptionType._SMS) return;
    const candidates = remaining.filter((sub) => sub.type === local.type && !sub.token);
    return candidates.length === 1 ? candidates[0] : undefined;
  });
  return matches;
}
