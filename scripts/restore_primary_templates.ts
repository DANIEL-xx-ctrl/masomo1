// ============================================================================
// restore_primary_templates.ts
// Restaure les modèles de bulletins de l'école primaire (1ère à 6ème PRIMAIRE)
// pour TOUTES les institutions actives, sans toucher aux données des classes,
// des élèves ni des notes.
//
// Correspondance officielle RDC (formulaires MINEDUC par degré) :
//   Niveau 1 (1ère)  ← fichier 2ème  (FORMULAIRE Degré Élémentaire, 1ère+2ème)
//   Niveau 2 (2ème)  ← fichier 2ème  (réel)
//   Niveau 3 (3ème)  ← fichier 3ème  (réel)
//   Niveau 4 (4ème)  ← fichier 3ème  (FORMULAIRE Degré Moyen, 3ème+4ème)
//   Niveau 5 (5ème)  ← fichier 6ème  (FORMULAIRE Degré Terminal, 5ème+6ème)
//   Niveau 6 (6ème)  ← fichier 6ème  (réel)
//
// Idempotent : upsert par (institutionId, level).
// ============================================================================
import { db } from '../src/lib/db'
import { readFileSync } from 'node:fs'
import { parseBulletinExcel, levelLabel } from '../src/lib/bulletin-parser'

const UPLOAD = '/home/z/my-project/upload'
const FILES = {
  2: `${UPLOAD}/bulletin_2_LISTE_1795512544163.xlsx`, // Degré Élémentaire (validé)
  3: `${UPLOAD}/3_me_PRIMAIRE.xlsx`,                   // Degré Moyen (validé)
  6: `${UPLOAD}/bulletin_6_LISTE_1797416460345.xlsx`,  // Degré Terminal (validé)
} as const

// niveau → fichier du formulaire de son degré
const LEVEL_TO_FILE: Record<number, keyof typeof FILES> = {
  1: 2, // 1ère et 2ème → Degré Élémentaire
  2: 2,
  3: 3, // 3ème et 4ème → Degré Moyen
  4: 3,
  5: 6, // 5ème et 6ème → Degré Terminal
  6: 6,
}

const MINE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

async function snapshot() {
  const [institutions, templates, classes, students, grades, users] = await Promise.all([
    db.institution.count(),
    db.bulletinTemplate.count(),
    db.class.count(),
    db.student.count(),
    db.grade.count(),
    db.user.count(),
  ])
  return { institutions, templates, classes, students, grades, users }
}

async function main() {
  const before = await snapshot()
  console.log('=== AVANT ===', before)

  const institutions = await db.institution.findMany({ where: { active: true } })
  console.log(`Institutions actives : ${institutions.length}`)

  // Cache des buffers + structures parsées (un parse par fichier)
  const buffers: Record<number, Buffer> = {}
  const structures: Record<number, unknown> = {}
  for (const [lvl, path] of Object.entries(FILES)) {
    const level = Number(lvl)
    buffers[level] = readFileSync(path)
    try {
      structures[level] = parseBulletinExcel(buffers[level], path.split('/').pop() || '')
      console.log(`Fichier niveau ${level} : parsé OK (${buffers[level].length} octets)`)
    } catch (e) {
      console.warn(`Fichier niveau ${level} : parse impossible (${(e as Error).message}) — structure=null`)
      structures[level] = null
    }
  }

  let created = 0
  let updated = 0
  const report: string[] = []

  for (const inst of institutions) {
    for (let level = 1; level <= 6; level++) {
      const srcLevel = LEVEL_TO_FILE[level]
      const buffer = buffers[srcLevel]
      const srcName = FILES[srcLevel].split('/').pop() as string
      const label = levelLabel(level)
      const structure = structures[srcLevel] ?? null

      const existing = await db.bulletinTemplate.findFirst({
        where: { institutionId: inst.id, level },
      })

      if (existing) {
        // Mettre à jour le MediaFile existant (ou en créer un si manquant)
        let mediaFileId = existing.mediaFileId
        if (mediaFileId) {
          const mf = await db.mediaFile.findUnique({ where: { id: mediaFileId } })
          if (!mf) {
            const media = await db.mediaFile.create({
              data: {
                filename: srcName,
                mimeType: MINE,
                data: buffer.toString('base64'),
                size: buffer.length,
                institutionId: inst.id,
              },
            })
            mediaFileId = media.id
          } else {
            await db.mediaFile.update({
              where: { id: mediaFileId },
              data: {
                filename: srcName,
                mimeType: MINE,
                data: buffer.toString('base64'),
                size: buffer.length,
              },
            })
          }
        } else {
          const media = await db.mediaFile.create({
            data: {
              filename: srcName,
              mimeType: MINE,
              data: buffer.toString('base64'),
              size: buffer.length,
              institutionId: inst.id,
            },
          })
          mediaFileId = media.id
        }
        await db.bulletinTemplate.update({
          where: { id: existing.id },
          data: { name: label, level, fileName: srcName, mediaFileId, structure: structure as never },
        })
        updated++
        report.push(`  ↻ ${inst.name} — ${label} (mis à jour)`)
      } else {
        const media = await db.mediaFile.create({
          data: {
            filename: srcName,
            mimeType: MINE,
            data: buffer.toString('base64'),
            size: buffer.length,
            institutionId: inst.id,
          },
        })
        await db.bulletinTemplate.create({
          data: {
            institutionId: inst.id,
            name: label,
            level,
            mediaFileId: media.id,
            fileName: srcName,
            structure: structure as never,
          },
        })
        created++
        report.push(`  ✓ ${inst.name} — ${label} (créé)`)
      }
    }
  }

  console.log('\n=== OPÉRATIONS ===')
  console.log(report.join('\n'))
  console.log(`\nCréés : ${created} · Mis à jour : ${updated}`)

  const after = await snapshot()
  console.log('=== APRÈS ===', after)
  console.log(
    `Intégrité des données : classes ${before.classes === after.classes ? 'OK' : 'MODIFIÉES !'}, ` +
      `élèves ${before.students === after.students ? 'OK' : 'MODIFIÉS !'}, ` +
      `notes ${before.grades === after.grades ? 'OK' : 'MODIFIÉES !'}, ` +
      `utilisateurs ${before.users === after.users ? 'OK' : 'MODIFIÉS !'}`
  )
}

main()
  .catch((e) => {
    console.error('ERREUR:', e)
    process.exit(1)
  })
  .finally(async () => {
    await db.$disconnect()
  })
