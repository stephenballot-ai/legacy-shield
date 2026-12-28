import crypto from 'crypto';
import type { User } from '@prisma/client';
import { prisma } from '../lib/prisma';
import type { SetupEmergencyAccess } from '../routes/emergencyAccess.validation';
import { emergencyVersion, findUserByEmail, preloginAnswer, verifySecret } from './accountKeys';
import { createSession, hashPassword, logAudit } from './auth';
import { lockUser } from './file';
import { sendEmergencyContactNotification, sendVaultAccessNotification } from '../lib/email';

const EMERGENCY_CONTACT_LIMITS = { FREE: 1, PRO: 5 } as const;

function toBase64Sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64');
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

/** Version 1 only: checks the phrase itself. */
function verifyEmergencyPhrase(storedVerifier: string, providedPhrase: string): boolean {
  if (storedVerifier.startsWith('scrypt$')) {
    const parts = storedVerifier.split('$');
    if (parts.length !== 6) return false;

    const [, nRaw, rRaw, pRaw, saltHex, keyHex] = parts;
    const n = Number(nRaw);
    const r = Number(rRaw);
    const p = Number(pRaw);
    const salt = Buffer.from(saltHex, 'hex');
    const storedKey = Buffer.from(keyHex, 'hex');

    const derived = crypto.scryptSync(providedPhrase, salt, storedKey.length, {
      N: n,
      r,
      p,
    });
    return crypto.timingSafeEqual(storedKey, derived);
  }

  // Backward compatibility for existing users:
  // legacy storage kept the raw SHA-256(base64) hash and old clients sent the hash directly.
  const providedHash = toBase64Sha256(providedPhrase);
  const legacyMatchesRawHashInput = timingSafeEqualUtf8(providedPhrase, storedVerifier);
  const matchesHashedPhrase = timingSafeEqualUtf8(storedVerifier, providedHash);
  const matchesLegacyRaw = legacyMatchesRawHashInput && timingSafeEqualUtf8(storedVerifier, providedPhrase);

  return matchesHashedPhrase || matchesLegacyRaw;
}

// ============================================================================
// SETUP EMERGENCY ACCESS
// ============================================================================

/**
 * Save a new emergency key, together with the keys of all documents encrypted
 * with it. Returns false if the documents changed in the meantime: a document
 * left out would be closed to contacts without anyone noticing.
 */
export async function setupEmergencyAccess(
  userId: string,
  data: SetupEmergencyAccess,
  context: { ipAddress?: string; userAgent?: string }
): Promise<boolean> {
  const { keys, emergencyKeyEncrypted, fileKeys, skippedFileIds } = data;
  const emergencyLoginKeyHash = await hashPassword(keys.loginKey);

  const saved = await prisma.$transaction(async (tx) => {
    await lockUser(tx, userId); // No uploads until we are done
    const files = await tx.file.findMany({ where: { userId, deletedAt: null }, select: { id: true } });
    const expected = files.map((f) => f.id).sort();
    const received = [...fileKeys.map((f) => f.fileId), ...skippedFileIds].sort();
    if (expected.length !== received.length || expected.some((id, i) => id !== received[i])) return false;

    await tx.user.update({
      where: { id: userId },
      data: {
        emergencyKeyEncrypted,
        emergencyKeySalt: keys.loginSalt,
        emergencyKdfIterations: keys.kdfIterations,
        emergencyLoginKeyHash,
        emergencyWrappedKey: keys.wrappedKey,
        emergencyWrappedKeyIv: keys.wrappedKeyIv,
        emergencyPhraseHash: null, // Ends version 1
      },
    });
    for (const { fileId, ...copies } of fileKeys) {
      await tx.file.update({ where: { id: fileId }, data: copies });
    }
    // Copies made with an earlier emergency key can't be opened anymore
    await tx.file.updateMany({
      where: { id: { in: skippedFileIds } },
      data: { emergencyEncryptedKey: null, emergencyIV: null },
    });
    // The old phrase stops working right away
    await tx.session.deleteMany({ where: { userId, sessionType: 'EMERGENCY_CONTACT' } });
    return true;
  });
  if (!saved) return false;

  await logAudit({
    userId,
    action: 'EMERGENCY_ACCESS_SETUP',
    resourceType: 'user',
    resourceId: userId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { documents: fileKeys.length, skipped: skippedFileIds.length },
  });
  return true;
}

// ============================================================================
// SIGN IN WITH AN UNLOCK PHRASE
// ============================================================================

/**
 * Find the vault a contact means. Someone can have an older account stored as
 * typed next to a normalised one, so take the one with emergency access, and
 * the exact address first.
 */
async function findVaultOwner(ownerEmail: string): Promise<User | null> {
  const exact = await prisma.user.findUnique({ where: { email: ownerEmail.trim().toLowerCase() } });
  if (exact && emergencyVersion(exact)) return exact;
  const other = await findUserByEmail(ownerEmail);
  return other && emergencyVersion(other) ? other : null;
}

export async function emergencyPrelogin(ownerEmail: string) {
  const user = await findVaultOwner(ownerEmail);
  const version = user && emergencyVersion(user);
  if (version === 1) return { authVersion: 1 };
  return version === 2
    ? preloginAnswer('emergency', ownerEmail, user?.emergencyKeySalt, user?.emergencyKdfIterations)
    : preloginAnswer('emergency', ownerEmail);
}

