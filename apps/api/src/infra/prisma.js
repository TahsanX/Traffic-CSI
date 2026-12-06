/**
 * Prisma client singleton.
 *
 * Supabase is used here as managed Postgres and nothing more.  The deciding
 * factor was that this system's core requirement is concurrency control, and
 * supabase-js speaks to PostgREST over HTTP, which cannot express a
 * multi-statement transaction or `SELECT ... FOR UPDATE`.  Prisma gives us
 * both, plus a migration history that lives in the repository instead of in a
 * dashboard.
 */

import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis;

export const prisma =
  globalForPrisma.__csiPrisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });

// `node --watch` re-imports modules on every change; without this each reload
// would open a fresh connection pool and exhaust Supabase's limit.
if (process.env.NODE_ENV !== 'production') globalForPrisma.__csiPrisma = prisma;

export async function assertDatabaseReachable() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function disconnect() {
  await prisma.$disconnect();
}
