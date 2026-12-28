import { db } from '@/lib/db'
import { NextResponse } from 'next/server'
import { resolveInstitutionScope } from '@/lib/institution-scope'
import { ensureBulletinTemplateSourceColumn } from '@/lib/ensure-bulletin-source'
import * as XLSX from 'xlsx'
import ExcelJS from 'exceljs'

// ---- Helper : lire une valeur numérique depuis une cellule ----
function toNum(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (typeof v === 'object' && v !== null && 'result' in v) {
    const r = Number((v as { result?: unknown }).result)
    return Number.isFinite(r) ? r : 0
  }
  const n = parseFloat(String(v).trim().replace(',', '.'))
  return Number.isFinite(n) ? n : 0
}

// ---- Helper : lire le texte d'une cellule (formule ou valeur) ----
function getCellText(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>
    if ('result' in obj && obj.result !== undefined && obj.result !== null) {
      return String(obj.result).trim()
    }
    if ('formula' in obj && 'result' in obj) {
      return String((obj as { result?: unknown }).result ?? '').trim()
    }
  }
  return String(v).trim()
}

/**
 * Extrait les matières d'un template bulletin (feuille BULLETIN).
 * Pour chaque ligne de cours (col B = maxTJ numérique), on lit:
 *   - col A = nom de la matière (résultat de formule =LISTE!xx)
 *   - col B = maxTJ
 *   - title / subtitle = les en-têtes de domaine/sous-domaine rencontrés
 */
