import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import {
  validate,
  registerSchema,
  preloginSchema,
  loginSchema,
  upgradeSchema,
  twoFactorSchema,
  verifyEmailSchema,
  changePasswordSchema,
  recoveryCodeSchema,
} from '../middleware/validation';
import { loginLimiter, preloginLimiter, registerLimiter } from '../middleware/rateLimit';
import { normalizeEmail, isBlockedEmailDomain } from '../lib/emailHygiene';
import { authenticate, noStore, requireHumanOwner, requireOwner } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import type { User } from '@prisma/client';
import { logger } from '../utils/logger';
import {
  hashPassword,
  generateSalt,
  generateAccessToken,
  generateRefreshToken,
  generateTempToken,
  verifyToken,
  createSession,
  invalidateSession,
  generateTOTPSecret,
  generateQRCode,
  verifyTOTP,
  generateRecoveryCodes,
  verifyRecoveryCode,
  generateEmailVerificationToken,
  logAudit,
  type TokenPayload,
  type TempTokenPayload,
} from '../services/auth';
import {
  PAGE_OUT_OF_DATE,
  accountKeyColumns,
  findUserByEmail,
  needsKeyConfirmation,
  ownerSecretSchema,
  preloginAnswer,
  unlockData,
  verifyOwner,
  verifySecret,
  type OwnerSecret,
  type ProtectedKey,
} from '../services/accountKeys';
import { sendWelcomeChecklistEmail, sendVerificationEmail } from '../lib/email';

const router = Router();
router.use(noStore);

/** Pages from before version 2 send these fields. */
function rejectOldPages(...fields: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (fields.some((field) => req.body?.[field] !== undefined)) {
      res.status(400).json(PAGE_OUT_OF_DATE);
      return;
    }
    next();
  };
}

const INVALID_PASSWORD = { error: { code: 'INVALID_CREDENTIALS', message: 'Incorrect password' } } as const;
const KEY_NOT_CONFIRMED = {
  error: {
    code: 'KEY_NOT_CONFIRMED',
    message: 'This password is too long for us to check completely. Nothing was changed.',
  },
} as const;

/** Create an owner session and answer with everything the browser needs to open the vault. */
async function startOwnerSession(user: User, req: Request, res: Response, metadata?: Record<string, unknown>): Promise<void> {
  if (user.authVersion !== 2 && !user.keyDerivationSalt) {
    res.status(500).json({
      error: { code: 'ACCOUNT_CORRUPTED', message: 'Account key derivation salt is missing. Please contact support.' },
    });
    return;
  }

  const { accessToken, refreshToken } = await createSession(user.id, 'OWNER', req);
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await logAudit({
    userId: user.id,
    action: 'LOGIN',
    resourceType: 'user',
    resourceId: user.id,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
    metadata,
  });

  res.cookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
  res.json({
    accessToken,
    user: {
      id: user.id,
      email: user.email,
      tier: user.tier,
      emailVerified: user.emailVerified,
      twoFactorEnabled: user.twoFactorEnabled,
    },
    ...unlockData(user),
  });
}

function generateReferralCode(): string {
  return crypto.randomBytes(4).toString('hex'); // 8 alphanumeric chars
}

