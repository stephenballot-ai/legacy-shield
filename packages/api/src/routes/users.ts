import { Router, Request, Response } from 'express';
import { authenticate, noStore, requireHumanOwner, requireOwner } from '../middleware/auth';
import { emailSchema } from '../middleware/validation';
import { normalizeEmail } from '../lib/emailHygiene';
import { logAudit, invalidateAllUserSessions } from '../services/auth';
import { findUserByEmail, ownerSecretSchema, verifyOwner } from '../services/accountKeys';
import { getSubscriptionStatus } from '../services/stripe';
import { prisma } from '../lib/prisma';
import { logger } from '../utils/logger';
import { DOCUMENT_LIMITS, EMERGENCY_CONTACT_LIMITS } from '@legacy-shield/shared';

const router = Router();
router.use(noStore);

// GET /users/me
router.get('/me', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    // For pages loaded before version 2. The current pages use GET /auth/keys.
    const legacyKeys = req.user!.sessionType === 'OWNER';
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: {
        id: true,
        email: true,
        tier: true,
        emailVerified: true,
        twoFactorEnabled: true,
        referralCode: true,
        referralBonus: true,
        keyDerivationSalt: legacyKeys,
        emergencyKeyEncrypted: legacyKeys,
        emergencyKeySalt: legacyKeys,
        createdAt: true,
        lastLoginAt: true,
        foundingMember: true,
        _count: { select: { files: { where: { deletedAt: null } }, emergencyContacts: true } },
      },
    });
    if (!user) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' } });
      return;
    }

    const subscription = await getSubscriptionStatus(req.user!.userId);
    const tier = user.tier as 'FREE' | 'PRO';
    const baseLimit = DOCUMENT_LIMITS[`${tier}_TIER`];
    const docLimit = tier === 'PRO' ? baseLimit : baseLimit + (user.referralBonus ?? 0);

    res.json({
      ...user,
      documentCount: user._count.files,
      emergencyContactCount: user._count.emergencyContacts,
      documentLimit: docLimit,
      emergencyContactLimit: EMERGENCY_CONTACT_LIMITS[`${tier}_TIER`],
      subscription,
    });
  } catch (err) {
    logger.error('Failed to get user profile:', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to get user profile' } });
  }
});

// GET /users/referrals
router.get('/referrals', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      select: { referralCode: true, referralBonus: true },
    });
    if (!user) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' } });
      return;
    }

    const referralCount = await prisma.user.count({ where: { referredBy: req.user!.userId } });

    res.json({
      referralCode: user.referralCode,
      referralLink: `${process.env.FRONTEND_URL || 'https://legacyshield.eu'}/r/${user.referralCode}`,
      referralCount,
      bonusDocs: user.referralBonus,
    });
  } catch (err) {
    logger.error('Failed to get referral info:', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to get referral info' } });
  }
});

// PATCH /users/me
router.patch('/me', authenticate, requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const parsed = emailSchema.safeParse((req.body as { email?: string }).email);
    if (!parsed.success) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Enter a valid email address' } });
      return;
    }

    // Sign-in looks for the normalised form
    const email = normalizeEmail(parsed.data);
    const existing = await findUserByEmail(parsed.data);
    if (existing && existing.id !== req.user!.userId) {
      res.status(409).json({ error: { code: 'RESOURCE_ALREADY_EXISTS', message: 'Email already in use' } });
      return;
    }

    if (existing?.email === email) {
      const { id, tier, emailVerified, twoFactorEnabled } = existing;
      res.json({ id, email, tier, emailVerified, twoFactorEnabled });
      return;
    }

    const user = await prisma.user.update({
      where: { id: req.user!.userId },
      // A link sent to the old address must not verify the new one
      data: { email, emailVerified: false, emailVerificationToken: null, emailVerificationExpires: null },
      select: { id: true, email: true, tier: true, emailVerified: true, twoFactorEnabled: true },
    });

    await logAudit({
      userId: req.user!.userId,
      action: 'EMAIL_CHANGED',
      resourceType: 'user',
      resourceId: req.user!.userId,
      sessionType: req.user!.sessionType,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json(user);
  } catch (err) {
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to update profile' } });
  }
});

// DELETE /users/me
router.delete('/me', authenticate, requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const { confirmation } = req.body as { confirmation: string };
    const secret = ownerSecretSchema.safeParse(req.body);

    if (confirmation !== 'DELETE MY ACCOUNT') {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Please type "DELETE MY ACCOUNT" to confirm' },
      });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
    if (!user) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' } });
      return;
    }

    if (!secret.success || !(await verifyOwner(user, secret.data))) {
      res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect password' } });
      return;
    }

    await logAudit({
      userId: user.id,
      action: 'ACCOUNT_DELETED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    await invalidateAllUserSessions(user.id);
    await prisma.user.delete({ where: { id: user.id } });

    res.clearCookie('refreshToken');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to delete account' } });
  }
});

// POST /users/intent/upgrade
router.post('/intent/upgrade', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    await prisma.user.update({
      where: { id: req.user!.userId },
      data: { upgradeIntentCount: { increment: 1 } },
    });
    res.json({ success: true });
  } catch (err) {
    logger.error('Failed to track upgrade intent:', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to track intent' } });
  }
});

export default router;
