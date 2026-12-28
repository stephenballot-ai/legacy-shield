import { prisma } from '../lib/prisma';
import {
  getStorageKey,
  getBucket,
  generatePresignedUploadUrl,
  deleteObject,
} from '../lib/s3';
import { emergencyVersion } from './accountKeys';
import { logAudit } from './auth';
import { DOCUMENT_LIMITS, FILE_SIZE_LIMITS, REFERRAL_BONUS_DOCS, MAX_FREE_DOCS } from '@legacy-shield/shared';
import type { FileCategory, Prisma, SessionType } from '@prisma/client';

// ============================================================================
// TYPES
// ============================================================================

interface UploadFileParams {
  userId: string;
  tier: string;
  filename: string;
  mimeType: string;
  fileSizeBytes: number;
  category?: FileCategory | null;
  tags?: string[];
  isEmergencyPriority?: boolean;
  ownerEncryptedKey: string;
  ownerIV: string;
  emergencyEncryptedKey?: string | null;
  emergencyIV?: string | null;
  iv: string;
  authTag: string;
  /** For owners: the emergencyKeyEncrypted that emergencyEncryptedKey was made with */
  emergencyKeyRef?: string | null;
  sessionType: SessionType;
  ipAddress?: string;
  userAgent?: string;
}

interface ListFilesParams {
  userId: string;
  category?: FileCategory;
  tag?: string;
  search?: string;
  favorites?: boolean;
  emergencyOnly?: boolean;
  limit?: number;
  offset?: number;
}

interface UpdateFileParams {
  filename?: string;
  category?: FileCategory | null;
  tags?: string[];
  isFavorite?: boolean;
  isEmergencyPriority?: boolean;
  expiresAt?: Date | null;
}

// ============================================================================
// FILE STATS
// ============================================================================

export async function getFileStats(userId: string): Promise<{ count: number }> {
  const count = await prisma.file.count({
    where: { userId, deletedAt: null },
  });
  return { count };
}

// ============================================================================
// FILE KEYS
// ============================================================================

export async function listFileKeys(userId: string) {
  return prisma.file.findMany({
    where: { userId, deletedAt: null },
    select: {
      id: true,
      filename: true,
      ownerEncryptedKey: true,
      ownerIV: true,
      emergencyEncryptedKey: true,
      emergencyIV: true,
    },
  });
}

/** Let nobody else change this account or its documents until the transaction ends. */
export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

/**
 * A tab that unlocked before emergency access changed would upload documents that
 * contacts can't open. A page from before version 2 might even have the wrong
 * master key. Refuse both.
 */
async function checkEmergencyKeyRef(tx: Prisma.TransactionClient, userId: string, ref: string | null | undefined) {
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  if (ref === undefined) {
    if (user.authVersion === 2 || emergencyVersion(user) === 2) throw new StaleKeysError('PAGE_OUT_OF_DATE');
  } else if (ref !== user.emergencyKeyEncrypted) {
    throw new StaleKeysError('KEYS_CHANGED');
  }
}

export class StaleKeysError extends Error {
  constructor(public code: 'PAGE_OUT_OF_DATE' | 'KEYS_CHANGED') {
    super(code);
  }
}

// ============================================================================
// UPLOAD FILE
// ============================================================================