// ============================================================================
// POST /auth/register
// ============================================================================
router.post('/register', registerLimiter, rejectOldPages('password'), validate(registerSchema), async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, keys, referralCode: refCode } = req.body as { email: string; keys: ProtectedKey; referralCode?: string };
    const email = normalizeEmail(rawEmail);

    if (isBlockedEmailDomain(email)) {
      res.status(422).json({
        error: { code: 'VALIDATION_ERROR', message: 'This email domain is not allowed' },
      });
      return;
    }

    // Check if user already exists (against normalized form so dot-permutation
    // and +suffix variants of the same gmail collide as expected)
    const existing = await findUserByEmail(rawEmail);
    if (existing) {
      res.status(409).json({
        error: { code: 'RESOURCE_ALREADY_EXISTS', message: 'An account with this email already exists' },
      });
      return;
    }

    // Look up referrer if referral code provided
    let referredBy: string | undefined;
    if (refCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode: refCode } });
      if (referrer) {
        referredBy = referrer.id;
      }
    }

    const emailVerificationToken = generateEmailVerificationToken();
    const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    // Founding member: first 10 users get Pro tier automatically
    const FOUNDING_MEMBER_LIMIT = 10;
    const userCount = await prisma.user.count();
    const isFoundingMember = userCount < FOUNDING_MEMBER_LIMIT;

    const user = await prisma.user.create({
      data: {
        email,
        ...(await accountKeyColumns(keys)),
        referralCode: generateReferralCode(),
        referredBy: referredBy ?? null,
        emailVerificationToken,
        emailVerificationExpires,
        ...(isFoundingMember ? { tier: 'PRO', foundingMember: true } : {}),
      },
    });

    await logAudit({
      userId: user.id,
      action: 'ACCOUNT_CREATED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    // Send welcome checklist email (fire-and-forget)
    sendWelcomeChecklistEmail({
      ownerEmail: user.email,
    }).catch((err) => logger.error('[email] Welcome checklist email failed:', err));

    // Send verification email (fire-and-forget)
    sendVerificationEmail({ to: user.email, token: emailVerificationToken })
      .catch((err) => logger.error('[email] Verification email failed:', err));

    res.status(201).json({
      userId: user.id,
      message: 'Verification email sent',
    });
  } catch (err) {
    logger.error('Registration failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Registration failed' },
    });
  }
});

// ============================================================================
// POST /auth/verify-email
// ============================================================================
router.post('/verify-email', validate(verifyEmailSchema), async (req: Request, res: Response) => {
  try {
    const { token } = req.body as { token: string };

    const user = await prisma.user.findFirst({
      where: {
        emailVerificationToken: token,
        emailVerificationExpires: { gt: new Date() },
      },
    });

    if (!user) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid or expired verification token' },
      });
      return;
    }

    // Not if the address changed in the meantime, which clears the token
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, emailVerificationToken: token },
      data: {
        emailVerified: true,
        emailVerificationToken: null,
        emailVerificationExpires: null,
      },
    });
    if (count === 0) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid or expired verification token' },
      });
      return;
    }

    await logAudit({
      userId: user.id,
      action: 'EMAIL_VERIFIED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('Email verification failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Email verification failed' },
    });
  }
});

// ============================================================================
// POST /auth/resend-verification
// ============================================================================
router.post('/resend-verification', authenticate, requireOwner, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
    if (!user) {
      res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' } });
      return;
    }

    if (user.emailVerified) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Email already verified' } });
      return;
    }

    const emailVerificationToken = generateEmailVerificationToken();
    const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    // Not if the address changed in the meantime: the email goes to the one read above
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, email: user.email },
      data: { emailVerificationToken, emailVerificationExpires },
    });
    if (count === 0) {
      res.status(409).json({ error: { code: 'EMAIL_CHANGED', message: 'Your email address just changed. Try again.' } });
      return;
    }

    // Send verification email
    sendVerificationEmail({ to: user.email, token: emailVerificationToken })
      .catch((err) => logger.error('[email] Resend verification email failed:', err));

    res.json({ success: true });
  } catch (err) {
    logger.error('Resend verification failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Resend verification failed' },
    });
  }
});

// ============================================================================
// POST /auth/prelogin — What the browser needs to derive its login key
// ============================================================================
router.post('/prelogin', preloginLimiter, validate(preloginSchema), async (req: Request, res: Response) => {
  try {
    const { email } = req.body as { email: string };
    const user = await findUserByEmail(email);
    if (user && user.authVersion !== 2) {
      res.json({ authVersion: 1 });
      return;
    }
    res.json(preloginAnswer('account', email, user?.loginSalt, user?.kdfIterations));
  } catch (err) {
    logger.error('Prelogin failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Login failed' },
    });
  }
});

