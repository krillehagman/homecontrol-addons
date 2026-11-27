import { websocketUrl } from "./connector.ts";

/** The Supervisor's internal proxy to Home Assistant Core, reachable only from inside an add-on. */
export const supervisorWebsocket = "ws://supervisor/core/websocket";

type Env = Record<string, string | undefined>;

/**
 * Where to record from, and with which credential.
 * HA_URL + HA_TOKEN_FILE (a long-lived token) wins; otherwise, inside a Home Assistant add-on,
 * the Supervisor's token and internal endpoint are used, so the user creates no token.
 */
export function endpoint(env: Env, read: (path: string) => string): { url: URL; token: string } {
  if (env.HA_URL) {
    if (!env.HA_TOKEN_FILE) throw new Error("Set HA_TOKEN_FILE together with HA_URL");
    const token = read(env.HA_TOKEN_FILE).trim();
    if (!token) throw new Error("The Home Assistant token file is empty");
    return { url: websocketUrl(env.HA_URL, env.HA_ALLOW_INSECURE === "1"), token };
  }
  const supervisor = env.SUPERVISOR_TOKEN?.trim();
  if (supervisor) return { url: new URL(supervisorWebsocket), token: supervisor };
  throw new Error("Set HA_URL and HA_TOKEN_FILE, or run as a Home Assistant add-on");
}
