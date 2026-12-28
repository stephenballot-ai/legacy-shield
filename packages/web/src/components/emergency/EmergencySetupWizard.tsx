'use client';

import { useState } from 'react';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Alert } from '@/components/ui/Alert';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { EmergencyContactForm } from './EmergencyContactForm';
import { EmergencyInstructions } from './EmergencyInstructions';
import { PasswordPrompt } from '@/components/auth/PasswordPrompt';
import { useCryptoStore } from '@/store/cryptoStore';
import { useAuthStore } from '@/store/authStore';
import { isCurrentPhrase, MIN_PHRASE_LENGTH, prepareEmergencyAccess, type PreparedSetup } from '@/lib/emergency';
import { ConnectionError } from '@/lib/api/client';
import { emergencyAccessApi, type EmergencyAccessStatus } from '@/lib/api/emergencyAccess';
import { Check, ChevronLeft, ChevronRight, Key, Lock, Users, CheckCircle2 } from 'lucide-react';
import { cn } from '@/lib/utils';

const STEPS = [
  { label: 'Create Phrase', icon: Key },
  { label: 'Encrypt Files', icon: Lock },
  { label: 'Add Contact', icon: Users },
  { label: 'Done', icon: CheckCircle2 },
];

interface EmergencySetupWizardProps {
  status: EmergencyAccessStatus | null;
  onComplete: () => void;
}