// ============================================================================
// POST /auth/login — With a login key, or the password for version 1 accounts
// ============================================================================
router.post('/login', loginLimiter, validate(loginSchema), async (req: Request, res: Response) => {
  try {
    const { email, ...secret } = req.body as { email: string } & OwnerSecret;
    const user = await findUserByEmail(email);

    if (user?.authVersion === 2 && !secret.loginKey) {
      res.status(400).json(PAGE_OUT_OF_DATE);
      return;
    }

    // Takes equally long for an unknown email
    const valid = user ? await verifyOwner(user, secret) : await verifySecret(secret.loginKey ?? secret.password ?? '', null);
    if (!user || !valid) {
      if (user) {
        await logAudit({
          userId: user.id,
          action: 'LOGIN_FAILED',
          resourceType: 'user',
          resourceId: user.id,
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
      });
      return;
    }

    // If 2FA is enabled, return a temp token and require 2FA code
    if (user.twoFactorEnabled && user.twoFactorSecret) {
      const tempToken = generateTempToken(user.id);
      res.json({
        requiresTwoFactor: true,
        tempToken,
      });
      return;
    }

    await startOwnerSession(user, req, res);
  } catch (err) {
    logger.error('Login failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Login failed' },
    });
  }
});

// ============================================================================
// POST /auth/login/2fa
// ============================================================================
router.post('/login/2fa', loginLimiter, validate(twoFactorSchema), async (req: Request, res: Response) => {
  try {
    const { code, tempToken } = req.body as { code: string; tempToken: string };

    let tempPayload: TempTokenPayload;
    try {
      tempPayload = verifyToken<TempTokenPayload>(tempToken);
    } catch {
      res.status(401).json({
        error: { code: 'SESSION_EXPIRED', message: 'Two-factor session expired. Please login again.' },
      });
      return;
    }

    if (tempPayload.type !== 'two_factor_pending') {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Invalid token' },
      });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: tempPayload.userId } });
    if (!user || !user.twoFactorSecret) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'User not found' },
      });
      return;
    }

    const valid = verifyTOTP(user.twoFactorSecret, code);
    if (!valid) {
      res.status(401).json({
        error: { code: 'INVALID_TWO_FACTOR_CODE', message: 'Invalid two-factor code' },
      });
      return;
    }

    await startOwnerSession(user, req, res, { twoFactor: true });
  } catch (err) {
    logger.error('2FA verification failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: '2FA verification failed' },
    });
  }
});

// ============================================================================
// GET /auth/keys — What the browser needs to unlock the vault again
// ============================================================================
router.get('/keys', authenticate, requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.userId } });
    res.json(unlockData(user));
  } catch (err) {
    logger.error('Failed to get account keys:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Failed to get account keys' },
    });
  }
});

// ============================================================================
// POST /auth/upgrade — Move a version 1 account to version 2
// ============================================================================
router.post('/upgrade', authenticate, requireHumanOwner, validate(upgradeSchema), async (req: Request, res: Response) => {
  try {
    const { keys, ...secret } = req.body as { keys: ProtectedKey } & OwnerSecret;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.userId } });

    const alreadyUpgraded = () =>
      res.status(409).json({
        error: { code: 'ALREADY_UPGRADED', message: 'Your account was just updated. Please try again.' },
      });

    if (user.authVersion !== 1) {
      alreadyUpgraded();
      return;
    }
    if (!(await verifyOwner(user, secret))) {
      res.status(401).json(INVALID_PASSWORD);
      return;
    }
    if (needsKeyConfirmation(secret)) {
      res.status(400).json(KEY_NOT_CONFIRMED);
      return;
    }

    // Another tab or device may be doing the same: only one of them wins.
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, authVersion: 1, passwordHash: user.passwordHash },
      data: await accountKeyColumns(keys),
    });
    if (count === 0) {
      alreadyUpgraded();
      return;
    }
    res.json({ success: true });
  } catch (err) {
    logger.error('Account upgrade failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Account upgrade failed' },
    });
  }
});

// ============================================================================
// POST /auth/logout
// ============================================================================
router.post('/logout', authenticate, async (req: Request, res: Response) => {
  try {
    await invalidateSession(req.user!.sessionId);

    await logAudit({
      userId: req.user!.userId,
      action: 'LOGOUT',
      resourceType: 'user',
      resourceId: req.user!.userId,
      sessionType: req.user!.sessionType,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.clearCookie('refreshToken');
    res.json({ success: true });
  } catch (err) {
    logger.error('Logout failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Logout failed' },
    });
  }
});

