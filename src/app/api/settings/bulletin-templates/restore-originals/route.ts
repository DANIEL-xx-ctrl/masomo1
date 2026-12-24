import { NextRequest, NextResponse } from 'next/server'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { db } from '@/lib/db'
import { canManageBulletinTemplates } from '@/lib/bulletin-permissions'
import { parseBulletinExcel, levelLabel } from '@/lib/bulletin-parser'
import { ensureBulletinTemplateSourceColumn } from '@/lib/ensure-bulletin-source'

/**
 * POST /api/settings/bulletin-templates/restore-originals
 *
 * Restaure les MODÈLES ORIGINAUX de l'école primaire (1ère à 6ème PRIMAIRE,
 * formulaires officiels MINEDUC par degré) — sans jamais toucher aux modèles
 * uploadés par le Super Administrateur (ex: BULLETINSENTETES.xlsx), qui sont
 * conservés intacts à côté (colonne source = « upload »).
 *
 * PERMISSION : RÉSERVÉ au Super Administrateur (super_admin).
 *
 * Body (JSON, tous les champs optionnels) :
 *   - institutionId : ID de l'institution cible. Si absent → TOUTES les
 *                     institutions actives sont restaurées.
 *
 * Fichiers sources (intégrés à l'application) :
 *   public/bulletin-templates/bulletin_2_LISTE_1795512544163.xlsx → Degré Élémentaire (1ère+2ème)
 *   public/bulletin-templates/3_me_PRIMAIRE.xlsx                   → Degré Moyen (3ème+4ème)
 *   public/bulletin-templates/bulletin_6_LISTE_1797416460345.xlsx  → Degré Terminal (5ème+6ème)
 *
 * AUCUNE donnée de classe / élève / note / utilisateur n'est modifiée :
 * seules les tables BulletinTemplate (source='original') et MediaFile
 * (fichiers Excel des modèles originaux) sont concernées.
 */

const MINE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

// Degré → fichier officiel (même correspondance que la restauration livrée
// précédemment : 1ère+2ème ← formulaire 2ème ; 3ème+4ème ← 3ème ; 5ème+6ème ← 6ème)
const DEGREE_FILES: Record<number, string> = {
  2: 'bulletin_2_LISTE_1795512544163.xlsx', // Degré Élémentaire
  3: '3_me_PRIMAIRE.xlsx', // Degré Moyen
  6: 'bulletin_6_LISTE_1797416460345.xlsx', // Degré Terminal
}

// niveau (1-6) → degré du formulaire officiel
const LEVEL_TO_DEGREE: Record<number, number> = {
  1: 2,
  2: 2,
  3: 3,
  4: 3,
  5: 6,
  6: 6,
}

interface LoadedFile {
  fileName: string
  buffer: Buffer
  structure: unknown | null
}

