import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger';
import { authenticate, noStore, requireHumanOwner, requireOwner } from '../middleware/auth';
import { PAGE_OUT_OF_DATE, emergencyVersion } from '../services/accountKeys';
import { validate } from '../middleware/validation';
import { uploadFileSchema, updateFileSchema, listFilesQuerySchema } from './files.validation';
import { FILE_SIZE_LIMITS } from '@legacy-shield/shared';
import {
  uploadFile,
  listFiles,
  getFile,
  updateFile,
  deleteFile,
  listFileKeys,
  StaleKeysError,
  TierLimitError,
} from '../services/file';
import { uploadObjectStream, downloadObjectStream, getStorageKey } from '../lib/s3';
import { getMemoryNudge } from '../lib/agentOnboarding';

const router = Router();
const FILE_SIZE_EXCEEDED_ERROR = {
  error: { code: 'FILE_SIZE_LIMIT_EXCEEDED', message: 'File exceeds allowed size for your tier' },
} as const;

// All routes require authentication
router.use(authenticate);

// ============================================================================
// GET /files — List files (OWNER + EMERGENCY_CONTACT)
// ============================================================================
router.get('/', async (req: Request, res: Response) => {
  try {
    const queryResult = listFilesQuerySchema.safeParse(req.query);
    if (!queryResult.success) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: queryResult.error.issues[0].message,
        },
      });
      return;
    }

    const result = await listFiles({
      userId: req.user!.userId,
      ...queryResult.data,
      // Emergency contacts see all files (they've validated the unlock phrase)
    });

    const nudge = await getMemoryNudge(req);
    res.json({ ...result, ...nudge });
  } catch (err) {
    logger.error('Failed to list files:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to list files' },
    });
  }
});

// ============================================================================
// POST /files/upload — Create file record + presigned URL (OWNER only)
// ============================================================================
router.post('/upload', requireOwner, validate(uploadFileSchema), async (req: Request, res: Response) => {
  try {
    const result = await uploadFile({
      userId: req.user!.userId,
      tier: req.user!.tier,
      ...req.body,
      sessionType: req.user!.sessionType,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Return shape the frontend expects: { fileId, uploadUrl }
    const nudge = await getMemoryNudge(req);
    res.status(201).json({
      fileId: result.file.id,
      uploadUrl: `/api/v1/files/${result.file.id}/blob`, // Mask internal MinIO URL
      ...(result.referralTriggered ? { referralTriggered: true, referralCode: result.referralCode } : {}),
      ...nudge,
    });
  } catch (err) {
    if (err instanceof TierLimitError) {
      res.status(403).json({
        error: { code: err.code, message: err.message },
      });
      return;
    }
    if (err instanceof StaleKeysError) {
      if (err.code === 'PAGE_OUT_OF_DATE') {
        res.status(400).json(PAGE_OUT_OF_DATE);
      } else {
        res.status(409).json({
          error: {
            code: err.code,
            message: 'Emergency access was changed on another tab or device. Reload this page, unlock your vault and upload again.',
          },
        });
      }
      return;
    }
    logger.error('File upload failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Upload failed' },
    });
  }
});

// ============================================================================
// PUT /files/:id/blob — Proxy upload encrypted blob to S3 (OWNER only)
// ============================================================================
router.put('/:id/blob', requireOwner, async (req: Request, res: Response) => {
  try {
    // Verify file belongs to user
    const file = await getFile(req.params.id, req.user!.userId, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      sessionType: req.user!.sessionType,
    });
    if (!file) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' } });
      return;
    }

    const maxSize = req.user!.tier === 'PRO' ? FILE_SIZE_LIMITS.PRO_TIER : FILE_SIZE_LIMITS.FREE_TIER;
    const contentLength = Number(req.headers['content-length'] ?? 0);
    if (contentLength && contentLength > maxSize) {
      res.status(413).json(FILE_SIZE_EXCEEDED_ERROR);
      return;
    }

    const storageKey = getStorageKey(req.user!.userId, req.params.id);
    await uploadObjectStream(storageKey, req, 'application/octet-stream', maxSize, contentLength || undefined);
    res.json({ success: true });
  } catch (err) {
    if ((err as Error).message === 'FILE_SIZE_LIMIT_EXCEEDED') {
      res.status(413).json(FILE_SIZE_EXCEEDED_ERROR);
      return;
    }
    logger.error('File blob upload failed:', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Upload failed' } });
  }
});

