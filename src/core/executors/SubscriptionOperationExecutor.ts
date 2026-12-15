import { ExecutionResult, type IOperationExecutor } from 'src/core/types/operation';
import type { IRebuildUserService } from 'src/core/types/user';
import { getResponseStatusType, ResponseStatusType } from 'src/shared/helpers/network';
import { isPushSubscriptionType } from 'src/shared/helpers/subscription';
import Log from 'src/shared/libraries/Log';
import { checkAndTriggerSubscriptionChanged } from 'src/shared/listeners';

import { OPERATION_NAME } from '../constants';
import { type JwtTokenStore } from '../JwtTokenStore';
import { type SubscriptionModelStore } from '../modelStores/SubscriptionModelStore';
import { type NewRecordsState } from '../operationRepo/NewRecordsState';
import { CreateSubscriptionOperation } from '../operations/CreateSubscriptionOperation';
import { DeleteSubscriptionOperation } from '../operations/DeleteSubscriptionOperation';
import { Operation } from '../operations/Operation';
import { RefreshUserOperation } from '../operations/RefreshUserOperation';
import { TransferSubscriptionOperation } from '../operations/TransferSubscriptionOperation';
import { UpdateSubscriptionOperation } from '../operations/UpdateSubscriptionOperation';
import {
  createSubscriptionByAlias,
  deleteSubscriptionById,
  transferSubscriptionById,
  updateSubscriptionById,
} from '../requests/api';
import { ModelChangeTags } from '../types/models';
import type { ExecutionResponse } from '../types/operation';
import { resolveBackendParams } from './ivResolver';

// Implements logic similar to Android SDK's SubscriptionOperationExecutor
// Reference: https://github.com/OneSignal/OneSignal-Android-SDK/blob/5.1.31/OneSignalSDK/onesignal/core/src/main/java/com/onesignal/user/internal/operations/impl/executors/SubscriptionOperationExecutor.kt
export class SubscriptionOperationExecutor implements IOperationExecutor {
  private _subscriptionModelStore: SubscriptionModelStore;
  private _buildUserService: IRebuildUserService;
  private _newRecordState: NewRecordsState;
  private _jwtTokenStore: JwtTokenStore;

  constructor(
    _subscriptionModelStore: SubscriptionModelStore,
    _buildUserService: IRebuildUserService,
    _newRecordState: NewRecordsState,
    _jwtTokenStore: JwtTokenStore,
  ) {
    this._subscriptionModelStore = _subscriptionModelStore;
    this._buildUserService = _buildUserService;
    this._newRecordState = _newRecordState;
    this._jwtTokenStore = _jwtTokenStore;
  }

  get _operations(): string[] {
    return [
      OPERATION_NAME._CreateSubscription,
      OPERATION_NAME._UpdateSubscription,
      OPERATION_NAME._DeleteSubscription,
      OPERATION_NAME._TransferSubscription,
    ];
  }

  async _execute(operations: Operation[]): Promise<ExecutionResponse> {
    Log._debug(`SubOpExec(${JSON.stringify(operations)})`);

    const startingOp = operations[0];
    if (startingOp instanceof CreateSubscriptionOperation)
      return this._createSubscription(startingOp, operations);

    if (operations.some((op) => op instanceof DeleteSubscriptionOperation)) {
      if (operations.length > 1)
        throw new Error(
          `Only supports one operation! Attempted operations:\n${JSON.stringify(operations)}`,
        );
      return this._deleteSubscription(operations[0] as DeleteSubscriptionOperation);
    }

    if (startingOp instanceof UpdateSubscriptionOperation)
      return this._updateSubscription(operations);

    if (startingOp instanceof TransferSubscriptionOperation) {
      if (operations.length > 1)
        throw new Error(
          `TransferSubscriptionOperation only supports one operation! Attempted operations:\n${JSON.stringify(operations)}`,
        );
      return this._transferSubscription(startingOp);
    }
    throw new Error(`Unrecognized operation: ${JSON.stringify(startingOp)}`);
  }

  private async _createSubscription(
    createOperation: CreateSubscriptionOperation,
    operations: Operation[],
  ): Promise<ExecutionResponse> {
    if (operations.some((op) => op instanceof DeleteSubscriptionOperation))
      return { _result: ExecutionResult._Success };

    const lastUpdateOperation = [...operations]
      .reverse()
      .find((op) => op instanceof UpdateSubscriptionOperation);
    const enabled = lastUpdateOperation?.enabled ?? createOperation.enabled;
    const token = lastUpdateOperation?.token ?? createOperation.token;
    const notification_types =
      lastUpdateOperation?.notification_types ?? createOperation.notification_types;

    const subscription = {
      sdk: createOperation.sdk,
      type: createOperation.type,
      enabled,
      token,
      notification_types,
      web_auth: lastUpdateOperation?.web_auth ?? createOperation.web_auth,
      web_p256: lastUpdateOperation?.web_p256 ?? createOperation.web_p256,
    };

    const { alias, jwt } = resolveBackendParams(createOperation, this._jwtTokenStore);
    const response = await createSubscriptionByAlias(
      { appId: createOperation._appId, jwt },
      alias,
      { subscription },
    );

    if (response.ok) {
      const { subscription } = response.result;
      const subscriptionModel = this._subscriptionModelStore._getBySubscriptionId(
        createOperation._subscriptionId,
      );

      const backendSubscriptionId = subscription?.id;
      if (backendSubscriptionId) {
        subscriptionModel?._setProperty('id', backendSubscriptionId, ModelChangeTags._Hydrate);
        subscriptionModel?._setProperty(
          'onesignalId',
          createOperation._onesignalId,
          ModelChangeTags._Hydrate,
        );
        if (isPushSubscriptionType(createOperation.type)) {
          checkAndTriggerSubscriptionChanged().catch(Log._error);
        }
      }

      return {
        _result: ExecutionResult._Success,
        _operations: !backendSubscriptionId
          ? [
              new RefreshUserOperation(
                createOperation._appId,
                createOperation._onesignalId,
                createOperation._externalId,
              ),
            ]
          : undefined,
        _idTranslations: backendSubscriptionId
          ? {
              [createOperation._subscriptionId]: backendSubscriptionId,
            }
          : undefined,
      };
    }

    const { retryAfterSeconds, status } = response;
    const type = getResponseStatusType(status);
    switch (type) {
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

      case ResponseStatusType._Conflict:
      case ResponseStatusType._Invalid:
        return { _result: ExecutionResult._FailNoretry };

      case ResponseStatusType._Missing: {
        if (
          status === 404 &&
          this._newRecordState._isInMissingRetryWindow(createOperation._onesignalId)
        ) {
          return {
            _result: ExecutionResult._FailRetry,
            _retryAfterSeconds: retryAfterSeconds,
          };
        }

        const rebuildOps = await this._buildUserService._getRebuildOperationsIfCurrentUser(
          createOperation._appId,
          createOperation._onesignalId,
        );
        if (!rebuildOps) return { _result: ExecutionResult._FailNoretry };
        return {
          _result: ExecutionResult._FailRetry,
          _retryAfterSeconds: retryAfterSeconds,
          _operations: rebuildOps,
        };
      }
    }
  }

