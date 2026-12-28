/**
 * Emergency Access API functions
 */

import type { ProtectedKey, WrappedKey } from '../crypto/protectedKey';
import type { Prelogin } from './auth';
import { api } from './client';

export interface EmergencyContact {
  id: string;
  name: string;
  relationship: string;
  email: string | null;
  phone: string | null;
  notes: string | null;
  lastAccessedAt: string | null;
  accessCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SetupEmergencyAccessParams {
  keys: ProtectedKey;
  emergencyKeyEncrypted: string;
  fileKeys: Array<{
    fileId: string;
    emergencyEncryptedKey: string;
    emergencyIV: string;
    /** Only to repair a broken owner's copy */
    ownerEncryptedKey?: string;
    ownerIV?: string;
  }>;
  skippedFileIds: string[];
}

export interface EmergencyAccessStatus {
  isSetUp: boolean;
  /** In version 1 the server receives the unlock phrase, so the owner should set it again */
  version: 1 | 2 | null;
  contactCount: number;
  setupAt: string | null;
  emergencyKeySalt?: string; // Version 1
}

export const emergencyAccessApi = {
  getStatus: () =>
    api.get<EmergencyAccessStatus>('/emergency-access/status'),

  setupEmergencyAccess: (params: SetupEmergencyAccessParams) =>
    api.post<{ success: boolean }>('/emergency-access/setup', params),

  prelogin: (ownerEmail: string) => api.post<Prelogin>('/emergency-access/prelogin', { ownerEmail }),

  signIn: (ownerEmail: string, loginKey: string) =>
    api.post<{ accessToken: string; userId: string } & WrappedKey>('/emergency-access/validate', { ownerEmail, loginKey }),

  signInLegacy: (ownerEmail: string, emergencyPhrase: string) =>
    api.post<{ accessToken: string; userId: string; emergencyKeySalt: string }>('/emergency-access/validate', {
      ownerEmail,
      emergencyPhrase,
    }),

  listContacts: () =>
    api.get<{ contacts: EmergencyContact[] }>('/emergency-access/contacts'),

  addContact: (data: { name: string; relationship: string; email?: string; phone?: string; notes?: string }) =>
    api.post<EmergencyContact>('/emergency-access/contacts', data),

  updateContact: (id: string, data: Partial<{ name: string; relationship: string; email: string; phone: string; notes: string }>) =>
    api.patch<EmergencyContact>(`/emergency-access/contacts/${id}`, data),

  deleteContact: (id: string) =>
    api.delete<{ success: boolean }>(`/emergency-access/contacts/${id}`),
};