// ============================================================================
// GET /files/:id/blob — Proxy download encrypted blob from S3
// ============================================================================
router.get('/:id/blob', async (req: Request, res: Response) => {
  try {
    const file = await getFile(req.params.id, req.user!.userId, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      sessionType: req.user!.sessionType,
    });
    if (!file) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' } });
      return;
    }

    const storageKey = getStorageKey(req.user!.userId, req.params.id);
    const { body, contentType, contentLength } = await downloadObjectStream(storageKey);
    res.setHeader('Content-Type', contentType || 'application/octet-stream');
    if (typeof contentLength === 'number') {
      res.setHeader('Content-Length', contentLength);
    }

    body.on('error', (streamErr) => {
      logger.error('S3 blob stream failed:', streamErr);
      if (!res.headersSent) {
        res.status(500).json({
          error: {
            code: 'STORAGE_STREAM_FAILED',
            message: 'Download failed',
            detail: describeStorageError(streamErr),
          },
        });
      } else {
        res.destroy(streamErr as Error);
      }
    });
    body.pipe(res);
  } catch (err) {
    logger.error('File blob download failed:', err);
    res.status(500).json({
      error: {
        code: 'STORAGE_DOWNLOAD_FAILED',
        message: 'Download failed',
        detail: describeStorageError(err),
      },
    });
  }
});

// AWS-SDK errors carry the S3 error code on `name` (e.g. 'NoSuchKey',
// 'AccessDenied', 'NoSuchBucket'). Surface that plus the bucket so we can
// diagnose without server access — never include credentials or the full key.
function describeStorageError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
    const code = e.name || e.Code || 'Error';
    const status = e.$metadata?.httpStatusCode;
    const msg = (e.message || '').slice(0, 140);
    return `${code}${status ? ' ' + status : ''}${msg ? ': ' + msg : ''}`;
  }
  return 'Unknown';
}

// ============================================================================
// GET /files/keys — The encrypted key of every document, for setting up emergency access
// ============================================================================
router.get('/keys', requireHumanOwner, noStore, async (req: Request, res: Response) => {
  try {
    res.json({ files: await listFileKeys(req.user!.userId) });
  } catch (err) {
    logger.error('Failed to list file keys:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to list file keys' },
    });
  }
});

// ============================================================================
// GET /files/:id — Get file details + download URL (OWNER + EMERGENCY_CONTACT)
// ============================================================================
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const result = await getFile(req.params.id, req.user!.userId, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      sessionType: req.user!.sessionType,
    });

    if (!result) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Failed to get file details:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to get file' },
    });
  }
});

// ============================================================================
// PATCH /files/:id — Update file metadata (OWNER only)
// ============================================================================
router.patch('/:id', requireOwner, validate(updateFileSchema), async (req: Request, res: Response) => {
  try {
    // Transform expiresAt string to Date if present
    const data = { ...req.body };
    if (data.expiresAt !== undefined && data.expiresAt !== null) {
      data.expiresAt = new Date(data.expiresAt);
    }

    const result = await updateFile(req.params.id, req.user!.userId, data, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      sessionType: req.user!.sessionType,
    });

    if (!result) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Failed to update file:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to update file' },
    });
  }
});

// ============================================================================
// PATCH /files/:id/emergency-key — Only for pages from before version 2, halfway through a setup
// ============================================================================
router.patch('/:id/emergency-key', requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const { emergencyEncryptedKey, emergencyIV } = req.body as { emergencyEncryptedKey: string; emergencyIV: string };
    if (!emergencyEncryptedKey || !emergencyIV) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'emergencyEncryptedKey and emergencyIV are required' },
      });
      return;
    }

    const { prisma } = await import('../lib/prisma');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.userId } });
    if (emergencyVersion(user) === 2) {
      res.status(400).json(PAGE_OUT_OF_DATE);
      return;
    }

    const file = await prisma.file.findFirst({
      where: { id: req.params.id, userId: req.user!.userId, deletedAt: null },
    });

    if (!file) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' } });
      return;
    }

    await prisma.file.update({
      where: { id: req.params.id },
      data: { emergencyEncryptedKey, emergencyIV },
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('Failed to update emergency key:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to update emergency key' },
    });
  }
});

// ============================================================================
// DELETE /files/:id — Soft delete file (OWNER only)
// ============================================================================
router.delete('/:id', requireOwner, async (req: Request, res: Response) => {
  try {
    const hard = req.query.hard === 'true';
    const result = await deleteFile(req.params.id, req.user!.userId, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      sessionType: req.user!.sessionType,
      hard,
    });

    if (!result) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'File not found' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Failed to delete file:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to delete file' },
    });
  }
});

export default router;
