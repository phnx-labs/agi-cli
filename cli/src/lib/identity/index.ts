
import { phoenixRequest, PhoenixApiError, readSession, writeSession, type PhoenixSession } from './client.js';

export {
  PHOENIX_ID_BASE,
  PhoenixApiError,
  clearSession,
  readSession,
  sessionFilePath,
  writeSession,
  type PhoenixSession,
} from './client.js';


export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export interface WhoAmI {
  userId: string;
  email: string;
  valid: true;
  avatar_url?: string;
  name?: string;
  tokenKind?: 'session' | 'device';
  scopes?: string[];
  device?: string | null;
}

export type DevicePoll =
  | {
      status: 'authorized';
      access_token: string;
      user: {
        email: string;
        id: string;
        avatar_url?: string;
        picture?: string;
        name?: string;
      };
    }
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'expired' }
  | { status: 'denied' };

export function startDeviceAuthorization(): Promise<DeviceAuthorization> {
  return phoenixRequest<DeviceAuthorization>('POST', '/api/v1/auth/device/authorization', {
    auth: false,
    body: {},
  });
}

export async function pollDeviceToken(deviceCode: string): Promise<DevicePoll> {
  try {
    return await phoenixRequest<DevicePoll & { status: 'authorized' }>(
      'POST',
      '/api/v1/auth/device/token',
      {
        auth: false,
        body: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
        },
      },
    );
  } catch (err) {
    if (!(err instanceof PhoenixApiError)) throw err;
    if (err.message.includes('authorization_pending')) return { status: 'pending' };
    if (err.message.includes('slow_down')) return { status: 'slow_down' };
    if (err.message.includes('expired_token')) return { status: 'expired' };
    if (err.message.includes('access_denied')) return { status: 'denied' };
    throw err;
  }
}

export function fetchWhoAmI(token?: string): Promise<WhoAmI> {
  return phoenixRequest<WhoAmI>('GET', '/api/v1/auth/me', { token });
}

export type DeviceTokenScope = 'notify';

export interface MintedDeviceToken {
  id: string;
  token: string;
  kind: 'device';
  device: string;
  scopes: DeviceTokenScope[];
  createdAt: string;
}

export interface ApiTokenSummary {
  id: string;
  kind: 'session' | 'device';
  device: string | null;
  scopes: string[];
  createdAt: string;
}

export const mintDeviceToken = (device: string, scopes: DeviceTokenScope[]): Promise<MintedDeviceToken> =>
  phoenixRequest<MintedDeviceToken>('POST', '/api/v1/auth/tokens', { body: { device, scopes } });

export const listApiTokens = (): Promise<ApiTokenSummary[]> =>
  phoenixRequest<ApiTokenSummary[]>('GET', '/api/v1/auth/tokens');

export const revokeApiToken = (id: string): Promise<void> =>
  phoenixRequest<void>('DELETE', `/api/v1/auth/tokens/${encodeURIComponent(id)}`);

export async function refreshSessionProfile(known?: WhoAmI): Promise<void> {
  const session = readSession();
  if (!session) return;
  if (!known && session.avatarUrl) return;
  try {
    const me = known ?? (await fetchWhoAmI());
    const current = readSession();
    if (!current || current.access_token !== session.access_token || current.userId !== session.userId) return;
    const hosted = me.avatar_url?.trim();
    const avatarUrl = hosted && /^https:\/\//i.test(hosted) ? hosted : current.avatarUrl;
    const name = me.name?.trim() || current.name;
    if (avatarUrl !== current.avatarUrl || name !== current.name) {
      writeSession({ ...current, ...(avatarUrl ? { avatarUrl } : {}), ...(name ? { name } : {}) });
    }
  } catch {
  }
}


export interface Subscription {
  tierName?: string;
  [key: string]: unknown;
}

export const fetchSubscription = (agent = 'agents-cli'): Promise<Subscription> =>
  phoenixRequest<Subscription>(
    'GET',
    `/api/v1/billing/subscription?agent=${encodeURIComponent(agent)}`,
  );


export type { PhoenixSession as Session };
