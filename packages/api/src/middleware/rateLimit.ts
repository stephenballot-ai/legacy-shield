import rateLimit from 'express-rate-limit';

/**
 * Login rate limiter: 20 attempts per 15 minutes per IP
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Too many login attempts. Please try again in 15 minutes.',
    },
  },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

/**
 * Prelogin rate limiter: 80 per 15 minutes per IP. Looser than login, because
 * it only returns a salt and comes before every attempt.
 */
export const preloginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 80,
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

/**
 * Account registration rate limiter: 5 signups per hour per IP.
 * Prior to this, /auth/register had no limiter and was hit by a
 * gmail dot-permutation flood (~26 fake accounts in ~8 weeks).
 */
export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Too many account creation attempts. Please try again later.',
    },
  },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

/**
 * Agent self-registration rate limiter: 5 requests per hour per IP
 */
export const agentRegisterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Too many agent registration attempts. Please try again in an hour.',
    },
  },
  keyGenerator: (req) => req.ip ?? 'unknown',
});

/**
 * General API rate limiter: 100 requests per minute per IP
 */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Too many requests. Please slow down.',
    },
  },
  keyGenerator: (req) => req.ip ?? 'unknown',
});
