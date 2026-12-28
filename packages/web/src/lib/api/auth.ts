/**
 * Auth API functions
 */

import type { User } from '@legacy-shield/shared';
import type { KdfSettings, ProtectedKey, WrappedKey } from '../crypto/protectedKey';
import { api } from './client';

/** What the owner's browser needs to open the vault */
export type UnlockData = { emergencyKeyEncrypted: string | null } & (
  | { authVersion: 1; salt: string }
  | ({ authVersion: 2 } & KdfSettings & WrappedKey)
);

export type SessionResponse = { accessToken: string; user: User } & UnlockData;

/** Proof that the owner is present. The password is only for version 1 accounts */
export type OwnerSecret = { loginKey: string } | { password: string; keyConfirmed?: true };

export type Prelogin = { authVersion: 1 } | ({ authVersion: 2 } & KdfSettings);

interface TwoFactorLoginResponse {
  requiresTwoFactor: true;
  tempToken: string;
}

interface RegisterResponse {
  userId: string;
  message: string;
}

interface Setup2FAResponse {
  secret: string;
  qrCode: string;
}

export const authApi = {
  register: (email: string, keys: ProtectedKey, referralCode?: string) =>
    api.post<RegisterResponse>('/auth/register', { email, keys, ...(referralCode ? { referralCode } : {}) }),

  prelogin: (email: string) => api.post<Prelogin>('/auth/prelogin', { email }),

  login: (email: string, secret: OwnerSecret) =>
    api.post<SessionResponse | TwoFactorLoginResponse>('/auth/login', { email, ...secret }),

  verifyTwoFactor: (code: string, tempToken: string) =>
    api.post<SessionResponse>('/auth/login/2fa', { code, tempToken }),

  getKeys: () => api.get<UnlockData>('/auth/keys'),

  upgrade: (data: { password: string; keyConfirmed?: true; keys: ProtectedKey }) =>
    api.post<{ success: boolean }>('/auth/upgrade', data),

  verifyEmail: (token: string) =>
    api.post<{ success: boolean }>('/auth/verify-email', { token }),

  logout: () => api.post<{ success: boolean }>('/auth/logout'),

  refreshToken: () => api.post<{ accessToken: string }>('/auth/refresh'),

  changePassword: (data: OwnerSecret & { keys: ProtectedKey }) =>
    api.post<{ success: boolean }>('/auth/password/change', data),

  setup2FA: () => api.post<Setup2FAResponse>('/auth/2fa/setup'),

  confirm2FA: (code: string) =>
    api.post<{ success: boolean }>('/auth/2fa/confirm', { code }),

  generateRecoveryCodes: () =>
    api.post<{ recoveryCodes: string[] }>('/auth/recovery/generate-codes'),

  resendVerification: () => api.post<{ success: boolean }>('/auth/resend-verification', {}),
};
