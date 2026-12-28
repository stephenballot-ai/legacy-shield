'use client';

import { create } from 'zustand';
import type { User } from '@legacy-shield/shared';
import { register, signIn, type SignedIn } from '@/lib/account';
import { authApi } from '@/lib/api/auth';
import { setAccessToken, setExpectedUser, setOnAuthExpired } from '@/lib/api/client';
import { useCryptoStore } from './cryptoStore';

interface AuthState {
  user: User | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Finishes signing in, once we have the 2FA code */
  finishWithCode: ((code: string) => Promise<SignedIn>) | null;

  login: (email: string, password: string) => Promise<{ requiresTwoFactor: boolean }>;
  verifyTwoFactor: (code: string) => Promise<void>;
  register: (email: string, password: string, referralCode?: string) => Promise<void>;
  logout: () => Promise<void>;
  setUser: (user: User) => void;
  checkAuth: () => Promise<void>;
  clearAuth: () => void;
}

const persistUser = (user: User | null) => {
  if (typeof window === 'undefined') return;
  if (user) sessionStorage.setItem('ls_user', JSON.stringify(user));
  else sessionStorage.removeItem('ls_user');
};

const loadUser = (): User | null => {
  if (typeof window === 'undefined') return null;
  try {
    sessionStorage.removeItem('ls_salt'); // Left by earlier versions
    const stored = sessionStorage.getItem('ls_user');
    return stored ? JSON.parse(stored) : null;
  } catch {
    return null;
  }
};

const SIGNED_OUT = { user: null, isAuthenticated: false, finishWithCode: null };

// After a reload
setExpectedUser(loadUser()?.id ?? null);

export const useAuthStore = create<AuthState>((set, get) => {
  /** Run something that signs in, and keep the keys and user it returns. */
  const signInWith = async (action: () => Promise<SignedIn | { withCode: AuthState['finishWithCode'] }>) => {
    set({ isLoading: true });
    try {
      const result = await action();
      if ('withCode' in result) {
        set({ finishWithCode: result.withCode });
        return { requiresTwoFactor: true };
      }
      useCryptoStore.getState().setKeys(result.keys);
      persistUser(result.session.user);
      set({ user: result.session.user, isAuthenticated: true, finishWithCode: null });
      return { requiresTwoFactor: false };
    } finally {
      set({ isLoading: false });
    }
  };

  return {
    user: loadUser(),
    isLoading: false,
    isAuthenticated: !!loadUser(),
    finishWithCode: null,

    login: (email, password) => signInWith(() => signIn(email, password)),

    verifyTwoFactor: async (code) => {
      const { finishWithCode } = get();
      if (!finishWithCode) throw new Error('No pending 2FA session');
      await signInWith(() => finishWithCode(code));
    },

    register: async (email, password, referralCode) => {
      await signInWith(() => register(email, password, referralCode));
    },

    logout: async () => {
      try {
        await authApi.logout();
      } catch {
        // ignore - clear local state anyway
      }
      setAccessToken(null);
      setExpectedUser(null);
      useCryptoStore.getState().clearKeys();
      persistUser(null);
      set(SIGNED_OUT);
    },

    setUser: (user) => {
      persistUser(user);
      set({ user, isAuthenticated: true });
    },

    checkAuth: async () => {
      set({ isLoading: true });
      try {
        const res = await authApi.refreshToken();
        setAccessToken(res.accessToken);
        set({ isLoading: false });
      } catch {
        get().clearAuth();
        set({ isLoading: false });
      }
    },

    clearAuth: () => {
      setAccessToken(null);
      setExpectedUser(null);
      useCryptoStore.getState().clearKeys();
      persistUser(null);
      set(SIGNED_OUT);
    },
  };
});

// Auto-logout when token refresh fails
setOnAuthExpired(() => {
  useAuthStore.getState().clearAuth();
  if (typeof window !== 'undefined' && !window.location.pathname.endsWith('/login')) {
    window.location.href = '/login';
  }
});