export async function uploadFile(params: UploadFileParams) {
  const {
    userId, tier, filename, mimeType, fileSizeBytes,
    category, tags, ownerEncryptedKey, ownerIV, emergencyEncryptedKey, emergencyIV,
    iv, authTag, emergencyKeyRef, sessionType, ipAddress, userAgent,
  } = params;

  // Enforce tier limits - document count
  const uploader = await prisma.user.findUnique({ where: { id: userId }, select: { referralBonus: true, referredBy: true } });
  const baseMax = tier === 'PRO' ? DOCUMENT_LIMITS.PRO_TIER : DOCUMENT_LIMITS.FREE_TIER;
  const maxDocs = tier === 'PRO' ? baseMax : baseMax + (uploader?.referralBonus ?? 0);
  const { count } = await getFileStats(userId);
  if (count >= maxDocs) {
    throw new TierLimitError(
      `Document limit reached (${maxDocs}). Upgrade to store more files.`,
      'DOCUMENT_LIMIT_REACHED'
    );
  }

  // Enforce tier limits - file size
  const maxSize = tier === 'PRO' ? FILE_SIZE_LIMITS.PRO_TIER : FILE_SIZE_LIMITS.FREE_TIER;
  if (fileSizeBytes > maxSize) {
    throw new TierLimitError(
      `File exceeds size limit (${Math.round(maxSize / 1024 / 1024)}MB). Upgrade for larger files.`,
      'FILE_SIZE_LIMIT_EXCEEDED'
    );
  }

  // Create DB record
  const file = await prisma.$transaction(async (tx) => {
    await lockUser(tx, userId); // Emergency access can't change between the check and the save
    if (sessionType === 'OWNER') await checkEmergencyKeyRef(tx, userId, emergencyKeyRef);
    const created = await tx.file.create({
      data: {
        userId,
        filename,
        mimeType,
        fileSizeBytes,
        storageKey: '', // will update after generating key
        storageBucket: getBucket(),
        ownerEncryptedKey,
        ownerIV: ownerIV ?? null,
        emergencyEncryptedKey: emergencyEncryptedKey ?? null,
        emergencyIV: emergencyIV ?? null,
        iv,
        authTag,
        category: category ?? null,
        tags: tags ?? [],
      },
    });
    // Set storage key using file ID
    return tx.file.update({
      where: { id: created.id },
      data: { storageKey: getStorageKey(userId, created.id) },
    });
  });

  // Generate presigned upload URL
  const uploadUrl = await generatePresignedUploadUrl(file.storageKey, mimeType);

  // Audit log
  await logAudit({
    userId,
    action: 'FILE_UPLOAD',
    resourceType: 'file',
    resourceId: file.id,
    sessionType,
    ipAddress,
    userAgent,
    metadata: { filename, mimeType, fileSizeBytes, category },
  });

  // Reward referrer on first upload by referred user
  let referralTriggered = false;
  if (count === 0 && uploader?.referredBy) {
    const referrer = await prisma.user.findUnique({
      where: { id: uploader.referredBy },
      select: { referralBonus: true },
    });
    if (referrer) {
      const maxBonus = MAX_FREE_DOCS - DOCUMENT_LIMITS.FREE_TIER;
      const newBonus = Math.min(referrer.referralBonus + REFERRAL_BONUS_DOCS, maxBonus);
      await prisma.user.update({
        where: { id: uploader.referredBy },
        data: { referralBonus: newBonus },
      });
      referralTriggered = true;
    }
  }

  // Get the uploader's own referral code for the toast CTA
  const uploaderProfile = referralTriggered
    ? await prisma.user.findUnique({ where: { id: userId }, select: { referralCode: true } })
    : null;

  return {
    file: {
      id: file.id,
      filename: file.filename,
      mimeType: file.mimeType,
      fileSizeBytes: file.fileSizeBytes,
      category: file.category,
      tags: file.tags,
      createdAt: file.createdAt,
    },
    uploadUrl,
    storageKey: file.storageKey,
    ...(referralTriggered ? { referralTriggered: true, referralCode: uploaderProfile?.referralCode } : {}),
  };
}

// ============================================================================
// LIST FILES
// ============================================================================

