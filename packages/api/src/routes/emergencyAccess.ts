import { Router, Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import rateLimit from 'express-rate-limit';
import { preloginLimiter } from '../middleware/rateLimit';
import { authenticate, noStore, requireHumanOwner, requireOwner } from '../middleware/auth';
import { PAGE_OUT_OF_DATE } from '../services/accountKeys';
import { validate } from '../middleware/validation';
import {
  setupEmergencyAccessSchema,
  emergencyPreloginSchema,
  validateEmergencyPhraseSchema,
  createContactSchema,
  updateContactSchema,
} from './emergencyAccess.validation';
import {
  setupEmergencyAccess,
  emergencyPrelogin,
  emergencyVersion,
  validateEmergencyPhrase,
  addEmergencyContact,
  listEmergencyContacts,
  updateEmergencyContact,
  deleteEmergencyContact,
} from '../services/emergencyAccess';

const router = Router();
router.use(noStore);

// Rate limiter for emergency phrase validation: 3 attempts per 15 minutes per IP
const emergencyValidateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Too many attempts. Please try again in 15 minutes.',
    },
  },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

// ============================================================================
// GET /emergency-access/status — Check if emergency access is set up
// ============================================================================
router.get('/status', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    const user = await (await import('../lib/prisma')).prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        emergencyPhraseHash: true,
        emergencyKeyEncrypted: true,
        emergencyLoginKeyHash: true,
        emergencyKeySalt: true,
        updatedAt: true,
        _count: { select: { emergencyContacts: true } },
      },
    });

    if (!user) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' } });
      return;
    }

    const version = emergencyVersion(user);
    res.json({
      isSetUp: version !== null,
      version,
      contactCount: user._count.emergencyContacts,
      setupAt: version ? user.updatedAt.toISOString() : null,
      // Lets the owner check that a phrase is the one their contacts already have
      ...(version === 1 && req.user!.sessionType === 'OWNER' ? { emergencyKeySalt: user.emergencyKeySalt } : {}),
    });
  } catch (err) {
    logger.error('Failed to get emergency access status:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to get emergency access status' },
    });
  }
});

// ============================================================================
// POST /emergency-access/setup — Owner sets up emergency access
// ============================================================================
router.post('/setup', authenticate, requireHumanOwner, async (req: Request, res: Response, next: NextFunction) => {
  if (req.body?.emergencyPhrase !== undefined) {
    res.status(400).json(PAGE_OUT_OF_DATE);
    return;
  }
  next();
}, validate(setupEmergencyAccessSchema), async (req: Request, res: Response) => {
  try {
    const user = await (await import('../lib/prisma')).prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { emailVerified: true },
    });

    if (!user?.emailVerified) {
      res.status(403).json({
        error: {
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email address to enable emergency access setup.',
        },
      });
      return;
    }

    const saved = await setupEmergencyAccess(
      req.user!.userId,
      req.body,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] }
    );
    if (!saved) {
      res.status(409).json({
        error: { code: 'DOCUMENTS_CHANGED', message: 'Your documents changed while we were working. Please try again.' },
      });
      return;
    }
    res.json({ success: true });
  } catch (err) {
    logger.error('Emergency access setup failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Emergency access setup failed' },
    });
  }
});

// ============================================================================
// POST /emergency-access/prelogin — PUBLIC: What the browser needs to derive its login key
// ============================================================================
router.post('/prelogin', preloginLimiter, validate(emergencyPreloginSchema), async (req: Request, res: Response) => {
  try {
    res.json(await emergencyPrelogin((req.body as { ownerEmail: string }).ownerEmail));
  } catch (err) {
    logger.error('Emergency prelogin failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Emergency access validation failed' },
    });
  }
});

// ============================================================================
// POST /emergency-access/validate — PUBLIC: Sign in with the unlock phrase
// ============================================================================
router.post('/validate', emergencyValidateLimiter, validate(validateEmergencyPhraseSchema), async (req: Request, res: Response) => {
  try {
    const { ownerEmail, ...secret } = req.body as { ownerEmail: string; loginKey?: string; emergencyPhrase?: string };

    const result = await validateEmergencyPhrase(ownerEmail, secret, req);

    if (result === 'PAGE_OUT_OF_DATE') {
      res.status(400).json(PAGE_OUT_OF_DATE);
      return;
    }

    if (!result) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid emergency phrase' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Emergency access validation failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Emergency access validation failed' },
    });
  }
});

// ============================================================================
// GET /emergency-access/contacts — List contacts
// ============================================================================
router.get('/contacts', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    const contacts = await listEmergencyContacts(req.user!.userId);
    res.json({ contacts });
  } catch (err) {
    logger.error('Failed to list emergency contacts:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to list emergency contacts' },
    });
  }
});

// ============================================================================
// POST /emergency-access/contacts — Add contact
// ============================================================================
router.post('/contacts', authenticate, requireOwner, validate(createContactSchema), async (req: Request, res: Response) => {
  try {
    const user = await (await import('../lib/prisma')).prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { emailVerified: true },
    });

    if (!user?.emailVerified) {
      res.status(403).json({
        error: {
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email address before adding emergency contacts.',
        },
      });
      return;
    }

    const result = await addEmergencyContact(
      req.user!.userId,
      req.user!.tier,
      req.body,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] }
    );

    if (result.error) {
      res.status(403).json({
        error: { code: result.code, message: result.message },
      });
      return;
    }

    res.status(201).json(result.contact);
  } catch (err) {
    logger.error('Failed to add emergency contact:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to add emergency contact' },
    });
  }
});

// ============================================================================
// PATCH /emergency-access/contacts/:id — Update contact
// ============================================================================
router.patch('/contacts/:id', authenticate, requireOwner, validate(updateContactSchema), async (req: Request, res: Response) => {
  try {
    const result = await updateEmergencyContact(
      req.params.id,
      req.user!.userId,
      req.body,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] }
    );

    if (!result) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'Emergency contact not found' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Failed to update emergency contact:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to update emergency contact' },
    });
  }
});

// ============================================================================
// DELETE /emergency-access/contacts/:id — Delete contact
// ============================================================================
router.delete('/contacts/:id', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    const result = await deleteEmergencyContact(
      req.params.id,
      req.user!.userId,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] }
    );

    if (!result) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'Emergency contact not found' },
      });
      return;
    }

    res.json(result);
  } catch (err) {
    logger.error('Failed to delete emergency contact:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to delete emergency contact' },
    });
  }
});

export default router;
