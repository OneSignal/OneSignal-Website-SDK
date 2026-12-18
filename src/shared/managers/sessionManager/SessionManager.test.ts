import { APP_ID, EXTERNAL_ID, ONESIGNAL_ID, SUB_ID } from '__test__/constants';
import { TestEnvironment } from '__test__/support/environment/TestEnvironment';
import { setupSubModelStore } from '__test__/support/environment/TestEnvironmentHelpers';
import {
  getHandler,
  requestHeadersFn,
  setAddAliasResponse,
  setUpdateUserResponse,
  updateUserFn,
} from '__test__/support/helpers/requests';
import { updateIdentityModel } from '__test__/support/helpers/setup';
import { server } from '__test__/support/mocks/server';
import { http, HttpResponse } from 'msw';
import LoginManager from 'src/page/managers/LoginManager';
import { JwtRequirement } from 'src/shared/config/jwtRequirement';
import * as detect from 'src/shared/environment/detect';
import { FeatureFlag } from 'src/shared/features/featureFlags';
import { setFeatureFlags, setJwtRequirement } from 'src/shared/helpers/localStorage';
import { setPageViewCount } from 'src/shared/helpers/pageview';
import Log from 'src/shared/libraries/Log';
import { WorkerMessengerCommand } from 'src/shared/libraries/workerMessenger/constants';
import { DEFAULT_HEARTBEAT_INTERVAL_SECONDS, SessionOrigin } from 'src/shared/session/constants';
import { SubscriptionType } from 'src/shared/subscriptions/constants';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from 'vite-plus/test';

import User from '../../../onesignal/User';
import { SessionManager } from './SessionManager';
const supportsServiceWorkersSpy = vi.spyOn(detect, 'supportsServiceWorkers');

vi.spyOn(Log, '_error').mockImplementation(() => '');

