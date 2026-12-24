import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getInstitutionIdWithFallback } from '@/lib/api-auth'
import { ensureBulletinTemplateSourceColumn } from '@/lib/ensure-bulletin-source'

/**
 * GET /api/bulletins/templates-by-level
 *
 * Liste les templates bulletins disponibles (par niveau) pour
 * l'institution courante. Utilisé par la page Bulletin pour :
 *   - afficher une liste des niveaux qui ont un template
 *   - prévenir l'utilisateur si sa classe n'a pas de template
 *
 * Depuis la coexistence modèles ORIGINAUX (source="original") + modèles
 * UPLOADÉS (source="upload", ex: BULLETINSENTETES.xlsx), cette route
 * renvoie UN SEUL modèle par niveau — le modèle ORIGINAL prioritaire
 * (celui utilisé par le rendu des bulletins), sinon le modèle uploadé.
 *
 * Résolution de l'institution (par ordre de priorité) :
 *   1. Query param `institutionId` (explicite)
 *   2. Header `x-institution-id` (envoyé par la page Bulletins)
 *   3. Lookup DB depuis `x-user-id` header (institution de l'utilisateur)
 *   4. Fallback : première institution active (super_admin sans institution active)
 *
 * Ce mécanisme est le même que celui de /api/settings/bulletin-templates
 * (page Paramètres → Institution) — ça garantit que la page Bulletins voit
 * exactement les mêmes templates que la page Paramètres.
 */
export async function GET(request: Request) {
  try {
    // Migration auto (idempotente) : colonne BulletinTemplate.source
    await ensureBulletinTemplateSourceColumn()

    const { searchParams } = new URL(request.url)
    const queryInstitutionId = searchParams.get('institutionId')

    // 1. Priorité au query param explicite
    // 2. Sinon, résolution via headers → user → fallback première institution active
    const institutionId = queryInstitutionId || await getInstitutionIdWithFallback(request)

    const all = await db.bulletinTemplate.findMany({
      where: { institutionId },
      // "original" avant "upload" → le modèle officiel gagne le niveau
      orderBy: [{ level: 'asc' }, { source: 'asc' }],
      select: {
        id: true,
        name: true,
        level: true,
        fileName: true,
        source: true,
        createdAt: true,
        updatedAt: true,
      },
    })

    // Un seul modèle par niveau (priorité à l'original — même logique
    // que findPreferredTemplate utilisé pour le rendu des bulletins)
    const byLevel = new Map<number, (typeof all)[number]>()
    for (const t of all) {
      if (!byLevel.has(t.level)) byLevel.set(t.level, t)
    }
    const templates = Array.from(byLevel.values())

    return NextResponse.json({ templates, institutionId })
  } catch (error) {
    console.error('List templates by level error:', error)
    return NextResponse.json(
      { error: 'Erreur lors de la récupération des templates' },
      { status: 500 }
    )
  }
}
