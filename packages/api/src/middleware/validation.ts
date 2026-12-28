import { z } from 'zod';
import { Request, Response, NextFunction } from 'express';
import { ownerSecretSchema, protectedKeySchema } from '../services/accountKeys';

// ============================================================================
// ZOD SCHEMAS
// ============================================================================

export const emailSchema = z.string().email('Invalid email address').toLowerCase();

export const registerSchema = z.object({
  email: emailSchema,
  keys: protectedKeySchema,
  referralCode: z.string().optional(),
});

export const preloginSchema = z.object({ email: emailSchema });

export const verifyEmailSchema = z.object({
  token: z.string().min(1, 'Token is required'),
});

export const loginSchema = ownerSecretSchema
  .pick({ loginKey: true, password: true })
  .extend({ email: emailSchema })
  .refine((data) => data.loginKey || data.password, { message: 'Password is required' });

export const upgradeSchema = ownerSecretSchema.extend({
  password: z.string().min(1, 'Password is required'),
  keys: protectedKeySchema,
});

export const twoFactorSchema = z.object({
  code: z.string().length(6, 'Code must be 6 digits').regex(/^\d+$/, 'Code must be numeric'),
  tempToken: z.string().min(1, 'Temporary token is required'),
});

export const changePasswordSchema = ownerSecretSchema.extend({ keys: protectedKeySchema });

export const recoveryCodeSchema = z.object({
  code: z.string().min(1, 'Recovery code is required'),
  email: emailSchema,
});

// ============================================================================
// VALIDATION MIDDLEWARE
// ============================================================================

export function validate<T extends z.ZodSchema>(schema: T) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const firstError = result.error.errors[0];
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR' as const,
          message: firstError.message,
          field: firstError.path.join('.'),
          details: result.error.errors,
        },
      });
      return;
    }
    req.body = result.data;
    next();
  };
}
