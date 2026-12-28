import { z } from 'zod';
import { protectedKeySchema } from '../services/accountKeys';

export const setupEmergencyAccessSchema = z.object({
  /** Made from the unlock phrase, protecting the emergency key */
  keys: protectedKeySchema,
  /** The emergency key, encrypted with the master key: "ciphertext:iv" */
  emergencyKeyEncrypted: z.string().regex(/^[A-Za-z0-9+/]{64}:[A-Za-z0-9+/]{16}$/),
  /** The key of every document, encrypted with the emergency key */
  fileKeys: z.array(z.object({
    fileId: z.string(),
    emergencyEncryptedKey: z.string().regex(/^[A-Za-z0-9+/]{64}$/),
    emergencyIV: z.string().regex(/^[A-Za-z0-9+/]{16}$/),
    /** Only if the owner's copy was broken, and repaired from the emergency copy */
    ownerEncryptedKey: z.string().regex(/^[A-Za-z0-9+/]{64}$/).optional(),
    ownerIV: z.string().regex(/^[A-Za-z0-9+/]{16}$/).optional(),
  })),
  /** Documents the owner could not open, so contacts can't either */
  skippedFileIds: z.array(z.string()),
});
export type SetupEmergencyAccess = z.infer<typeof setupEmergencyAccessSchema>;

export const emergencyPreloginSchema = z.object({
  ownerEmail: z.string().email('Valid email is required'),
});

export const validateEmergencyPhraseSchema = emergencyPreloginSchema.extend({
  loginKey: protectedKeySchema.shape.loginKey.optional(),
  /** Version 1 */
  emergencyPhrase: z.string().min(1).optional(),
}).refine((data) => data.loginKey || data.emergencyPhrase, { message: 'Emergency phrase is required' });

export const createContactSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  relationship: z.string().min(1, 'Relationship is required').max(100),
  email: z.string().email('Invalid email').optional(),
  phone: z.string().max(50).optional(),
  notes: z.string().max(1000).optional(),
});

export const updateContactSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  relationship: z.string().min(1).max(100).optional(),
  email: z.string().email('Invalid email').nullable().optional(),
  phone: z.string().max(50).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
}).refine((data) => Object.keys(data).length > 0, {
  message: 'At least one field must be provided',
});
