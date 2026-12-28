/**
 * Crypto Store
 * Manages encryption keys in memory (Zustand)
 *
 * SECURITY: Keys are stored in memory only and cleared on logout/page unload
 * Keys are NEVER persisted to localStorage or sent to server
 */

import { create } from 'zustand';
import type { VaultKeys } from '@/lib/account';

interface CryptoStore {
  masterKey: CryptoKey | null;
  emergencyKey: CryptoKey | null;
  /** Identifies the emergency key to the server. Not a secret: it is encrypted with the master key */
  emergencyKeyRef: string | null;
  setKeys: (keys: Partial<VaultKeys>) => void;
  clearKeys: () => void;
}

const NO_KEYS = { masterKey: null, emergencyKey: null, emergencyKeyRef: null };

export const useCryptoStore = create<CryptoStore>((set) => ({
  ...NO_KEYS,
  setKeys: (keys) => set(keys),
  clearKeys: () => set(NO_KEYS),
}));

// Clear keys on page unload for security
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    useCryptoStore.getState().clearKeys();
  });
}
