-- The API already logs these actions. They were missing here and in schema.prisma, so Prisma
-- refused them and they were never recorded.
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMAIL_VERIFIED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'EMAIL_CHANGED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'AGENT_CREATED';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'AGENT_DELETED';