export function EmergencySetupWizard({ status, onComplete }: EmergencySetupWizardProps) {
  const [step, setStep] = useState(0);
  const [phrase, setPhrase] = useState('');
  const [phraseConfirm, setPhraseConfirm] = useState('');
  const [phraseError, setPhraseError] = useState<string | null>(null);

  const [encrypting, setEncrypting] = useState(false);
  const [encryptError, setEncryptError] = useState<string | null>(null);
  /** Waiting for the owner to agree that some documents are left out */
  const [incomplete, setIncomplete] = useState<PreparedSetup | null>(null);
  /** Whether contacts can keep using the phrase they have. Null if they never had one, or we can't tell */
  const [samePhrase, setSamePhrase] = useState<boolean | null>(null);

  const [contactSaving, setContactSaving] = useState(false);

  const masterKey = useCryptoStore((s) => s.masterKey);
  const user = useAuthStore((s) => s.user);
  const hasContacts = (status?.contactCount ?? 0) > 0;

  // Step 1: Validate phrase
  const handlePhraseNext = async () => {
    setPhraseError(null);
    if (phrase !== phraseConfirm) {
      setPhraseError('Phrases do not match');
      return;
    }
    const { emergencyKey } = useCryptoStore.getState();
    const same = status ? await isCurrentPhrase(phrase, status, emergencyKey) : null;
    // A shorter phrase from before may stay, so contacts don't need a new one
    if (phrase.trim().length < MIN_PHRASE_LENGTH && !same) {
      setPhraseError(`Phrase must be at least ${MIN_PHRASE_LENGTH} characters. Four or more random words work well`);
      return;
    }
    setSamePhrase(same);
    setStep(1);
  };

  // Step 2: Make the emergency key and give contacts access to every document
  const handleEncrypt = async () => {
    if (!masterKey) return;
    setEncrypting(true);
    setEncryptError(null);
    try {
      const { emergencyKey } = useCryptoStore.getState();
      const setup = incomplete ?? (await prepareEmergencyAccess(phrase, { masterKey, emergencyKey }));
      if (setup.skipped.length > 0 && !incomplete) {
        setIncomplete(setup);
        return;
      }
      setIncomplete(null);
      useCryptoStore.getState().setKeys(await setup.save());
      setStep(hasContacts ? 3 : 2);
    } catch (err) {
      setEncryptError(
        err instanceof ConnectionError
          ? 'We lost the connection. Your new phrase may or may not be active. Try again, so that you know which phrase works.'
          : err instanceof Error
            ? err.message
            : 'Failed to set up emergency access'
      );
    } finally {
      setEncrypting(false);
    }
  };

  // Step 3: Add contact
  const handleAddContact = async (data: { name: string; relationship: string; email?: string; phone?: string; notes?: string }) => {
    setContactSaving(true);
    try {
      await emergencyAccessApi.addContact(data);
      setStep(3);
    } finally {
      setContactSaving(false);
    }
  };

  if (!masterKey) {
    return (
      <Card className="max-w-2xl mx-auto">
        <PasswordPrompt />
      </Card>
    );
  }

  const progressPct = ((step + 1) / STEPS.length) * 100;

  return (
    <Card className="max-w-2xl mx-auto">
      {/* Progress bar */}
      <div className="mb-6">
        <div className="flex justify-between mb-2">
          {STEPS.map((s, i) => {
            const Icon = s.icon;
            const done = i < step;
            const active = i === step;
            return (
              <div key={i} className="flex flex-col items-center flex-1">
                <div className={cn(
                  'w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium transition-colors',
                  done ? 'bg-primary-600 text-white' : active ? 'bg-primary-100 text-primary-700 ring-2 ring-primary-600' : 'bg-bg-sunken text-fg-subtle'
                )}>
                  {done ? <Check className="h-4 w-4" /> : <Icon className="h-4 w-4" />}
                </div>
                <span className={cn('text-xs mt-1 hidden sm:block', active ? 'text-primary-700 font-medium' : 'text-fg-subtle')}>
                  {s.label}
                </span>
              </div>
            );
          })}
        </div>
        <div className="w-full bg-bg-inset rounded-full h-1.5">
          <div className="bg-primary-600 h-1.5 rounded-full transition-all duration-300" style={{ width: `${progressPct}%` }} />
        </div>
      </div>

      {/* Step 1: Create phrase */}
      {step === 0 && (
        <div className="space-y-4">
          <h3 className="text-lg font-semibold text-fg">Create Your Unlock Phrase</h3>
          <p className="text-sm text-fg-muted">
            Choose a memorable phrase that your emergency contacts can use to access your vault.
            Make it something meaningful but not easily guessable. You&apos;ll need to share it with them separately. It never leaves your browser.
          </p>
          <Alert variant="warning">
            Write this phrase down and store it safely. If lost, you&apos;ll need to set up emergency access again.
          </Alert>
          <Input
            id="phrase"
            label="Unlock Phrase"
            type="text"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            placeholder="Enter a memorable phrase…"
          />
          <Input
            id="phrase-confirm"
            label="Confirm Phrase"
            type="text"
            value={phraseConfirm}
            onChange={(e) => setPhraseConfirm(e.target.value)}
            placeholder="Re-enter your phrase…"
            error={phraseError || undefined}
          />
          <div className="flex justify-end">
            <Button onClick={handlePhraseNext}>
              Next <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
          </div>
        </div>
      )}

      {/* Step 2: Encrypt */}
      {step === 1 && (
        <div className="space-y-4">
          <h3 className="text-lg font-semibold text-fg">Encrypt Documents for Emergency Access</h3>
          <p className="text-sm text-fg-muted">
            Your browser makes a new emergency key and uses it to give your contacts access to each document.
            Your phrase protects that key and stays in your browser.{' '}
            {!samePhrase && 'Any earlier phrase stops working.'}
          </p>
          {encrypting && (
            <div className="flex items-center gap-3">
              <LoadingSpinner size="sm" />
              <span className="text-sm text-fg-muted">Encrypting…</span>
            </div>
          )}
          {incomplete && (
            <Alert variant="error">
              Your contacts will not be able to open these documents, because your own key does not open them:{' '}
              {incomplete.skipped.join(', ')}. If your contacts can open them now, download them that way first.
              If you still have the originals, you can upload them again.
            </Alert>
          )}
          {encryptError && <Alert variant="error">{encryptError}</Alert>}
          <div className="flex justify-between">
            <Button variant="secondary" onClick={() => { setIncomplete(null); setStep(0); }} disabled={encrypting}>
              <ChevronLeft className="h-4 w-4 mr-1" /> Back
            </Button>
            <Button onClick={handleEncrypt} isLoading={encrypting}>
              {incomplete ? 'Continue without them' : encryptError ? 'Retry' : 'Encrypt Documents'} <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
          </div>
        </div>
      )}

      {/* Step 3: Add contact */}
      {step === 2 && (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-lg font-semibold text-fg">Add Your First Emergency Contact</h3>
              <p className="text-sm text-fg-muted mt-1">
                Add someone you trust. You can add more contacts later from the emergency access dashboard.
              </p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setStep(3)} className="text-fg-muted hover:text-fg">
              Skip
            </Button>
          </div>
          <EmergencyContactForm
            onSubmit={handleAddContact}
            onCancel={() => setStep(3)} // allow skip
            isLoading={contactSaving}
            submitLabel="Add Contact & Continue"
            cancelLabel="Skip"
          />
        </div>
      )}

      {/* Step 4: Success */}
      {step === 3 && (
        <div className="space-y-6">
          <div className="text-center">
            <div className="inline-flex items-center justify-center w-16 h-16 bg-ok-bg rounded-full mb-4">
              <CheckCircle2 className="h-8 w-8 text-ok" />
            </div>
            <h3 className="text-lg font-semibold text-fg">Emergency Access is Ready!</h3>
            <p className="text-sm text-fg-muted mt-1">
              {samePhrase
                ? 'This is the phrase your contacts already have. They can keep using it.'
                : 'Print the instructions below and share your unlock phrase separately with your emergency contacts.'}
            </p>
          </div>

          {!samePhrase && (
            <Alert variant="warning">
              {status?.isSetUp && 'This is a new phrase. The one your contacts have no longer works. '}
              Remember: share the unlock phrase verbally or in a sealed envelope — never digitally.
            </Alert>
          )}

          <EmergencyInstructions ownerEmail={user?.email} />

          <div className="flex justify-center">
            <Button onClick={onComplete}>Go to Emergency Dashboard</Button>
          </div>
        </div>
      )}

    </Card>
  );
}
