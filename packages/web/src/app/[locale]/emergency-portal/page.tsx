'use client';

import { useState, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Logo } from '@/components/ui/Logo';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Alert } from '@/components/ui/Alert';
import { useCryptoStore } from '@/store/cryptoStore';
import { openVaultAsContact } from '@/lib/emergency';
import { useScriptsReady } from '@/lib/utils/useScriptsReady';
import { ShieldAlert } from 'lucide-react';

export default function EmergencyAccessPortal() {
  const [email, setEmail] = useState('');
  const [phrase, setPhrase] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const ready = useScriptsReady();
  const searchParams = useSearchParams();

  useEffect(() => {
    const owner = searchParams.get('owner');
    if (owner) {
      setEmail(owner);
    }
  }, [searchParams]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !phrase.trim()) return;

    setLoading(true);
    setError(null);

    try {
      const emergencyKey = await openVaultAsContact(email.trim(), phrase);
      useCryptoStore.getState().setKeys({ emergencyKey });
      router.push('/emergency-portal/vault');
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err) {
        const apiErr = err as { status: number; code: string };
        if (apiErr.status === 429) {
          setError('Too many attempts. Please try again in 15 minutes.');
        } else if (apiErr.status === 401) {
          setError('Invalid unlock phrase. Please check and try again.');
        } else {
          setError('Something went wrong. Please try again.');
        }
      } else {
        setError('Something went wrong. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-bg-sunken flex flex-col">
      {/* Header */}
      <header className="bg-white border-b border-line px-4 py-4">
        <div className="max-w-lg mx-auto">
          <Logo size="sm" />
        </div>
      </header>

      {/* Main */}
      <main className="flex-1 flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md space-y-6">
          {/* Hero */}
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-primary-100 rounded-full mb-4">
              <ShieldAlert className="h-8 w-8 text-primary-600" />
            </div>
            <h1 className="text-2xl font-bold text-fg">Emergency Access</h1>
            <p className="text-sm text-fg-muted mt-2">
              Enter the unlock phrase provided by the vault owner to access their documents.
            </p>
          </div>

          {/* Form */}
          <div className="bg-white rounded-xl shadow-sm border border-line p-6">
            <form onSubmit={handleSubmit} className="space-y-4">
              <Input
                id="owner-email"
                label="Vault Owner's Email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="owner@example.com"
                autoFocus
              />
              <Input
                id="unlock-phrase"
                label="Unlock Phrase"
                type="text"
                value={phrase}
                onChange={(e) => setPhrase(e.target.value)}
                placeholder="Enter the unlock phrase…"
              />
              {error && <Alert variant="error">{error}</Alert>}
              <Button type="submit" isLoading={loading} disabled={!ready} className="w-full">
                Access Vault
              </Button>
            </form>
          </div>

          {/* Trust signals */}
          <div className="text-center space-y-2">
            <p className="text-xs text-fg-subtle">
              Documents are decrypted in your browser.
            </p>
            <p className="text-xs text-fg-subtle">
              Access is read-only. Documents cannot be modified or deleted.
            </p>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="py-4 text-center text-xs text-fg-subtle border-t border-line">
        <Logo size="sm" className="justify-center mb-2" />
        Secure document vault for life&apos;s important moments
      </footer>
    </div>
  );
}
