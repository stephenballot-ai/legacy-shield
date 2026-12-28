-- The API already writes these actions. The database refused them, so they were never recorded.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMAIL_VERIFIED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMAIL_CHANGED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'AGENT_CREATED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'AGENT_DELETED';
