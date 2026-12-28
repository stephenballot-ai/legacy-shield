'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Alert } from '@/components/ui/Alert';
import { useCryptoStore } from '@/store/cryptoStore';
import { NothingOpensError, unlock, WrongPasswordError } from '@/lib/account';
import { Lock } from 'lucide-react';

interface PasswordPromptProps {
  onUnlocked?: () => void;
}

export function PasswordPrompt({ onUnlocked }: PasswordPromptProps) {
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;

    setLoading(true);
    setError(null);

    try {
      useCryptoStore.getState().setKeys(await unlock(password));
      onUnlocked?.();
    } catch (err) {
      setError(
        err instanceof WrongPasswordError
          ? 'Incorrect password. Please try again.'
          : err instanceof NothingOpensError
            ? err.message
            : 'Could not unlock your vault. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col items-center py-8 px-4">
      <div className="p-3 bg-primary-50 rounded-full mb-4">
        <Lock className="h-6 w-6 text-primary-600" />
      </div>
      <h3 className="text-lg font-semibold text-fg mb-1">Vault Locked</h3>
      <p className="text-sm text-fg-muted mb-6 text-center max-w-sm">
        You are still signed in, but your encryption keys are gone from this tab. Enter your password to unlock.
      </p>
      <form onSubmit={handleSubmit} className="w-full max-w-xs space-y-4">
        <Input
          id="unlock-password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Enter your password"
          autoFocus
        />
        {error && <Alert variant="error">{error}</Alert>}
        <Button type="submit" isLoading={loading} className="w-full">
          Unlock Vault
        </Button>
      </form>
    </div>
  );
}
