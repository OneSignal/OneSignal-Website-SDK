import type { ServerAppConfig } from '../config/types';
import { enforceAppId } from '../context/helpers';
import { getOneSignalApiUrl } from '../environment/detect';

const CONFIG_TIMEOUT_MS = 60_000;

export async function downloadServerAppConfig(appId: string): Promise<ServerAppConfig> {
  enforceAppId(appId);
  // AbortSignal.timeout needs Safari 16, and legacy Safari push runs on older versions.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
  try {
    // No custom headers, so this stays a CORS simple request: a preflight would skip
    // Cloudflare's cache and hit the origin on every page load.
    const response = await fetch(`${getOneSignalApiUrl().toString()}sync/${appId}/web`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`App config request failed with HTTP ${response.status}`);
    }
    const data: ServerAppConfig = await response.json();
    // The endpoint returns 200 for app errors, with success: false and an error code
    if (!data?.success) throw data;
    return data;
  } finally {
    clearTimeout(timer);
  }
}
