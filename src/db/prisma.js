import pkg from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
const { PrismaClient } = pkg;

let prisma = null;

export function getPrisma() {
  if (!prisma) {
    const dbUrl = new URL(process.env.DATABASE_URL);
    const adapter = new PrismaMariaDb({
      host: dbUrl.hostname,
      port: Number(dbUrl.port || 3306),
      user: decodeURIComponent(dbUrl.username),
      password: decodeURIComponent(dbUrl.password),
      database: dbUrl.pathname.replace(/^\//, ''),
      connectTimeout: 10000,
      acquireTimeout: 10000,
      connectionLimit: 10
    });
    prisma = new PrismaClient({ adapter });
  }
  return prisma;
}

export async function disconnectPrisma() {
  if (prisma) {
    await prisma.$disconnect();
    prisma = null;
  }
}

export function getPrismaPool() {
  const client = getPrisma();
  return {
    async query(sql, params = []) {
      const trimmed = String(sql).trimStart().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('SHOW') || trimmed.startsWith('WITH')) {
        const rows = await client.$queryRawUnsafe(sql, ...(Array.isArray(params) ? params : [params]));
        return [rows];
      }
      const affectedRows = await client.$executeRawUnsafe(sql, ...(Array.isArray(params) ? params : [params]));
      return [{ affectedRows }];
    }
  };
}