  private async _updateSubscription(operations: Operation[]): Promise<ExecutionResponse> {
    const lastOp = operations[operations.length - 1] as UpdateSubscriptionOperation;

    const subscription = {
      type: lastOp.type,
      enabled: lastOp.enabled,
      token: lastOp.token,
      notification_types: lastOp.notification_types,
      web_auth: lastOp.web_auth,
      web_p256: lastOp.web_p256,
    };

    const response = await updateSubscriptionById(
      { appId: lastOp._appId },
      lastOp._subscriptionId,
      subscription,
    );

    if (response.ok) {
      return { _result: ExecutionResult._Success };
    }

    const { retryAfterSeconds, status } = response;
    const type = getResponseStatusType(status);

    switch (type) {
      case ResponseStatusType._Retryable:
        return {
          _result: ExecutionResult._FailRetry,
          _retryAfterSeconds: retryAfterSeconds,
        };
      case ResponseStatusType._Missing:
        if (
          status === 404 &&
          [lastOp._onesignalId, lastOp._subscriptionId].some((id) =>
            this._newRecordState._isInMissingRetryWindow(id),
          )
        ) {
          return {
            _result: ExecutionResult._FailRetry,
            _retryAfterSeconds: retryAfterSeconds,
          };
        }

        return {
          _result: ExecutionResult._FailNoretry,
          _operations: [
            new CreateSubscriptionOperation({
              appId: lastOp._appId,
              enabled: lastOp.enabled,
              notification_types: lastOp.notification_types,
              onesignalId: lastOp._onesignalId,
              externalId: lastOp._externalId,
              subscriptionId: lastOp._subscriptionId,
              token: lastOp.token,
              type: lastOp.type,
              web_auth: lastOp.web_auth,
              web_p256: lastOp.web_p256,
            }),
          ],
        };
      case ResponseStatusType._Unauthorized:
        return this._unsignedRouteRejected('update');
      default:
        return { _result: ExecutionResult._FailNoretry };
    }
  }

  private async _transferSubscription(
    op: TransferSubscriptionOperation,
  ): Promise<ExecutionResponse> {
    const { alias, jwt } = resolveBackendParams(op, this._jwtTokenStore);
    const response = await transferSubscriptionById({ appId: op._appId, jwt }, op._subscriptionId, {
      [alias.label]: alias.id,
    });

    if (response.ok) {
      return { _result: ExecutionResult._Success };
    }

    const { retryAfterSeconds, status } = response;
    const type = getResponseStatusType(status);

    switch (type) {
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
        return { _result: ExecutionResult._FailNoretry };
    }
  }

  private async _deleteSubscription(op: DeleteSubscriptionOperation): Promise<ExecutionResponse> {
    const response = await deleteSubscriptionById({ appId: op._appId }, op._subscriptionId);

    if (response.ok) {
      this._subscriptionModelStore._remove(op._subscriptionId, ModelChangeTags._Hydrate);
      return { _result: ExecutionResult._Success };
    }

    const { retryAfterSeconds, status } = response;
    const type = getResponseStatusType(status);

    switch (type) {
      case ResponseStatusType._Missing:
        if (
          [op._onesignalId, op._subscriptionId].some((id) =>
            this._newRecordState._isInMissingRetryWindow(id),
          )
        ) {
          return {
            _result: ExecutionResult._FailRetry,
            _retryAfterSeconds: retryAfterSeconds,
          };
        }
        return { _result: ExecutionResult._Success };

      case ResponseStatusType._Retryable:
        return {
          _result: ExecutionResult._FailRetry,
          _retryAfterSeconds: retryAfterSeconds,
        };
      case ResponseStatusType._Unauthorized:
        return this._unsignedRouteRejected('delete');

      default:
        return { _result: ExecutionResult._FailNoretry };
    }
  }

  // The SDK never signs PATCH or DELETE subscriptions/{id}, so a 401 here means the
  // server contract changed. The operation is dropped; make the loss visible.
  private _unsignedRouteRejected(route: 'update' | 'delete'): ExecutionResponse {
    Log._error(`SubOpExec: 401 on unsigned ${route}`);
    return { _result: ExecutionResult._FailNoretry };
  }
}
