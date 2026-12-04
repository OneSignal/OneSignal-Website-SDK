import type { ServerAppConfig } from '../config/types';
import { enforceAppId } from '../context/helpers';
import { getOneSignalApiUrl } from '../environment/detect';

export async function downloadServerAppConfig(appId: string): Promise<ServerAppConfig> {
  enforceAppId(appId);
  // No custom headers, so this stays a CORS simple request: a preflight would skip
  // Cloudflare's cache and hit the origin on every page load.
  const response = await fetch(`${getOneSignalApiUrl().toString()}sync/${appId}/web`);
  const data: ServerAppConfig = await response.json();
  // The endpoint returns 200 for app errors, with success: false and an error code
  if (!data?.success) throw data;
  return data;
}
