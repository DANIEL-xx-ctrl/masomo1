import { db } from '@/lib/db'

/** Max total annuel pour le calcul des pourcentages de proclamation. */
export const ANNUAL_MAX_TOTAL = 3600

export interface ProclamationFilterOptions {
  schoolYear: string
  period?: string
  trimester?: string | null
  semester?: string | null
  classId?: string | null
  studentIds?: string[] | null
}

export interface ProclamationApplyOptions {
  selectedStudentIds?: string[]
}

function getPeriodLabel(
  period: string,
  trimester?: string | null,
  semester?: string | null
): string {
  if (period === 'semester' || semester) {
    const sem = semester || '1'
    return sem === '2' ? '2ème Semestre' : '1er Semestre'
  }
  const tri = trimester || '1'
  if (tri === '2') return '2ème Trimestre'
  if (tri === '3') return '3ème Trimestre'
  return '1er Trimestre'
}

function getMentionAndAppreciation(average: number): {
  mention: string
  appreciation: string
} {
  if (average >= 16) {
    return { mention: 'Très Bien', appreciation: 'Excellent travail, félicitations' }
  }
  if (average >= 14) {
    return { mention: 'Bien', appreciation: 'Bon travail, continuez ainsi' }
  }
  if (average >= 12) {
    return { mention: 'Assez Bien', appreciation: 'Travail satisfaisant' }
  }
  if (average >= 10) {
    return { mention: 'Passable', appreciation: 'Résultats justes, peut mieux faire' }
  }
  return { mention: 'Insuffisant', appreciation: 'Travail insuffisant, efforts requis' }
}

function recomputeStats(entries: any[], existingStats?: any) {
  const totalStudents = entries.length
  const passedCount = entries.filter((e) => Number(e?.average ?? 0) >= 10).length
  const failedCount = Math.max(0, totalStudents - passedCount)
  const successRate =
    totalStudents > 0 ? Number(((passedCount / totalStudents) * 100).toFixed(1)) : 0
  const classAverage =
    totalStudents > 0
      ? Number(
          (
            entries.reduce((acc, e) => acc + Number(e?.average ?? 0), 0) /
            totalStudents
          ).toFixed(2)
        )
      : 0

  return {
    ...(existingStats && typeof existingStats === 'object' ? existingStats : {}),
    totalStudents,
    passedCount,
    failedCount,
    successRate,
    classAverage,
  }
}

export async function getProclamationData(
  request: Request,
  options: ProclamationFilterOptions
) {
  const { searchParams } = new URL(request.url)
  const institutionId = searchParams.get('institutionId')
  const period = options.period || 'trimester'
  const periodLabel = getPeriodLabel(period, options.trimester, options.semester)

  const prismaAny = db as unknown as Record<string, any>

  let institution: { id?: string; name?: string; institutionType?: string | null } | null = null
  if (prismaAny.institution && typeof prismaAny.institution.findFirst === 'function') {
    institution = await prismaAny.institution.findFirst({
      where: institutionId ? { id: institutionId } : undefined,
      select: { id: true, name: true, institutionType: true },
    })
  }

  let classLabel = 'Toutes les classes'
  if (options.classId && prismaAny.class && typeof prismaAny.class.findUnique === 'function') {
    const cls = await prismaAny.class.findUnique({
      where: { id: options.classId },
      select: { name: true },
    })
    if (cls?.name) {
      classLabel = cls.name
    }
  }

  // Récupération éventuelle des bulletins / notes si le modèle existe dans Prisma
  const rawEntries: any[] = []
  try {
    if (prismaAny.bulletin && typeof prismaAny.bulletin.findMany === 'function') {
      const whereClause: Record<string, any> = {}
      if (options.schoolYear) whereClause.schoolYear = options.schoolYear
      if (options.classId) whereClause.classId = options.classId
      if (options.studentIds && options.studentIds.length > 0) {
        whereClause.studentId = { in: options.studentIds }
      }

      const bulletins = await prismaAny.bulletin.findMany({
        where: whereClause,
        include: {
          student: true,
          class: true,
        },
      })

      for (const b of bulletins) {
        const average = Number(b?.average ?? b?.moyenne ?? 0)
        const percentage = Number(b?.percentage ?? (average / 20) * 100)
        const { mention, appreciation } = getMentionAndAppreciation(average)
        const fullName = String(b?.student?.name ?? b?.studentName ?? '').trim()
        const parts = fullName.split(/\s+/).filter(Boolean)
        const lastName = String(b?.student?.lastName ?? parts[0] ?? 'Élève')
        const firstName = String(
          b?.student?.firstName ?? (parts.length > 1 ? parts.slice(1).join(' ') : '')
        )

        rawEntries.push({
          id: String(b?.id ?? ''),
          studentId: String(b?.studentId ?? b?.student?.id ?? b?.id ?? ''),
          lastName,
          firstName,
          className: String(b?.class?.name ?? b?.className ?? classLabel),
          average,
          percentage,
          mention: b?.mention || mention,
          appreciation: b?.appreciation || appreciation,
        })
      }
    }
  } catch (err) {
    console.warn('[getProclamationData] Fallback empty entries:', err)
  }

  // Tri décroissant par moyenne et attribution du rang
  rawEntries.sort((a, b) => Number(b.average ?? 0) - Number(a.average ?? 0))
  const entries = rawEntries.map((entry, index) => ({
    ...entry,
    rank: index + 1,
  }))

  const stats = recomputeStats(entries)

  return {
    institution,
    params: {
      schoolYear: options.schoolYear,
      period,
      trimester: options.trimester ?? null,
      semester: options.semester ?? null,
      classId: options.classId ?? null,
      periodLabel,
      classLabel,
    },
    entries,
    stats,
  }
}

export async function applyProclamationFilters(
  data: any,
  filters?: ProclamationApplyOptions
) {
  if (!data || typeof data !== 'object') {
    return data
  }

  let entries: any[] = Array.isArray(data.entries) ? data.entries : []
  const selectedIds = Array.isArray(filters?.selectedStudentIds)
    ? filters.selectedStudentIds.map((id) => String(id).trim()).filter(Boolean)
    : []

  if (selectedIds.length > 0) {
    const idSet = new Set(selectedIds)
    entries = entries.filter((entry) => {
      const candidateId = String(entry?.studentId ?? entry?.id ?? '').trim()
      return candidateId && idSet.has(candidateId)
    })
  }

  entries = entries.map((entry, index) => ({
    ...entry,
    rank: index + 1,
  }))

  data.entries = entries
  data.stats = recomputeStats(entries, data.stats)

  return data
}

/**
 * Applique le rang en gérant les égalités (tie-breaking).
 * Les entries doivent avoir un champ `total`. Les entries avec le même
 * total reçoivent le même rang.
 */
export function applyTieRanks<T extends { total: number; rank?: number }>(
  entries: T[]
): T[] {
  if (!entries || entries.length === 0) return entries

  const sorted = [...entries].sort((a, b) => b.total - a.total)

  let currentRank = 1
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i].total === sorted[i - 1].total) {
      // Same total → same rank
      sorted[i].rank = sorted[i - 1].rank
    } else {
      sorted[i].rank = currentRank
    }
    currentRank++
  }

  return sorted
}
