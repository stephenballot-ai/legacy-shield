import type { OwnerSecret } from './auth';
import { api } from './client';

export interface ReferralInfo {
  referralCode: string;
  referralLink: string;
  referralCount: number;
  bonusDocs: number;
}

export interface UserProfile {
  id: string;
  email: string;
  tier: 'FREE' | 'PRO';
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  referralCode: string;
  referralBonus: number;
  createdAt: string;
  lastLoginAt: string | null;
  foundingMember: boolean;
  documentCount: number;
  emergencyContactCount: number;
  documentLimit: number;
  emergencyContactLimit: number;
  subscription: {
    tier: 'FREE' | 'PRO';
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    lifetimePurchase: boolean;
    lifetimePurchaseDate: string | null;
    subscriptionEndsAt: string | null;
  };
}

export const usersApi = {
  getMe: () => api.get<UserProfile>('/users/me'),

  getReferrals: () => api.get<ReferralInfo>('/users/referrals'),

  updateMe: (data: { email: string }) =>
    api.patch<{ id: string; email: string; tier: string }>('/users/me', data),

  trackUpgradeIntent: () => api.post<{ success: boolean }>('/users/intent/upgrade', {}),
};

export const deleteAccount = (secret: OwnerSecret, confirmation: string) =>
  api.delete<{ success: boolean }>('/users/me', { ...secret, confirmation });