async function extractSubjectsFromTemplate(
  mediaFileData: string,
  templateLevel: number,
): Promise<Array<{
  name: string
  maxTJ: number
  maxEX: number
  maxTRIM: number
  maxAnnuel: number
  title: string | null
  subtitle: string | null
  level: string
  degree: string | null
}>> {
  const buf = Buffer.from(mediaFileData, 'base64')
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buf as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('BULLETIN')
  if (!ws) return []

  const subjects: Array<{
    name: string
    maxTJ: number
    maxEX: number
    maxTRIM: number
    maxAnnuel: number
    title: string | null
    subtitle: string | null
    level: string
    degree: string | null
  }> = []

  let currentTitle: string | null = null
  let currentSubtitle: string | null = null
  const seenNames = new Set<string>()

  // degree mapping: 1-2=elementaire, 3-4=moyen, 5-6=terminal
  const degree =
    templateLevel <= 2 ? 'elementaire' :
    templateLevel <= 4 ? 'moyen' : 'terminal'

  for (let r = 11; r <= ws.rowCount; r++) {
    const row = ws.getRow(r)
    const aVal = row.getCell(1).value
    const aStr = getCellText(aVal)
    if (!aStr) continue

    const upperA = aStr.toUpperCase().trim()

    // Stop at footer rows
    if (upperA.startsWith('POURC') || upperA.startsWith('PLACE') ||
        upperA.startsWith('RANG') || upperA === 'APPLICATION' ||
        upperA === 'CONDUITE' || upperA === 'SIGNATURE' ||
        upperA.includes('CLASSE SUP') || upperA.includes('BULLETIN EST SANS')) {
      break
    }

    // Skip sous-total, maxima, totaux
    if (upperA.includes('SOUS-TOTAL') || upperA.includes('SOUS TOTAL') ||
        upperA.includes('MAXIMA') || upperA.includes('TOTAUX') ||
        upperA.includes('TOTAL')) {
      continue
    }

    // Detect domain headers
    if (upperA.includes('DOMAINE') || upperA.includes('DOMIANE')) {
      currentTitle = aStr.trim()
      // ⚠ Réinitialiser le subtitle quand on change de domaine.
      // Sinon le subtitle du domaine précédent (ex: TECHNOLOGIE) reste
      // actif pour le nouveau domaine (ex: DEVELOPPEMENT PERSONNEL).
      currentSubtitle = null
      continue
    }

    // ⚠ Bannière fusionnée B:V (ex: « LECT. - ECRITURE EN LANGUES FRANCAIS »
    // dans les templates 5e/6e) : la valeur de B est une VALEUR PARASITE
    // (ex: 164.2), pas un maxTJ. On saute la ligne — le vrai cours est sur
    // la ligne en dessous (B vide → barème standard).
    const colNum = (L: string) => { let n = 0; for (const ch of L) n = n * 26 + (ch.charCodeAt(0) - 64); return n }
    const bannerMerged = (ws.model?.merges || []).some((m) => {
      if (typeof m !== 'string') return false
      const mm = m.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/)
      if (!mm) return false
      const top = parseInt(mm[2], 10)
      const bottom = parseInt(mm[4], 10)
      const left = colNum(mm[1])
      const right = colNum(mm[3])
      return top === r && bottom === r && left <= 2 && right - left >= 3
    })
    if (bannerMerged) continue

    // Detect subtitle headers (all caps, no numeric col B)
    const isAllCaps = aStr === aStr.toUpperCase() && /[A-Z]/.test(aStr) && aStr.length > 3
    const bVal = row.getCell(2).value
    const bIsNumeric = typeof bVal === 'number' ||
      (typeof bVal === 'object' && bVal !== null && 'result' in bVal && !Number.isNaN(Number((bVal as { result?: unknown }).result)))

    // ⚠ Cours « LECT. - ECRITURE EN LANGUES FRANCAIS » dont la ligne template
    // est VIDE (templates 5e/6e : la bannière du dessus contient une valeur
    // parasite, le cours en dessous n'a pas de maxima). On l'extrait avec le
    // barème standard 20/40/80/240 pour que la matière apparaisse dans les
    // Paramètres avec les bons maxima (maxTJ=20 → MAXIMA GENERAL = 310).
    if (
      !bIsNumeric && upperA.includes('LECT') && upperA.includes('ECRIT') &&
      (upperA.includes('FRANCAIS') || upperA.includes('CONGOLAISE')) &&
      upperA.includes('LANGUE')
    ) {
      const subjectName = aStr.trim()
      const normName = subjectName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
      // Uniquement si la ligne suivante n'est PAS le vrai cours avec B
      // numérique (templates 1ère/2ème : sous-titre vide + cours en dessous)
      const nextRow = ws.getRow(r + 1)
      const nextA = getCellText(nextRow.getCell(1).value)
      const nextB = nextRow.getCell(2).value
      const nextBIsNumeric = typeof nextB === 'number' ||
        (typeof nextB === 'object' && nextB !== null && 'result' in nextB && !Number.isNaN(Number((nextB as { result?: unknown }).result)))
      const nextIsSameCourse = nextA.trim().toUpperCase().includes('LECT') && nextBIsNumeric
      if (!nextIsSameCourse && !seenNames.has(normName) && subjectName.length > 1) {
        seenNames.add(normName)
        subjects.push({
          name: subjectName,
          maxTJ: 20,
          maxEX: 40,
          maxTRIM: 80,
          maxAnnuel: 240,
          title: currentTitle,
          subtitle: currentSubtitle,
          level: 'primaire',
          degree,
        })
        continue
      }
    }

    if (isAllCaps && !bIsNumeric) {
      if (!upperA.includes('DOMAINE') && !upperA.includes('DOMIANE')) {
        currentSubtitle = aStr.trim()
      }
      continue
    }

    // If col B is numeric → course row
    if (bIsNumeric) {
      const maxTJ = toNum(bVal)
      if (maxTJ > 0) {
        const subjectName = aStr.trim()
        // Dedup by name
        const normName = subjectName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
        if (!seenNames.has(normName) && subjectName.length > 1) {
          seenNames.add(normName)
          subjects.push({
            name: subjectName,
            maxTJ,
            maxEX: maxTJ * 2,
            maxTRIM: maxTJ * 4,
            maxAnnuel: maxTJ * 12,
            title: currentTitle,
            subtitle: currentSubtitle,
            level: 'primaire',
            degree,
          })
        }
      }
    }
  }

  return subjects
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    // Allow passing institutionId and classId as query params (fallback
    // when resolveInstitutionScope doesn't detect the institution, e.g.
    // super admin or when the x-institution-id header is missing).
    const queryInstitutionId = searchParams.get('institutionId') || undefined
    const queryClassId = searchParams.get('classId') || undefined

    const scope = await resolveInstitutionScope(request)
    if (scope instanceof NextResponse) return scope
    const institutionId = scope?.institutionId || queryInstitutionId

    // If we have a classId but no institutionId, try to get the institution
    // from the class.
    let resolvedInstitutionId = institutionId
    if (!resolvedInstitutionId && queryClassId) {
      const cls = await db.class.findUnique({
        where: { id: queryClassId },
        select: { institutionId: true }
      })
      resolvedInstitutionId = cls?.institutionId || undefined
    }

    let institutionType = 'secondaire'
    if (resolvedInstitutionId) {
      const inst = await db.institution.findUnique({
        where: { id: resolvedInstitutionId },
        select: { institutionType: true },
      })
      institutionType = inst?.institutionType || 'secondaire'
    }

    // ---- DB subjects (existing) ----
    const where = institutionType === 'primaire'
      ? { OR: [{ level: 'primaire' }, { level: null }] }
      : { OR: [{ level: { not: 'primaire' } }, { level: null }] }

    const dbSubjects = await db.subject.findMany({
      where,
      include: { _count: { select: { grades: true } } },
      orderBy: [{ title: 'asc' }, { subtitle: 'asc' }, { name: 'asc' }],
    })

    let subjectsWithCount = dbSubjects.map((subject) => ({
      ...subject,
      gradeCount: subject._count.grades,
    }))

    // ---- Pour les institutions PRIMAIRES: extraire aussi les matières
    //      depuis les templates bulletin uploadés (page Paramètres).
    //      On lit chaque template (niveaux 1-6) et on ajoute les matières
    //      qui ne sont pas déjà dans la DB. ----
    if (institutionType === 'primaire') {
      // Migration auto (idempotente) : colonne BulletinTemplate.source
      await ensureBulletinTemplateSourceColumn()

      // If we have an institutionId, fetch templates for that institution.
      // Otherwise (super admin without institution), fetch ALL primaire templates.
      const templateWhere = resolvedInstitutionId
        ? { institutionId: resolvedInstitutionId, level: { gte: 1, lte: 6 } }
        : { level: { gte: 1, lte: 6 } }

      // "original" avant "upload" : la déduplication par matière garde
      // les valeurs du modèle OFFICIEL quand les deux coexistent.
      const templates = await db.bulletinTemplate.findMany({
        where: templateWhere,
        orderBy: [{ level: 'asc' }, { source: 'asc' }],
        select: { id: true, level: true, mediaFileId: true, name: true, institutionId: true, source: true },
      })

      console.log(`[SUBJECTS] Found ${templates.length} primaire templates (institutionId: ${resolvedInstitutionId || 'ALL'})`)

      const templateSubjectsMap = new Map<string, typeof subjectsWithCount[number]>()

      for (const tpl of templates) {
        if (!tpl.mediaFileId) continue
        const mediaFile = await db.mediaFile.findUnique({ where: { id: tpl.mediaFileId } })
        if (!mediaFile?.data) continue

        try {
          const extracted = await extractSubjectsFromTemplate(mediaFile.data, tpl.level)
          console.log(`[SUBJECTS] Template level ${tpl.level} (${tpl.name}): ${extracted.length} subjects extracted`)

          for (const ext of extracted) {
            const normName = ext.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
            const key = `${ext.degree}_${normName}`

            if (!templateSubjectsMap.has(key)) {
              templateSubjectsMap.set(key, {
                id: `template_${key}`,
                name: ext.name,
                code: `TPL_${normName.substring(0, 15).toUpperCase()}_${ext.degree}`,
                coefficient: 1,
                maxTJ: ext.maxTJ,
                maxEX: ext.maxEX,
                maxTRIM: ext.maxTRIM,
                maxAnnuel: ext.maxAnnuel,
                title: ext.title,
                subtitle: ext.subtitle,
                domain: ext.title,
                degree: ext.degree,
                level: ext.level,
                grades: [],
                _count: { grades: 0 },
                gradeCount: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
              } as typeof subjectsWithCount[number])
            }
          }
        } catch (err) {
          console.warn(`[SUBJECTS] Failed to extract from template ${tpl.name}:`, err)
        }
      }

      // Merge: add template subjects that don't already exist in DB
      const existingNormNames = new Set(
        dbSubjects.map(s =>
          s.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
        )
      )

      for (const [, tplSubj] of templateSubjectsMap) {
        const normName = tplSubj.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
        if (!existingNormNames.has(normName)) {
          subjectsWithCount.push(tplSubj)
        }
      }

      // Re-sort: title → subtitle → name
      subjectsWithCount.sort((a, b) => {
        const ta = (a as { title?: string | null }).title || ''
        const tb = (b as { title?: string | null }).title || ''
        if (ta !== tb) return ta.localeCompare(tb)
        const sa = (a as { subtitle?: string | null }).subtitle || ''
        const sb = (b as { subtitle?: string | null }).subtitle || ''
        if (sa !== sb) return sa.localeCompare(sb)
        return (a as { name: string }).name.localeCompare((b as { name: string }).name)
      })

      console.log(`[SUBJECTS] DB subjects: ${dbSubjects.length}, Template subjects added: ${subjectsWithCount.length - dbSubjects.length}, Total: ${subjectsWithCount.length}`)
    }

    return NextResponse.json({ subjects: subjectsWithCount, institutionType })
  } catch (error) {
    console.error('Get subjects error:', error)
    return NextResponse.json(
      { error: 'Erreur lors de la récupération des matières' },
      { status: 500 }
    )
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const { name, code, coefficient, title, subtitle, domain, degree, level, maxTJ, maxEX, maxTRIM, maxAnnuel } = body

    if (!name || !code) {
      return NextResponse.json(
        { error: 'Nom et code requis' },
        { status: 400 }
      )
    }

    const existingSubject = await db.subject.findUnique({
      where: { code },
    })

    if (existingSubject) {
      return NextResponse.json(
        { error: 'Une matière avec ce code existe déjà' },
        { status: 409 }
      )
    }

    const subject = await db.subject.create({
      data: {
        name,
        code,
        coefficient: coefficient || 1,
        title: title ?? null,
        subtitle: subtitle ?? null,
        // Si domain n'est pas fourni mais title l'est, on utilise title comme domain (compatibilité arrière)
        domain: domain ?? title ?? null,
        degree: degree ?? null,
        level: level ?? null,
        maxTJ: maxTJ ?? null,
        maxEX: maxEX ?? null,
        maxTRIM: maxTRIM ?? null,
        maxAnnuel: maxAnnuel ?? null,
      },
    })

    return NextResponse.json({ subject }, { status: 201 })
  } catch (error) {
    console.error('Create subject error:', error)
    return NextResponse.json(
      { error: 'Erreur lors de la création de la matière' },
      { status: 500 }
    )
  }
}