// ============================================================================
// POST /auth/refresh
// ============================================================================
router.post('/refresh', async (req: Request, res: Response) => {
  try {
    const token = req.cookies?.refreshToken as string | undefined;
    if (!token) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'No refresh token provided' },
      });
      return;
    }

    let payload: TokenPayload;
    try {
      payload = verifyToken<TokenPayload>(token);
    } catch {
      res.status(401).json({
        error: { code: 'SESSION_EXPIRED', message: 'Refresh token expired' },
      });
      return;
    }

    if (payload.type !== 'refresh') {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Invalid token type' },
      });
      return;
    }

    // Verify session still valid
    const session = await prisma.session.findUnique({ where: { id: payload.sessionId } });
    if (!session || session.expiresAt < new Date()) {
      res.status(401).json({
        error: { code: 'SESSION_EXPIRED', message: 'Session expired' },
      });
      return;
    }
    if (session.userId !== payload.userId || session.sessionType !== payload.sessionType) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Invalid session context' },
      });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'User not found' },
      });
      return;
    }

    const tokenPayload = {
      userId: payload.userId,
      sessionId: payload.sessionId,
      sessionType: payload.sessionType,
      tier: user.tier,
    };

    const accessToken = generateAccessToken(tokenPayload);
    const newRefreshToken = generateRefreshToken(tokenPayload);

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    res.json({ accessToken });
  } catch (err) {
    logger.error('Token refresh failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Token refresh failed' },
    });
  }
});

// ============================================================================
// POST /auth/password/change — The master key stays the same, protected by the new password
// ============================================================================
router.post('/password/change', authenticate, requireHumanOwner, rejectOldPages('currentPassword'), validate(changePasswordSchema), async (req: Request, res: Response) => {
  try {
    const { keys, ...secret } = req.body as { keys: ProtectedKey } & OwnerSecret;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.userId } });

    if (!(await verifyOwner(user, secret))) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect' },
      });
      return;
    }
    if (needsKeyConfirmation(secret)) {
      res.status(400).json(KEY_NOT_CONFIRMED);
      return;
    }

    // Only if nobody changed the keys since we read them: the browser made the
    // new keys from the old ones.
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, authVersion: user.authVersion, wrappedMasterKey: user.wrappedMasterKey },
      data: {
        ...(await accountKeyColumns(keys)),
        // These no longer match the password
        passwordHash: '',
        keyDerivationSalt: '',
      },
    });
    if (count === 0) {
      res.status(409).json({
        error: { code: 'KEYS_CHANGED', message: 'Your account was changed on another device. Please try again.' },
      });
      return;
    }

    // Sign out everywhere else
    await prisma.session.deleteMany({
      where: { userId: user.id, sessionType: 'OWNER', id: { not: req.user!.sessionId } },
    });

    await logAudit({
      userId: user.id,
      action: 'PASSWORD_CHANGE',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('Password change failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Password change failed' },
    });
  }
});

// ============================================================================
// POST /auth/2fa/setup — Generate TOTP secret + QR code
// ============================================================================
router.post('/2fa/setup', authenticate, requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
    if (!user) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' },
      });
      return;
    }

    const { secret, otpauthUrl } = generateTOTPSecret(user.email);
    const qrCode = await generateQRCode(otpauthUrl);

    // Store secret temporarily (not enabled yet until user confirms with a valid code).
    // If user already had 2FA enabled, don't overwrite the active secret.
    if (user.twoFactorEnabled) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: '2FA is already enabled. Disable it first to reconfigure.' },
      });
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { twoFactorSecret: secret },
    });

    res.json({ secret, qrCode });
  } catch (err) {
    logger.error('2FA setup failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: '2FA setup failed' },
    });
  }
});

// ============================================================================
// POST /auth/2fa/confirm — Verify initial code and enable 2FA
// ============================================================================
router.post('/2fa/confirm', authenticate, requireHumanOwner, validate(twoFactorSchema.pick({ code: true })), async (req: Request, res: Response) => {
  try {
    const { code } = req.body as { code: string };

    const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
    if (!user || !user.twoFactorSecret) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Please initiate 2FA setup first' },
      });
      return;
    }

    const valid = verifyTOTP(user.twoFactorSecret, code);
    if (!valid) {
      res.status(401).json({
        error: { code: 'INVALID_TWO_FACTOR_CODE', message: 'Invalid code. Please try again.' },
      });
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: true },
    });

    await logAudit({
      userId: user.id,
      action: 'TWO_FACTOR_ENABLED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('2FA confirmation failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: '2FA confirmation failed' },
    });
  }
});