export async function listFiles(params: ListFilesParams) {
  const { userId, category, tag, search, favorites, emergencyOnly, limit = 50, offset = 0 } = params;

  const where: Record<string, unknown> = {
    userId,
    deletedAt: null,
  };

  if (category) where.category = category;
  if (tag) where.tags = { has: tag };
  if (favorites) where.isFavorite = true;
  if (emergencyOnly) where.isEmergencyPriority = true;
  if (search) where.filename = { contains: search, mode: 'insensitive' };

  const [files, total] = await Promise.all([
    prisma.file.findMany({
      where,
      select: {
        id: true,
        filename: true,
        fileSizeBytes: true,
        mimeType: true,
        category: true,
        tags: true,
        isFavorite: true,
        isEmergencyPriority: true,
        expiresAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 100),
      skip: offset,
    }),
    prisma.file.count({ where }),
  ]);

  return { files, total, limit, offset };
}

// ============================================================================
// GET FILE
// ============================================================================

export async function getFile(
  fileId: string,
  userId: string,
  context: { ipAddress?: string; userAgent?: string; sessionType: SessionType }
) {
  const file = await prisma.file.findFirst({
    where: { id: fileId, userId, deletedAt: null },
  });

  if (!file) return null;

  // downloadUrl removed — agents and frontend use the proxy route /files/:id/blob

  // Audit - VIEW
  await logAudit({
    userId,
    action: 'FILE_VIEW',
    resourceType: 'file',
    resourceId: file.id,
    sessionType: context.sessionType,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  });

  return {
    file: {
      id: file.id,
      filename: file.filename,
      fileSizeBytes: file.fileSizeBytes,
      mimeType: file.mimeType,
      category: file.category,
      tags: file.tags,
      isFavorite: file.isFavorite,
      isEmergencyPriority: file.isEmergencyPriority,
      expiresAt: file.expiresAt,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
    },
    downloadUrl: null, // Use GET /api/v1/files/:id/blob instead (MinIO is internal-only)
    downloadVia: `GET /api/v1/files/${file.id}/blob`,
    ownerEncryptedKey: file.ownerEncryptedKey,
    ownerIV: file.ownerIV,
    emergencyEncryptedKey: file.emergencyEncryptedKey,
    emergencyIV: file.emergencyIV,
    iv: file.iv,
    authTag: file.authTag,
  };
}

// ============================================================================
// UPDATE FILE
// ============================================================================

export async function updateFile(
  fileId: string,
  userId: string,
  data: UpdateFileParams,
  context: { ipAddress?: string; userAgent?: string; sessionType: SessionType }
) {
  const file = await prisma.file.findFirst({
    where: { id: fileId, userId, deletedAt: null },
  });

  if (!file) return null;

  const updated = await prisma.file.update({
    where: { id: fileId },
    data,
    select: {
      id: true,
      filename: true,
      fileSizeBytes: true,
      mimeType: true,
      category: true,
      tags: true,
      isFavorite: true,
      isEmergencyPriority: true,
      expiresAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  await logAudit({
    userId,
    action: 'FILE_UPDATE',
    resourceType: 'file',
    resourceId: fileId,
    sessionType: context.sessionType,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { updatedFields: Object.keys(data) },
  });

  return updated;
}

// ============================================================================
// DELETE FILE (soft delete, optional hard delete)
// ============================================================================

export async function deleteFile(
  fileId: string,
  userId: string,
  context: { ipAddress?: string; userAgent?: string; sessionType: SessionType; hard?: boolean }
) {
  const file = await prisma.file.findFirst({
    where: { id: fileId, userId, deletedAt: null },
  });

  if (!file) return null;

  if (context.hard) {
    // Hard delete: remove from S3 and DB
    await deleteObject(file.storageKey);
    await prisma.file.delete({ where: { id: fileId } });
  } else {
    // Soft delete
    await prisma.file.update({
      where: { id: fileId },
      data: { deletedAt: new Date() },
    });
  }

  await logAudit({
    userId,
    action: 'FILE_DELETE',
    resourceType: 'file',
    resourceId: fileId,
    sessionType: context.sessionType,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
    metadata: { hard: !!context.hard, filename: file.filename },
  });

  return { id: fileId, deleted: true };
}

// ============================================================================
// CUSTOM ERROR
// ============================================================================

export class TierLimitError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
    this.name = 'TierLimitError';
  }
}