export async function POST(request: NextRequest) {
  try {
    // ──────────────────────────────────────────────────────────────
    // PERMISSION : seul le Super Administrateur peut restaurer les
    // modèles originaux (comme pour l'upload / la modification).
    // ──────────────────────────────────────────────────────────────
    const userRole = request.headers.get('x-user-role')
    if (!canManageBulletinTemplates(userRole)) {
      return NextResponse.json(
        {
          error:
            'Accès refusé. Seul le Super Administrateur peut restaurer les modèles de bulletins originaux.',
        },
        { status: 403 }
      )
    }

    // Migration auto (idempotente) : colonne BulletinTemplate.source
    await ensureBulletinTemplateSourceColumn()

    // ──────────────────────────────────────────────────────────────
    // Institution(s) cible(s)
    // ──────────────────────────────────────────────────────────────
    let body: { institutionId?: string } = {}
    try {
      body = await request.json()
    } catch {
      /* body vide accepté */
    }

    let institutions: { id: string; name: string }[]
    if (body.institutionId) {
      const inst = await db.institution.findUnique({
        where: { id: body.institutionId },
        select: { id: true, name: true },
      })
      if (!inst) {
        return NextResponse.json({ error: 'Institution introuvable.' }, { status: 404 })
      }
      institutions = [inst]
    } else {
      institutions = await db.institution.findMany({
        where: { active: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      })
    }

    // ──────────────────────────────────────────────────────────────
    // Chargement + parse des fichiers originaux (une seule fois)
    // ──────────────────────────────────────────────────────────────
    const loaded: Record<number, LoadedFile> = {}
    for (const [degreeStr, fileName] of Object.entries(DEGREE_FILES)) {
      const degree = Number(degreeStr)
      const filePath = path.join(process.cwd(), 'public', 'bulletin-templates', fileName)
      let buffer: Buffer
      try {
        buffer = await readFile(filePath)
      } catch {
        return NextResponse.json(
          {
            error: `Fichier modèle original introuvable : public/bulletin-templates/${fileName}. Réinstallez le dossier public/bulletin-templates/ du correctif.`,
          },
          { status: 500 }
        )
      }
      let structure: unknown = null
      try {
        structure = parseBulletinExcel(buffer, fileName)
      } catch (e) {
        console.warn(`[restore-originals] Parse ignoré pour ${fileName}:`, e)
      }
      loaded[degree] = { fileName, buffer, structure }
    }

    // ──────────────────────────────────────────────────────────────
    // Upsert des lignes source='original' — JAMAIS les lignes 'upload'
    // ──────────────────────────────────────────────────────────────
    let created = 0
    let updated = 0
    const report: string[] = []

    for (const inst of institutions) {
      for (let level = 1; level <= 6; level++) {
        const file = loaded[LEVEL_TO_DEGREE[level]]
        const label = levelLabel(level)
        const base64 = file.buffer.toString('base64')

        // Ne cibler QUE la ligne « original » de ce niveau (si elle existe)
        const existing = await db.bulletinTemplate.findFirst({
          where: { institutionId: inst.id, level, source: 'original' },
        })

        if (existing) {
          // Mettre à jour le MediaFile existant (ou le recréer si manquant)
          let mediaFileId = existing.mediaFileId
          if (mediaFileId) {
            const mf = await db.mediaFile.findUnique({ where: { id: mediaFileId } })
            if (!mf) {
              const media = await db.mediaFile.create({
                data: {
                  filename: file.fileName,
                  mimeType: MINE,
                  data: base64,
                  size: file.buffer.length,
                  institutionId: inst.id,
                },
              })
              mediaFileId = media.id
            } else {
              await db.mediaFile.update({
                where: { id: mediaFileId },
                data: {
                  filename: file.fileName,
                  mimeType: MINE,
                  data: base64,
                  size: file.buffer.length,
                },
              })
            }
          } else {
            const media = await db.mediaFile.create({
              data: {
                filename: file.fileName,
                mimeType: MINE,
                data: base64,
                size: file.buffer.length,
                institutionId: inst.id,
              },
            })
            mediaFileId = media.id
          }
          await db.bulletinTemplate.update({
            where: { id: existing.id },
            data: {
              name: label,
              level,
              fileName: file.fileName,
              mediaFileId,
              structure: file.structure as never,
              source: 'original',
            },
          })
          updated++
        } else {
          const media = await db.mediaFile.create({
            data: {
              filename: file.fileName,
              mimeType: MINE,
              data: base64,
              size: file.buffer.length,
              institutionId: inst.id,
            },
          })
          await db.bulletinTemplate.create({
            data: {
              institutionId: inst.id,
              name: label,
              level,
              mediaFileId: media.id,
              fileName: file.fileName,
              structure: file.structure as never,
              source: 'original',
            },
          })
          created++
        }
      }
      report.push(`${inst.name} : 6 modèles originaux prêts (1ère–6ème primaire)`)
    }

    const uploadCount = await db.bulletinTemplate.count({
      where: { source: 'upload' },
    })

    return NextResponse.json({
      success: true,
      message:
        `Modèles originaux restaurés : ${created} créé(s), ${updated} mis à jour.` +
        ` Les modèles uploadés (${uploadCount}) sont conservés intacts.`,
      stats: { created, updated, institutions: institutions.length, uploadedPreserved: uploadCount },
      report,
    })
  } catch (error) {
    console.error('[restore-originals] error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Erreur serveur' },
      { status: 500 }
    )
  }
}