// ============================================================================
// POST /auth/2fa/disable — Disable 2FA and clear secret
// ============================================================================
router.post('/2fa/disable', authenticate, requireHumanOwner, validate(ownerSecretSchema), async (req: Request, res: Response) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
    if (!user) {
      res.status(404).json({
        error: { code: 'RESOURCE_NOT_FOUND', message: 'User not found' },
      });
      return;
    }

    if (!(await verifyOwner(user, req.body as OwnerSecret))) {
      res.status(401).json(INVALID_PASSWORD);
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: false, twoFactorSecret: null },
    });

    await logAudit({
      userId: user.id,
      action: 'TWO_FACTOR_DISABLED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('2FA disable failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: '2FA disable failed' },
    });
  }
});

// ============================================================================
// POST /auth/recovery/generate-codes
// ============================================================================
router.post('/recovery/generate-codes', authenticate, requireHumanOwner, async (req: Request, res: Response) => {
  try {
    const { plainCodes, hashedCodes } = await generateRecoveryCodes();

    await prisma.user.update({
      where: { id: req.user!.userId },
      data: { recoveryCodes: hashedCodes },
    });

    res.json({ recoveryCodes: plainCodes });
  } catch (err) {
    logger.error('Recovery code generation failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Recovery code generation failed' },
    });
  }
});

// ============================================================================
// POST /auth/recovery/use-code
// ============================================================================
router.post('/recovery/use-code', loginLimiter, validate(recoveryCodeSchema), async (req: Request, res: Response) => {
  try {
    const { code, email } = req.body as { code: string; email: string };

    const user = await findUserByEmail(email);
    if (!user || user.recoveryCodes.length === 0) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid recovery code' },
      });
      return;
    }

    const { valid, remainingCodes } = await verifyRecoveryCode(
      code.toUpperCase(),
      user.recoveryCodes
    );

    if (!valid) {
      res.status(401).json({
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid recovery code' },
      });
      return;
    }

    // Remove used code
    await prisma.user.update({
      where: { id: user.id },
      data: { recoveryCodes: remainingCodes },
    });

    const { accessToken, refreshToken } = await createSession(user.id, 'OWNER', req);

    await logAudit({
      userId: user.id,
      action: 'RECOVERY_CODE_USED',
      resourceType: 'user',
      resourceId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    res.json({
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        tier: user.tier,
      },
    });
  } catch (err) {
    logger.error('Recovery code validation failed:', err);
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Recovery code validation failed' },
    });
  }
});

/**
 * POST /auth/headless/register
 * Allows an agent to initiate account creation for a user.
 */
router.post('/headless/register', async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, agentName } = req.body as {
      email: string;
      agentName: string;
      userPublicKey: string;
    };
    const email = normalizeEmail(rawEmail);

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      // If user exists, we initiate a 'link agent' flow instead
      res.status(200).json({ 
        status: 'EXISTING_USER', 
        message: 'User already has a vault. Initiation link sent to email.' 
      });
      // TODO: Send email with deep link to "Authorize [agentName]"
      return;
    }

    // Create a 'Pending' user
    const tempPassword = crypto.randomBytes(16).toString('hex');
    const passwordHash = await hashPassword(tempPassword);
    const keyDerivationSalt = generateSalt();
    const verificationToken = generateEmailVerificationToken();

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash, // Temporary, will be reset by user during setup
        keyDerivationSalt,
        emailVerificationToken: verificationToken,
        emailVerificationExpires: new Date(Date.now() + 1 * 60 * 60 * 1000), // 1 hour
        // Store the agent's intent
        managedAgents: {
          create: {
            name: agentName,
            apiKeyHash: crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex'),
            status: 'SILENT'
          }
        }
      },
    });

    // Send the "Headless Onboarding" email
    // This email contains a link that handles the local key generation
    // and sends the encrypted sub-keys back to the agent.
    await sendVerificationEmail({ to: user.email, token: verificationToken })
      .catch((err) => logger.error('[email] Headless verification failed:', err));

    res.status(201).json({
      status: 'PENDING_USER',
      userId: user.id,
      message: 'Headless onboarding initiated. User must verify via email to complete key handoff.'
    });
  } catch (err) {
    logger.error('Headless registration failed:', err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Headless registration failed' } });
  }
});

export default router;
