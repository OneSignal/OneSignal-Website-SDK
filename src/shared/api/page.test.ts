import { APP_ID } from '__test__/constants';
import { server } from '__test__/support/mocks/server';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, test, vi } from 'vite-plus/test';

import { downloadServerAppConfig } from './page';

const SYNC_PATH = `**/sync/${APP_ID}/web`;

const mockSync = (resolver: Parameters<typeof http.get>[1]) =>
  server.use(http.get(SYNC_PATH, resolver));

describe('downloadServerAppConfig', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('resolves with the config on success', async () => {
    mockSync(() => HttpResponse.json({ success: true, app_id: APP_ID }));

    await expect(downloadServerAppConfig(APP_ID)).resolves.toEqual({
      success: true,
      app_id: APP_ID,
    });
  });

  test('sends no custom headers, so the browser skips the CORS preflight', async () => {
    mockSync(() => HttpResponse.json({ success: true, app_id: APP_ID }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await downloadServerAppConfig(APP_ID);

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toEqual(expect.stringContaining(`sync/${APP_ID}/web`));
    expect(init?.headers).toBeUndefined();
  });

  test('rejects with the response body when success is false', async () => {
    mockSync(() => HttpResponse.json({ success: false, code: 2 }));

    await expect(downloadServerAppConfig(APP_ID)).rejects.toEqual({ success: false, code: 2 });
  });

  test('rejects with the HTTP status when the response is not ok', async () => {
    mockSync(() => HttpResponse.text('<html>Bad gateway</html>', { status: 502 }));

    await expect(downloadServerAppConfig(APP_ID)).rejects.toThrow('502');
  });

  test('rejects when the server does not answer within 60 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockSync(async () => {
      await delay('infinite');
      return HttpResponse.json({ success: true });
    });

    const download = downloadServerAppConfig(APP_ID);
    const rejection = expect(download).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(60_000);

    await rejection;
  });
});