export async function validateEmergencyPhrase(
  ownerEmail: string,
  secret: { loginKey?: string; emergencyPhrase?: string },
  req: { ip?: string; headers: Record<string, string | string[] | undefined> }
) {
  const user = await findVaultOwner(ownerEmail);
  const version = user && emergencyVersion(user);
  if (version === 2 && !secret.loginKey) return 'PAGE_OUT_OF_DATE' as const;

  const valid = version === 1
    ? !!secret.emergencyPhrase && verifyEmergencyPhrase(user!.emergencyPhraseHash!, secret.emergencyPhrase)
    : await verifySecret(secret.loginKey ?? '', version === 2 ? user!.emergencyLoginKeyHash : null);
  if (!user || !valid) return null;

  // Create emergency session
  const { accessToken } = await createSession(user.id, 'EMERGENCY_CONTACT', req);

  await logAudit({
    userId: user.id,
    action: 'EMERGENCY_PHRASE_VALIDATED',
    resourceType: 'user',
    resourceId: user.id,
    sessionType: 'EMERGENCY_CONTACT',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string | undefined,
  });

  // Also log as EMERGENCY_ACCESS_USED
  await logAudit({
    userId: user.id,
    action: 'EMERGENCY_ACCESS_USED',
    resourceType: 'user',
    resourceId: user.id,
    sessionType: 'EMERGENCY_CONTACT',
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string | undefined,
  });

  // Notify vault owner that their vault was accessed (fire-and-forget)
  sendVaultAccessNotification({
    ownerEmail: user.email,
    accessIp: req.ip,
    accessDate: new Date(),
  }).catch((err) => console.error('[email] Vault access notification failed:', err));

  return version === 1
    ? { accessToken, userId: user.id, emergencyKeySalt: user.emergencyKeySalt }
    : { accessToken, userId: user.id, wrappedKey: user.emergencyWrappedKey, wrappedKeyIv: user.emergencyWrappedKeyIv };
}

// ============================================================================
// EMERGENCY CONTACT CRUD
// ============================================================================

export async function addEmergencyContact(
  userId: string,
  tier: string,
  data: { name: string; relationship: string; email?: string; phone?: string; notes?: string },
  context: { ipAddress?: string; userAgent?: string }
) {
  // Enforce tier limits
  const maxContacts = tier === 'PRO' ? EMERGENCY_CONTACT_LIMITS.PRO : EMERGENCY_CONTACT_LIMITS.FREE;
  const currentCount = await prisma.emergencyContact.count({ where: { userId } });

  if (currentCount >= maxContacts) {
    return {
      error: true as const,
      code: 'CONTACT_LIMIT_REACHED',
      message: `Emergency contact limit reached (${maxContacts}). ${tier === 'FREE' ? 'Upgrade to Pro for up to 5 contacts.' : ''}`,
    };
  }

  const contact = await prisma.emergencyContact.create({
    data: {
      userId,
      name: data.name,
      relationship: data.relationship,
      email: data.email ?? null,
      phone: data.phone ?? null,
      notes: data.notes ?? null,
    },
  });

  await logAudit({
    userId,
    action: 'EMERGENCY_ACCESS_SETUP',
    resourceType: 'emergency_contact',
    resourceId: contact.id,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { action: 'contact_added', name: data.name },
  });

  // Send notification email to the contact (fire-and-forget)
  if (data.email) {
    const owner = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    sendEmergencyContactNotification({
      contactEmail: data.email,
      contactName: data.name,
      ownerName: owner?.email ?? 'Someone',
    }).catch((err) => console.error('[email] Emergency contact notification failed:', err));
  }

  return { error: false as const, contact };
}

export async function listEmergencyContacts(userId: string) {
  return prisma.emergencyContact.findMany({
    where: { userId },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      name: true,
      relationship: true,
      email: true,
      phone: true,
      notes: true,
      lastAccessedAt: true,
      accessCount: true,
      createdAt: true,
      updatedAt: true,
    },
  });
}

export async function updateEmergencyContact(
  contactId: string,
  userId: string,
  data: { name?: string; relationship?: string; email?: string | null; phone?: string | null; notes?: string | null },
  context: { ipAddress?: string; userAgent?: string }
) {
  // Verify ownership
  const contact = await prisma.emergencyContact.findFirst({
    where: { id: contactId, userId },
  });

  if (!contact) return null;

  const updated = await prisma.emergencyContact.update({
    where: { id: contactId },
    data,
    select: {
      id: true,
      name: true,
      relationship: true,
      email: true,
      phone: true,
      notes: true,
      lastAccessedAt: true,
      accessCount: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  await logAudit({
    userId,
    action: 'EMERGENCY_ACCESS_SETUP',
    resourceType: 'emergency_contact',
    resourceId: contactId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { action: 'contact_updated', updatedFields: Object.keys(data) },
  });

  return updated;
}

export async function deleteEmergencyContact(
  contactId: string,
  userId: string,
  context: { ipAddress?: string; userAgent?: string }
) {
  // Verify ownership
  const contact = await prisma.emergencyContact.findFirst({
    where: { id: contactId, userId },
  });

  if (!contact) return null;

  await prisma.emergencyContact.delete({ where: { id: contactId } });

  await logAudit({
    userId,
    action: 'EMERGENCY_ACCESS_SETUP',
    resourceType: 'emergency_contact',
    resourceId: contactId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { action: 'contact_deleted', name: contact.name },
  });

  return { id: contactId, deleted: true };
}

export async function logEmergencyAccess(
  contactId: string,
  userId: string,
  context: { ipAddress?: string; userAgent?: string }
) {
  await prisma.emergencyContact.update({
    where: { id: contactId },
    data: {
      lastAccessedAt: new Date(),
      accessCount: { increment: 1 },
    },
  });

  await logAudit({
    userId,
    action: 'EMERGENCY_ACCESS_USED',
    resourceType: 'emergency_contact',
    resourceId: contactId,
    sessionType: 'EMERGENCY_CONTACT',
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  });
}
