/**
 * API Client
 * Fetch wrapper with auto-refresh, error handling, and typed responses
 */

import type { APIError } from '@legacy-shield/shared';

const API_ROOT = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';
const BASE_URL = `${API_ROOT}/api/v1`;

let accessToken: string | null = null;
let refreshPromise: Promise<string | null> | null = null;
let onAuthExpired: (() => void) | null = null;

/** Register a callback for when auth expires (refresh fails) */
export function setOnAuthExpired(cb: () => void) {
  onAuthExpired = cb;
}

export function setAccessToken(token: string | null) {
  accessToken = token;
}

/**
 * Whose session this tab belongs to. The refresh cookie is shared by all tabs, so
 * someone else may have signed in since. Their vault must not get our keys.
 */
let expectedUserId: string | null = null;

export function setExpectedUser(userId: string | null) {
  expectedUserId = userId;
}

function userIdOf(token: string): string | null {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).userId ?? null;
  } catch {
    return null;
  }
}

export function getAccessToken(): string | null {
  return accessToken;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public field?: string,
    public details?: Record<string, unknown>,
    message?: string
  ) {
    super(message || `API Error: ${code}`);
    this.name = 'ApiError';
  }
}

/** We don't know whether the request arrived. */
export class ConnectionError extends Error {
  constructor() {
    super('Could not reach LegacyShield. Check your connection and try again.');
    this.name = 'ConnectionError';
  }
}

async function refreshAccessToken(): Promise<string | null> {
  try {
    const res = await fetch(`${BASE_URL}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    });
    if (!res.ok) {
      accessToken = null;
      return null;
    }
    const data = await res.json();
    accessToken = expectedUserId && userIdOf(data.accessToken) !== expectedUserId ? null : data.accessToken;
    return accessToken;
  } catch {
    accessToken = null;
    return null;
  }
}

/** Public refresh helper — coalesces concurrent calls into a single in-flight refresh. */
export async function refreshToken(): Promise<string | null> {
  if (!refreshPromise) {
    refreshPromise = refreshAccessToken().finally(() => {
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

/** A wrong password or code is not an expired session, so refreshing won't help. */
const WRONG_SECRET = ['INVALID_CREDENTIALS', 'INVALID_TWO_FACTOR_CODE'];

async function isWrongSecret(res: Response): Promise<boolean> {
  const body = await res.clone().json().catch(() => null);
  return WRONG_SECRET.includes(body?.error?.code);
}

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };

  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  const send = () =>
    fetch(`${BASE_URL}${path}`, { ...options, headers, credentials: 'include' }).catch(() => {
      throw new ConnectionError();
    });

  let res = await send();

  // Auto-refresh on 401
  if (res.status === 401 && !(await isWrongSecret(res))) {
    if (!refreshPromise) {
      refreshPromise = refreshAccessToken();
    }
    const newToken = await refreshPromise;
    refreshPromise = null;

    if (newToken) {
      headers['Authorization'] = `Bearer ${newToken}`;
      res = await send();
    } else {
      // Refresh failed — session expired, force logout
      onAuthExpired?.();
    }
  }

  if (!res.ok) {
    let error: APIError = { code: 'INTERNAL_ERROR', message: 'Request failed' };
    try {
      const body = await res.json();
      if (body.error) error = body.error;
    } catch {
      // ignore parse errors
    }
    throw new ApiError(res.status, error.code, error.field, error.details as Record<string, unknown>, error.message);
  }

  if (res.status === 204) return undefined as T;
  return res.json();
}

export const api = {
  get: <T>(path: string) => request<T>(path, { method: 'GET' }),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'DELETE', body: body ? JSON.stringify(body) : undefined }),
};
