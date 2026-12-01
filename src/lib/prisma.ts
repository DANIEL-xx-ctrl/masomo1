import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  prismaUrl?: string;
};

function buildClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient({
    ...(datasourceUrl
      ? {
          datasources: {
            db: { url: datasourceUrl },
          },
        }
      : {}),
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
}

export function getPrisma(forceReset = false): PrismaClient {
  const currentUrl = process.env.DATABASE_URL;

  if (
    forceReset ||
    !globalForPrisma.prisma ||
    (currentUrl && globalForPrisma.prismaUrl && globalForPrisma.prismaUrl !== currentUrl)
  ) {
    globalForPrisma.prisma = buildClient(currentUrl);
    globalForPrisma.prismaUrl = currentUrl;
  }

  return globalForPrisma.prisma;
}

export async function resetPrisma(): Promise<void> {
  try {
    await globalForPrisma.prisma?.$disconnect();
  } catch {
    // Ignore disconnect errors on cold/broken sockets
  }
  globalForPrisma.prisma = undefined;
  globalForPrisma.prismaUrl = undefined;
}
