// ============================================================================
// ensure-bulletin-source.ts — Migration automatique de la colonne `source`
// ----------------------------------------------------------------------------
// La colonne `BulletinTemplate.source` (« original » | « upload ») permet aux
// modèles ORIGINAUX (1ère–6ème primaire, formulaires officiels) de coexister
// avec les modèles UPLOADÉS par le Super Administrateur (ex: BULLETINSENTETES.xlsx)
// pour un même niveau d'une même institution.
//
// Cette migration est AUTO-RÉPARATRICE et IDEMPOTENTE :
//   - PostgreSQL ( Neon, local ) : ALTER TABLE ... ADD COLUMN IF NOT EXISTS
//   - SQLite                     : ALTER TABLE ... ADD COLUMN (erreur « duplicate
//                                   column » ignorée)
//
// Elle est appelée :
//   1. Au démarrage du serveur (src/instrumentation.ts)
//   2. En tête de chaque route API touchant BulletinTemplate (coût nul après
//      le premier appel : promesse mémoïsée)
//
// → AUCUNE action manuelle n'est requise (ni `prisma db push`, ni SQL).
// ============================================================================

import { db } from '@/lib/db'

let ensurePromise: Promise<void> | null = null

async function run(): Promise<void> {
  // 1. La colonne existe-t-elle déjà ? (SELECT léger, indépendant du provider)
  try {
    await db.$queryRaw`SELECT "source" FROM "BulletinTemplate" LIMIT 1`
    return // colonne présente → rien à faire
  } catch {
    /* colonne absente → on la crée ci-dessous */
  }

  // 2. Création de la colonne — essayer PostgreSQL d'abord (IF NOT EXISTS),
  //    puis SQLite (pas de IF NOT EXISTS : ignorer l'erreur « duplicate column »).
  try {
    await db.$executeRawUnsafe(
      `ALTER TABLE "BulletinTemplate" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'upload'`
    )
    console.log('[ensure-bulletin-source] Colonne "source" ajoutée (PostgreSQL) — valeurs existantes = upload')
    return
  } catch (pgError) {
    const pgMsg = pgError instanceof Error ? pgError.message : String(pgError)
    try {
      // SQLite : ADD COLUMN sans IF NOT EXISTS (les valeurs existantes = 'upload')
      await db.$executeRawUnsafe(
        `ALTER TABLE "BulletinTemplate" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'upload'`
      )
      console.log('[ensure-bulletin-source] Colonne "source" ajoutée (SQLite) — valeurs existantes = upload')
      return
    } catch (sqliteError) {
      const sqlMsg = sqliteError instanceof Error ? sqliteError.message : String(sqliteError)
      if (/duplicate column/i.test(sqlMsg)) return // déjà présente → OK
      console.error(
        '[ensure-bulletin-source] Impossible d’ajouter la colonne "source" :',
        pgMsg,
        '|',
        sqlMsg
      )
      throw sqliteError
    }
  }
}

/**
 * Garantit que la colonne BulletinTemplate.source existe (appel sûr, mémoïsé).
 * Promesse mise en cache : le premier appel effectue la migration, les
 * suivants sont instantanés. En cas d'échec, le cache est invalidé pour
 * permettre une nouvelle tentative au prochain appel.
 */
export function ensureBulletinTemplateSourceColumn(): Promise<void> {
  if (!ensurePromise) {
    ensurePromise = run().catch((err) => {
      ensurePromise = null
      throw err
    })
  }
  return ensurePromise
}