describe('SessionManager', () => {
  describe('Switching Users', () => {
    beforeEach(() => {
      setAddAliasResponse();
      TestEnvironment.initialize();
    });

    test('handleOnFocus should wait for login promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.login(EXTERNAL_ID);
        return 'login';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handleOnFocus(new Event('{}'));
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('login');
    });

    test('handleOnFocus should wait for logout promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.logout();
        return 'logout';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handleOnFocus(new Event('{}'));
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('logout');
    });

    test('handleOnBlur should wait for login promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.login(EXTERNAL_ID);
        return 'login';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handleOnBlur(new Event('{}'));
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('login');
    });

    test('handleOnBlur should wait for logout promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.logout();
        return 'logout';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handleOnBlur(new Event('{}'));
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('logout');
    });

    test('handleVisibilityChange should wait for login promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.login(EXTERNAL_ID);
        return 'login';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handleVisibilityChange();
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('login');
    });

    test('handlePageHide should wait for login promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.login(EXTERNAL_ID);
        return 'login';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._handlePageHide();
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('login');
    });

    test('upsertSession should wait for login promise', async () => {
      const loginPromise = (async function () {
        await LoginManager.login(EXTERNAL_ID);
        return 'login';
      })();

      const sessionManager = new SessionManager(OneSignal._context);
      const sessionPromise = (async function () {
        await sessionManager._upsertSession(SessionOrigin._UserCreate);
        return 'session';
      })();

      const winner = await Promise.race([loginPromise, sessionPromise]);
      expect(winner).toBe('login');
    });
  });

  describe('Core behaviors', () => {
    let sm: SessionManager;
    let notifySpy: MockInstance;
    let deactSpy: MockInstance;

    beforeEach(() => {
      TestEnvironment.initialize();
      sm = new SessionManager(OneSignal._context);
      notifySpy = vi.spyOn(sm, '_notifySWToUpsertSession');
      deactSpy = vi.spyOn(sm, '_notifySWToDeactivateSession').mockResolvedValue(undefined);
    });

    test('_notifySWToUpsertSession posts to worker when SW supported', async () => {
      supportsServiceWorkersSpy.mockReturnValue(true);
      const unicastSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_unicast')
        .mockResolvedValue(undefined);

      await sm['_notifySWToUpsertSession'](
        { onesignalId: 'one', subscriptionId: 'sub' },
        SessionOrigin._UserCreate,
      );
      expect(unicastSpy).toHaveBeenCalled();
    });

    test('_getOneSignalAndSubscriptionIds includes the push subscription type', async () => {
      await setupSubModelStore({ id: SUB_ID });
      const pushModel = await OneSignal._coreDirector._getPushSubscriptionModel();
      pushModel!.type = SubscriptionType._SafariLegacyPush;

      await expect(sm._getOneSignalAndSubscriptionIds()).resolves.toMatchObject({
        subscriptionId: SUB_ID,
        subscriptionType: SubscriptionType._SafariLegacyPush,
      });
    });

    test('_upsertSession does nothing when no user is present', async () => {
      supportsServiceWorkersSpy.mockReturnValue(true);
      await sm._upsertSession(SessionOrigin._UserCreate);
      expect(notifySpy).not.toHaveBeenCalled();
    });

    test('_upsertSession installs listeners when SW supported', async () => {
      supportsServiceWorkersSpy.mockReturnValue(true);
      const setupSpy = vi.spyOn(sm, '_setupSessionEventListeners');
      await sm._upsertSession(SessionOrigin._Focus);
      expect(setupSpy).toHaveBeenCalled();
    });

    test('a pagehide deactivates the session once', () => {
      supportsServiceWorkersSpy.mockReturnValue(true);
      OneSignal._cache.isPageHideEventSetup = false;
      const pageHideSpy = vi.spyOn(sm, '_handlePageHide').mockResolvedValue(undefined);

      sm._setupSessionEventListeners();
      sm._setupSessionEventListeners();
      window.dispatchEvent(new Event('pagehide'));

      expect(pageHideSpy).toHaveBeenCalledOnce();
    });

    test('_upsertSession emits SESSION_STARTED when SW not supported', async () => {
      supportsServiceWorkersSpy.mockReturnValue(false);
      const emitSpy = vi.spyOn(OneSignal._emitter, '_emit').mockResolvedValue(OneSignal._emitter);
      await sm._upsertSession(SessionOrigin._UserCreate);
      expect(emitSpy).toHaveBeenCalledWith(OneSignal.EVENTS.SESSION_STARTED);
    });

    test('_handleVisibilityChange visible triggers upsert; hidden triggers deactivate and removes listeners', async () => {
      // ensure user present
      User._createOrGetInstance();

      vi.spyOn(sm, '_getOneSignalAndSubscriptionIds').mockResolvedValue({
        onesignalId: 'o',
        subscriptionId: 's',
      });

      // visible and focused
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(
        'visible' as DocumentVisibilityState,
      );
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      notifySpy.mockResolvedValue(undefined);
      await sm._handleVisibilityChange();
      expect(notifySpy).toHaveBeenCalled();

      // hidden path removes listeners
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(
        'hidden' as DocumentVisibilityState,
      );
      deactSpy.mockResolvedValue(undefined);
      OneSignal._cache.isFocusEventSetup = true;
      OneSignal._cache.isBlurEventSetup = true;
      OneSignal._cache.focusHandler = () => undefined;
      OneSignal._cache.blurHandler = () => undefined;
      await sm._handleVisibilityChange();
      expect(deactSpy).toHaveBeenCalled();
      expect(OneSignal._cache.isFocusEventSetup).toBe(false);
      expect(OneSignal._cache.isBlurEventSetup).toBe(false);
    });

    test('_handleOnFocus/Blur target guard prevents duplicate', async () => {
      // ensure user present
      User._createOrGetInstance();
      notifySpy.mockResolvedValue(undefined);
      deactSpy.mockResolvedValue(undefined);
      await sm._handleOnFocus(new Event('focus'));
      await sm._handleOnBlur(new Event('blur'));
      expect(notifySpy).not.toHaveBeenCalled();
      expect(deactSpy).not.toHaveBeenCalled();
    });
  });

  describe('heartbeat', () => {
    const INTERVAL_MS = DEFAULT_HEARTBEAT_INTERVAL_SECONDS * 1000;
    let sm: SessionManager;
    let unicastSpy: MockInstance;
    const visibility = (state: DocumentVisibilityState) =>
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    const heartbeats = () =>
      unicastSpy.mock.calls.filter(
        ([command]) => command === WorkerMessengerCommand._SessionHeartbeat,
      );

    beforeEach(() => {
      TestEnvironment.initialize();
      // Its poll can start late, and would then tick every few ms of the faked interval.
      const operationRepo = OneSignal._coreDirector._operationRepo;
      operationRepo._pause();
      vi.spyOn(
        operationRepo as unknown as { _processQueueForever(): void },
        '_processQueueForever',
      ).mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      User._createOrGetInstance();
      supportsServiceWorkersSpy.mockReturnValue(true);
      setFeatureFlags([FeatureFlag._SessionsV2ApiCutover]);
      sm = new SessionManager(OneSignal._context);
      vi.spyOn(sm, '_getOneSignalAndSubscriptionIds').mockResolvedValue({
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });
      vi.spyOn(sm, '_notifySWToUpsertSession').mockResolvedValue(undefined);
      vi.spyOn(sm, '_notifySWToDeactivateSession').mockResolvedValue(undefined);
      unicastSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_unicast')
        .mockReturnValue(undefined);
      visibility('visible');
    });

    afterEach(() => {
      sm._stopHeartbeat();
      setFeatureFlags([]);
      vi.useRealTimers();
    });

    test('a visible page asks the worker for a heartbeat on start and every interval', async () => {
      await sm._upsertSession(SessionOrigin._UserCreate);
      await vi.advanceTimersByTimeAsync(0);
      expect(heartbeats()).toEqual([
        [
          WorkerMessengerCommand._SessionHeartbeat,
          expect.objectContaining({
            onesignalId: ONESIGNAL_ID,
            subscriptionId: SUB_ID,
            sessionOrigin: SessionOrigin._Heartbeat,
          }),
        ],
      ]);

      await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
      expect(heartbeats()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(heartbeats()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(heartbeats()).toHaveLength(3);
    });

    test('uses the heartbeat interval from the app config and sends it to the worker', async () => {
      OneSignal._context._appConfig.heartbeatInterval = 300;

      await sm._upsertSession(SessionOrigin._UserCreate);
      await vi.advanceTimersByTimeAsync(0);
      expect(heartbeats()[0][1]).toMatchObject({ heartbeatInterval: 300 });

      await vi.advanceTimersByTimeAsync(300_000 - 1);
      expect(heartbeats()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(heartbeats()).toHaveLength(2);
    });

    test('hiding the page stops the timer, and showing it restarts the interval', async () => {
      await sm._upsertSession(SessionOrigin._UserCreate);
      await vi.advanceTimersByTimeAsync(INTERVAL_MS / 2);

      visibility('hidden');
      await sm._handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(heartbeats()).toHaveLength(1);

      visibility('visible');
      await sm._handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
      expect(heartbeats()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(heartbeats()).toHaveLength(3);
    });

    test('a pagehide stops the timer', async () => {
      await sm._upsertSession(SessionOrigin._UserCreate);

      await sm._handlePageHide();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(1);
    });

    test('a page that starts hidden has no timer', async () => {
      visibility('hidden');
      await sm._upsertSession(SessionOrigin._UserCreate);

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(0);
    });

    test('repeated visible events keep one timer', async () => {
      await sm._upsertSession(SessionOrigin._UserCreate);
      await sm._handleVisibilityChange();
      await sm._handleVisibilityChange();

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(2);
    });

    test('a later page view, which only sets up listeners, starts the timer', async () => {
      sm._setupSessionEventListeners();

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(2);
    });

    test('a flag that turns on after setup starts the timer on the next start call', async () => {
      setFeatureFlags([]);
      sm._setupSessionEventListeners();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);
      expect(heartbeats()).toHaveLength(0);

      setFeatureFlags([FeatureFlag._SessionsV2ApiCutover]);
      sm._startHeartbeat();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(2);
    });

    test('a flag that turns off on refresh stops a running timer', async () => {
      await sm._upsertSession(SessionOrigin._UserCreate);
      await vi.advanceTimersByTimeAsync(0);
      expect(heartbeats()).toHaveLength(1);

      setFeatureFlags([]);
      sm._startHeartbeat();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

      expect(heartbeats()).toHaveLength(1);
    });

    test('no timer before session listeners are set up', async () => {
      OneSignal._cache.isVisibilityChangeEventSetup = false;
      sm._startHeartbeat();

      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(heartbeats()).toHaveLength(0);
    });

    test('flag off: no timer', async () => {
      setFeatureFlags([]);
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

      await sm._upsertSession(SessionOrigin._UserCreate);
      await sm._handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS);

      expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), INTERVAL_MS);
      expect(heartbeats()).toHaveLength(0);
    });
  });

  describe('_handleUserSwitch', () => {
    let sm: SessionManager;
    let unicastSpy: MockInstance;
    let registrationSpy: MockInstance;
    const switchMessages = () =>
      unicastSpy.mock.calls.filter(
        ([command]) => command === WorkerMessengerCommand._SessionUserSwitch,
      );

    beforeEach(async () => {
      TestEnvironment.initialize();
      supportsServiceWorkersSpy.mockReturnValue(true);
      await setupSubModelStore({ id: SUB_ID });
      sm = new SessionManager(OneSignal._context);
      unicastSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_unicast')
        .mockResolvedValue(undefined);
      registrationSpy = vi
        .spyOn(OneSignal._context._serviceWorkerManager, '_getOneSignalRegistration')
        .mockResolvedValue({} as ServiceWorkerRegistration);
    });

    test('tells the worker at once, then again with the server ids once the switch finishes', async () => {
      let finishSwitch!: () => void;
      LoginManager._switchingUsersPromise = new Promise((resolve) => (finishSwitch = resolve));
      updateIdentityModel('onesignal_id', 'local-user');
      updateIdentityModel('external_id', EXTERNAL_ID);

      const handled = sm._handleUserSwitch();
      await vi.waitFor(() => expect(switchMessages()).toHaveLength(1));
      expect(switchMessages()[0][1]).toMatchObject({
        sessionOrigin: SessionOrigin._UserSwitch,
        onesignalId: 'local-user',
        externalId: EXTERNAL_ID,
        subscriptionId: SUB_ID,
      });

      updateIdentityModel('onesignal_id', ONESIGNAL_ID);
      finishSwitch();
      await handled;
      expect(switchMessages()).toHaveLength(2);
      expect(switchMessages()[1][1]).toMatchObject({ onesignalId: ONESIGNAL_ID });
    });

    test.each<[string, DocumentVisibilityState, boolean, boolean]>([
      ['visible and focused', 'visible', true, true],
      ['visible but unfocused', 'visible', false, false],
      ['hidden', 'hidden', true, false],
    ])(
      'tells the worker whether the tab is focused: %s',
      async (_, visibility, focused, expected) => {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility);
        vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
        updateIdentityModel('onesignal_id', ONESIGNAL_ID);

        await sm._handleUserSwitch();

        expect(switchMessages().map(([, payload]) => payload.isFocused)).toEqual([
          expected,
          expected,
        ]);
      },
    );

    test('sends nothing without service worker support', async () => {
      supportsServiceWorkersSpy.mockReturnValue(false);

      await sm._handleUserSwitch();

      expect(switchMessages()).toHaveLength(0);
    });

    test('sends nothing when no OneSignal worker is registered', async () => {
      registrationSpy.mockResolvedValue(undefined);

      await sm._handleUserSwitch();

      expect(switchMessages()).toHaveLength(0);
    });
  });

  describe('worker session payload under Identity Verification', () => {
    const JWT = 'header.payload.signature';
    let sm: SessionManager;
    let unicastSpy: MockInstance;

    beforeEach(() => {
      localStorage.clear();
      TestEnvironment.initialize();
      supportsServiceWorkersSpy.mockReturnValue(true);
      updateIdentityModel('external_id', EXTERNAL_ID);
      sm = new SessionManager(OneSignal._context);
      unicastSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_unicast')
        .mockResolvedValue(undefined);
    });

    const lastPayload = () => unicastSpy.mock.calls.at(-1)![1];

    test('IV inactive: the payload carries the externalId but no jwt, even with a stored token', async () => {
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);

      await sm._notifySWToUpsertSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Focus,
      );

      expect(lastPayload()).not.toHaveProperty('jwtRequired');
      expect(lastPayload()).toHaveProperty('externalId', EXTERNAL_ID);
      expect(lastPayload()).not.toHaveProperty('jwt');
    });

    test('IV active: upsert and deactivate carry jwtRequired, externalId, and jwt', async () => {
      setJwtRequirement(JwtRequirement._Required);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);

      await sm._notifySWToUpsertSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Focus,
      );
      expect(lastPayload()).toMatchObject({
        onesignalId: ONESIGNAL_ID,
        jwtRequired: true,
        externalId: EXTERNAL_ID,
        jwt: JWT,
      });

      await sm._notifySWToDeactivateSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Blur,
      );
      expect(lastPayload()).toMatchObject({ jwtRequired: true, externalId: EXTERNAL_ID, jwt: JWT });
      expect(unicastSpy).toHaveBeenCalledTimes(2);
    });

    // The worker must still update its session state, so the message goes out
    // and the worker decides whether a request can be signed.
    test('IV active with an anonymous user: the message carries jwtRequired and no ids', async () => {
      setJwtRequirement(JwtRequirement._Required);
      updateIdentityModel('external_id', undefined);

      await sm._notifySWToUpsertSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Focus,
      );
      await sm._notifySWToDeactivateSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Blur,
      );

      expect(unicastSpy).toHaveBeenCalledTimes(2);
      for (const [, payload] of unicastSpy.mock.calls) {
        expect(payload).toMatchObject({ jwtRequired: true, externalId: undefined, jwt: undefined });
      }
    });

    test('IV active without a stored token: the message carries externalId and no jwt', async () => {
      setJwtRequirement(JwtRequirement._Required);

      await sm._notifySWToUpsertSession(
        { onesignalId: ONESIGNAL_ID, subscriptionId: SUB_ID },
        SessionOrigin._Focus,
      );

      expect(lastPayload()).toMatchObject({
        jwtRequired: true,
        externalId: EXTERNAL_ID,
        jwt: undefined,
      });
    });

    test('pagehide carries externalId and jwt under IV, and only externalId without a token', async () => {
      setJwtRequirement(JwtRequirement._Required);
      User._createOrGetInstance();
      vi.spyOn(sm, '_getOneSignalAndSubscriptionIds').mockResolvedValue({
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });
      const directPostSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_directPostMessageToSW')
        .mockResolvedValue(undefined);

      await sm._handlePageHide();
      expect(directPostSpy).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ jwtRequired: true, externalId: EXTERNAL_ID, jwt: undefined }),
      );

      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      await sm._handlePageHide();
      expect(directPostSpy).toHaveBeenCalledTimes(2);
      expect(directPostSpy).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ jwtRequired: true, externalId: EXTERNAL_ID, jwt: JWT }),
      );
    });
  });

  describe('_sendOnSessionUpdateFromPage', () => {
    const JWT = 'header.payload.signature';
    const externalIdUri = `**/apps/${APP_ID}/users/by/external_id/${EXTERNAL_ID}`;
    const onSessionPayload = { refresh_device_metadata: true, deltas: { session_count: 1 } };
    let sm: SessionManager;

    const lastRequest = () => {
      const [headers, url] = requestHeadersFn.mock.calls.at(-1)!;
      return { headers, url };
    };

    beforeEach(async () => {
      localStorage.clear();
      TestEnvironment.initialize();
      setPageViewCount(1);
      await setupSubModelStore({ id: SUB_ID });
      updateIdentityModel('external_id', EXTERNAL_ID);
      sm = new SessionManager(OneSignal._context);
    });

    test('IV inactive: addresses the user by onesignal_id with no bearer', async () => {
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      setUpdateUserResponse();

      await sm._sendOnSessionUpdateFromPage();

      expect(updateUserFn).toHaveBeenCalledExactlyOnceWith(onSessionPayload);
      const { headers, url } = lastRequest();
      expect(url).toContain(`/users/by/onesignal_id/${ONESIGNAL_ID}`);
      expect(headers.authorization).toBeUndefined();
      expect(headers['onesignal-subscription-id']).toBe(SUB_ID);
    });

    test('IV active: addresses the user by external_id and carries the bearer', async () => {
      setJwtRequirement(JwtRequirement._Required);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      getHandler({ uri: externalIdUri, method: 'patch', status: 200, callback: updateUserFn });

      await sm._sendOnSessionUpdateFromPage();

      expect(updateUserFn).toHaveBeenCalledExactlyOnceWith(onSessionPayload);
      const { headers, url } = lastRequest();
      expect(url).toContain(`/users/by/external_id/${EXTERNAL_ID}`);
      expect(headers.authorization).toBe(`Bearer ${JWT}`);
    });

    test('IV active with an anonymous user: no request', async () => {
      setJwtRequirement(JwtRequirement._Required);
      updateIdentityModel('external_id', undefined);
      setUpdateUserResponse();

      await sm._sendOnSessionUpdateFromPage();

      expect(requestHeadersFn).not.toHaveBeenCalled();
    });

    test('IV active without a stored token: no request', async () => {
      setJwtRequirement(JwtRequirement._Required);
      getHandler({ uri: externalIdUri, method: 'patch', status: 200, callback: updateUserFn });

      await sm._sendOnSessionUpdateFromPage();

      expect(requestHeadersFn).not.toHaveBeenCalled();
    });

    test('IV active with a token removed while the push model loads: no request', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      const pushModel = await OneSignal._coreDirector._getPushSubscriptionModel();
      vi.spyOn(OneSignal._coreDirector, '_getPushSubscriptionModel').mockImplementation(() => {
        store._invalidateJwt(EXTERNAL_ID);
        return Promise.resolve(pushModel);
      });
      getHandler({ uri: externalIdUri, method: 'patch', status: 200, callback: updateUserFn });

      await sm._sendOnSessionUpdateFromPage();

      expect(requestHeadersFn).not.toHaveBeenCalled();
    });

    test('a 401 removes the token that was sent and fires userJwtInvalidated', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      const invalidated = vi.fn();
      store._addUserJwtInvalidatedListener(invalidated);
      getHandler({ uri: externalIdUri, method: 'patch', status: 401 });

      await sm._sendOnSessionUpdateFromPage();

      expect(store._getJwt(EXTERNAL_ID)).toBeUndefined();
      expect(invalidated).toHaveBeenCalledExactlyOnceWith({ externalId: EXTERNAL_ID });
    });

    test('a 401 keeps a token stored after the request went out', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      const invalidated = vi.fn();
      store._addUserJwtInvalidatedListener(invalidated);
      server.use(
        http.patch(externalIdUri, () => {
          store._putJwt(EXTERNAL_ID, 'fresh-jwt');
          return HttpResponse.json({}, { status: 401 });
        }),
      );

      await sm._sendOnSessionUpdateFromPage();

      expect(store._getJwt(EXTERNAL_ID)).toBe('fresh-jwt');
      expect(invalidated).not.toHaveBeenCalled();
    });

    test('a 401 does not count as sent: a fresh token sends this page view again', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      server.use(
        http.patch(externalIdUri, ({ request }) => {
          requestHeadersFn(Object.fromEntries(request.headers), request.url);
          const status = request.headers.get('authorization') === `Bearer ${JWT}` ? 401 : 200;
          return HttpResponse.json({}, { status });
        }),
      );

      await sm._sendOnSessionUpdateFromPage();
      expect(requestHeadersFn).toHaveBeenCalledTimes(1);

      store._putJwt(EXTERNAL_ID, 'fresh-jwt');
      await sm._sendOnSessionUpdateFromPage();
      expect(requestHeadersFn).toHaveBeenCalledTimes(2);
      expect(lastRequest().headers.authorization).toBe('Bearer fresh-jwt');

      // A 200 counts as sent.
      await sm._sendOnSessionUpdateFromPage();
      expect(requestHeadersFn).toHaveBeenCalledTimes(2);
    });

    test('a 403 counts as sent: a fresh token does not send again', async () => {
      setJwtRequirement(JwtRequirement._Required);
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      getHandler({ uri: externalIdUri, method: 'patch', status: 403 });

      await sm._sendOnSessionUpdateFromPage();
      expect(requestHeadersFn).toHaveBeenCalledTimes(1);

      store._putJwt(EXTERNAL_ID, 'fresh-jwt');
      await sm._sendOnSessionUpdateFromPage();
      expect(requestHeadersFn).toHaveBeenCalledTimes(1);
    });

    test('a request that does not reach the server does not count as sent', async () => {
      setJwtRequirement(JwtRequirement._Required);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      server.use(http.patch(externalIdUri, () => HttpResponse.error()));

      // Every retry fails, so the request gives up.
      await sm._sendOnSessionUpdateFromPage();
      expect(updateUserFn).not.toHaveBeenCalled();

      getHandler({ uri: externalIdUri, method: 'patch', status: 200, callback: updateUserFn });
      await sm._sendOnSessionUpdateFromPage();
      expect(updateUserFn).toHaveBeenCalledTimes(1);
    });

    test('a send that starts while one is in flight does not send a second on_session', async () => {
      setJwtRequirement(JwtRequirement._Required);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      server.use(
        http.patch(externalIdUri, async ({ request }) => {
          updateUserFn(await request.json());
          await new Promise((resolve) => setTimeout(resolve, 50));
          return HttpResponse.json({});
        }),
      );

      await Promise.all([sm._sendOnSessionUpdateFromPage(), sm._sendOnSessionUpdateFromPage()]);

      expect(updateUserFn).toHaveBeenCalledTimes(1);
    });

    test('a 401 while IV is inactive leaves the store alone', async () => {
      const store = OneSignal._coreDirector._jwtTokenStore;
      store._putJwt(EXTERNAL_ID, JWT);
      getHandler({
        uri: `**/apps/${APP_ID}/users/by/onesignal_id/${ONESIGNAL_ID}`,
        method: 'patch',
        status: 401,
      });

      await sm._sendOnSessionUpdateFromPage();

      expect(store._getJwt(EXTERNAL_ID)).toBe(JWT);
    });
  });

  describe('_handleJwtUpdated', () => {
    const JWT = 'header.payload.signature';
    const externalIdUri = `**/apps/${APP_ID}/users/by/external_id/${EXTERNAL_ID}`;
    let sm: SessionManager;

    beforeEach(async () => {
      localStorage.clear();
      TestEnvironment.initialize();
      setPageViewCount(1);
      setJwtRequirement(JwtRequirement._Required);
      await setupSubModelStore({ id: SUB_ID });
      updateIdentityModel('external_id', EXTERNAL_ID);
      sm = new SessionManager(OneSignal._context);
      getHandler({ uri: externalIdUri, method: 'patch', status: 200, callback: updateUserFn });
    });

    test('no worker: sends the on_session the page skipped for a missing token, once', async () => {
      supportsServiceWorkersSpy.mockReturnValue(false);
      await sm._upsertSession(SessionOrigin._UserNewSession);
      await sm._sendOnSessionUpdateFromPage();
      expect(updateUserFn).not.toHaveBeenCalled();

      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      await sm._handleJwtUpdated(EXTERNAL_ID);

      expect(updateUserFn).toHaveBeenCalledTimes(1);
      const [headers, url] = requestHeadersFn.mock.calls.at(-1)!;
      expect(url).toContain(`/users/by/external_id/${EXTERNAL_ID}`);
      expect(headers.authorization).toBe(`Bearer ${JWT}`);

      await sm._handleJwtUpdated(EXTERNAL_ID);
      expect(updateUserFn).toHaveBeenCalledTimes(1);
    });

    const setupWorkerPath = async () => {
      supportsServiceWorkersSpy.mockReturnValue(true);
      User._createOrGetInstance();
      vi.spyOn(sm, '_getOneSignalAndSubscriptionIds').mockResolvedValue({
        onesignalId: ONESIGNAL_ID,
        subscriptionId: SUB_ID,
      });
      const unicastSpy = vi
        .spyOn(OneSignal._context._workerMessenger, '_unicast')
        .mockResolvedValue(undefined);
      await sm._upsertSession(SessionOrigin._UserNewSession);
      expect(unicastSpy).toHaveBeenCalledTimes(1);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);
      return unicastSpy;
    };

    test('with a worker: a visible focused page asks for an upsert that carries the new token', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      const unicastSpy = await setupWorkerPath();

      await sm._handleJwtUpdated(EXTERNAL_ID);

      expect(unicastSpy).toHaveBeenCalledTimes(2);
      expect(unicastSpy.mock.calls.at(-1)![1]).toMatchObject({
        sessionOrigin: SessionOrigin._JwtUpdated,
        jwtRequired: true,
        externalId: EXTERNAL_ID,
        jwt: JWT,
      });
      expect(updateUserFn).not.toHaveBeenCalled();
    });

    // An upsert from a hidden tab resets the worker's finalize timer; the next focus upsert carries the token.
    test.each([
      ['hidden', true],
      ['visible', false],
    ] as const)(
      'with a worker: a %s page with focus=%s posts nothing',
      async (visibilityState, hasFocus) => {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibilityState);
        vi.spyOn(document, 'hasFocus').mockReturnValue(hasFocus);
        const unicastSpy = await setupWorkerPath();

        await sm._handleJwtUpdated(EXTERNAL_ID);

        expect(unicastSpy).toHaveBeenCalledTimes(1);
      },
    );

    test('before the session start: nothing, the normal flow carries the token', async () => {
      supportsServiceWorkersSpy.mockReturnValue(false);
      OneSignal._coreDirector._jwtTokenStore._putJwt(EXTERNAL_ID, JWT);

      await sm._handleJwtUpdated(EXTERNAL_ID);

      expect(updateUserFn).not.toHaveBeenCalled();
    });

    test('IV inactive or a token for another user: nothing', async () => {
      supportsServiceWorkersSpy.mockReturnValue(false);
      await sm._upsertSession(SessionOrigin._UserNewSession);
      const store = OneSignal._coreDirector._jwtTokenStore;

      store._putJwt('someone-else', JWT);
      await sm._handleJwtUpdated('someone-else');
      expect(updateUserFn).not.toHaveBeenCalled();

      setJwtRequirement(JwtRequirement._NotRequired);
      store._putJwt(EXTERNAL_ID, JWT);
      await sm._handleJwtUpdated(EXTERNAL_ID);
      expect(updateUserFn).not.toHaveBeenCalled();
    });
  });
});
