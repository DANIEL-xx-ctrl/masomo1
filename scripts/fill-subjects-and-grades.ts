#!/usr/bin/env npx tsx
/**
 * fill-subjects-and-grades.ts
 *
 * Remplit les matières depuis les templates bulletin (3ème et 4ème primaire)
 * et insère des notes pour tous les élèves de ces classes.
 *
 * Utilisation:
 *   DATABASE_URL="postgresql://..." npx tsx scripts/fill-subjects-and-grades.ts
 *
 * Ou simplement:
 *   bun run scripts/fill-subjects-and-grades.ts
 *
 * Le .env doit contenir DATABASE_URL pointant vers Neon PostgreSQL.
 */

import { db } from '../src/lib/db'
import * as XLSX from 'xlsx'
import * as ExcelJS from 'exceljs'

// ---- Types ----
interface TemplateSubject {
  name: string
  maxTJ: number
  maxEX: number
  maxTRIM: number
  maxAnnuel: number
  title: string | null
  subtitle: string | null
}

interface ClassInfo {
  id: string
  name: string
  level: string
  institutionId: string
}

// ---- Helpers ----
function normalizeText(s: string | null | undefined): string {
  if (!s) return ''
  return String(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.'',]/g, '')
    .trim()
}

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

// Random grade generator (50-95% of max)
function randomGrade(max: number): number {
  const pct = 0.50 + Math.random() * 0.45 // 50% to 95%
  return Math.round(max * pct * 10) / 10
}

// ---- Main ----
async function main() {
  console.log('=== Fill Subjects & Grades for 3ème and 4ème ===\n')

  // 1. Find bulletin templates for levels 3 and 4
  const templates = await db.bulletinTemplate.findMany({
    where: { level: { in: [3, 4] } },
    select: { id: true, name: true, level: true, mediaFileId: true, institutionId: true }
  })
  console.log(`Found ${templates.length} templates for levels 3 & 4`)
  if (templates.length === 0) {
    console.error('No templates found for levels 3 and 4. Upload them in Settings → Institution → Bulletin.')
    process.exit(1)
  }

  // 2. Parse each template to extract subjects
  const allSubjects = new Map<string, TemplateSubject & { level: number; institutionId: string }>()

  for (const tpl of templates) {
    if (!tpl.mediaFileId) { console.log(`Template ${tpl.name} (level ${tpl.level}): no mediaFileId`); continue }
    const mediaFile = await db.mediaFile.findUnique({ where: { id: tpl.mediaFileId } })
    if (!mediaFile?.data) { console.log(`Template ${tpl.name}: no mediaFile data`); continue }

    const buf = Buffer.from(mediaFile.data, 'base64')
    console.log(`\nParsing template: ${tpl.name} (level ${tpl.level})...`)

    // Load with ExcelJS to get BULLETIN sheet
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('BULLETIN')
    if (!ws) { console.log(`  No BULLETIN sheet found`); continue }

    // Parse BULLETIN rows to extract subjects with maxTJ
    // Structure: Row 11+ has course rows. Col A = subject name (formula), Col B = maxTJ
    // Domain headers (all caps, no col B number) are skipped.
    let currentTitle: string | null = null
    let currentSubtitle: string | null = null
    const subjects: TemplateSubject[] = []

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

      // Skip sous-total and maxima/totaux
      if (upperA.includes('SOUS-TOTAL') || upperA.includes('SOUS TOTAL') ||
          upperA.includes('MAXIMA') || upperA.includes('TOTAUX') ||
          upperA.includes('TOTAL')) {
        continue
      }

      // Detect domain headers (all caps, long text)
      if (upperA.includes('DOMAINE') || upperA.includes('DOMIANE')) {
        currentTitle = aStr.trim()
        continue
      }

      // Detect subtitle headers (all caps, known names)
      const isAllCaps = aStr === aStr.toUpperCase() && /[A-Z]/.test(aStr) && aStr.length > 3
      const bVal = row.getCell(2).value
      const bIsNumeric = typeof bVal === 'number' || (typeof bVal === 'object' && bVal !== null && 'result' in bVal)

      if (isAllCaps && !bIsNumeric) {
        // This is a subtitle (e.g., "FRANCAIS", "MATHEMATIQUES", "SCIENCES")
        if (!upperA.includes('DOMAINE') && !upperA.includes('DOMIANE')) {
          currentSubtitle = aStr.trim()
        }
        continue
      }

      // If col B is numeric, this is a course row
      if (bIsNumeric) {
        const maxTJ = toNum(bVal)
        if (maxTJ > 0) {
          const subjectName = aStr.trim()
          // Skip if already seen (duplicate)
          const normName = normalizeText(subjectName)
          if (!subjects.find(s => normalizeText(s.name) === normName)) {
            subjects.push({
              name: subjectName,
              maxTJ,
              maxEX: maxTJ * 2,
              maxTRIM: maxTJ * 4,
              maxAnnuel: maxTJ * 12,
              title: currentTitle,
              subtitle: currentSubtitle,
            })
          }
        }
      }
    }

    console.log(`  Extracted ${subjects.length} subjects`)
    for (const s of subjects) {
      console.log(`    ${s.name} | maxTJ=${s.maxTJ} | title=${s.title} | subtitle=${s.subtitle}`)
      const key = `${tpl.level}_${normalizeText(s.name)}`
      if (!allSubjects.has(key)) {
        allSubjects.set(key, { ...s, level: tpl.level, institutionId: tpl.institutionId })
      }
    }
  }

  console.log(`\nTotal unique subjects across templates: ${allSubjects.size}`)

  // 3. Create/update subjects in DB
  console.log('\n=== Creating/updating subjects in DB ===')
  let created = 0, updated = 0
  for (const subj of Array.from(allSubjects.values())) {
    const normName = normalizeText(subj.name)
    const code = `SUBJ_${normName.substring(0, 20).toUpperCase()}_${subj.level}`

    const existing = await db.subject.findFirst({
      where: { OR: [{ code }, { name: subj.name }] }
    })

    if (existing) {
      await db.subject.update({
        where: { id: existing.id },
        data: {
          maxTJ: subj.maxTJ,
          maxEX: subj.maxEX,
          maxTRIM: subj.maxTRIM,
          maxAnnuel: subj.maxAnnuel,
          title: subj.title,
          subtitle: subj.subtitle,
          level: 'primaire',
          degree: 'moyen', // 3ème & 4ème = "moyen"
        }
      })
      updated++
    } else {
      await db.subject.create({
        data: {
          name: subj.name,
          code,
          maxTJ: subj.maxTJ,
          maxEX: subj.maxEX,
          maxTRIM: subj.maxTRIM,
          maxAnnuel: subj.maxAnnuel,
          title: subj.title,
          subtitle: subj.subtitle,
          level: 'primaire',
          degree: 'moyen',
        }
      })
      created++
    }
  }
  console.log(`Subjects: ${created} created, ${updated} updated`)

  // 4. Find classes for levels 3 and 4
  console.log('\n=== Finding classes for 3ème and 4ème ===')
  const allClasses = await db.class.findMany({
    select: { id: true, name: true, level: true, institutionId: true }
  })

  // Detect level from class name
  const detectLevel = (name: string, level: string | null): number => {
    const base = (name + ' ' + (level || '')).toLowerCase()
    const m = base.match(/(\d)[èe]me/) || base.match(/(\d)/)
    return m ? parseInt(m[1], 10) : 0
  }

  const targetClasses = allClasses.filter(c => {
    const lvl = detectLevel(c.name, c.level)
    return lvl === 3 || lvl === 4
  })

  console.log(`Found ${targetClasses.length} classes for levels 3 & 4:`)
  for (const c of targetClasses) {
    const lvl = detectLevel(c.name, c.level)
    const count = await db.student.count({ where: { classId: c.id, status: 'active' }})
    console.log(`  ${c.name} (level ${lvl}) — ${count} students`)
  }

  if (targetClasses.length === 0) {
    console.error('No classes found for levels 3 and 4.')
    process.exit(1)
  }

  // 5. Delete existing grades for students in these classes
  console.log('\n=== Deleting existing grades ===')
  let totalDeleted = 0
  for (const cls of targetClasses) {
    const students = await db.student.findMany({
      where: { classId: cls.id, status: 'active' },
      select: { id: true }
    })
    for (const s of students) {
      const result = await db.grade.deleteMany({
        where: { studentId: s.id, schoolYear: '2024-2025' }
      })
      totalDeleted += result.count
    }
  }
  console.log(`Deleted ${totalDeleted} existing grades`)

  // 6. Insert new grades for each student
  console.log('\n=== Inserting new grades ===')
  const schoolYear = '2024-2025'
  const gradeTypes = [
    { type: '1ère période', trimester: '1er', isExam: false },
    { type: '2ème période', trimester: '1er', isExam: false },
    { type: 'examen', trimester: '1er', isExam: true },
    { type: '3ème période', trimester: '2eme', isExam: false },
    { type: '4ème période', trimester: '2eme', isExam: false },
    { type: 'examen', trimester: '2eme', isExam: true },
    { type: '5ème période', trimester: '3eme', isExam: false },
    { type: '6ème période', trimester: '3eme', isExam: false },
    { type: 'examen', trimester: '3eme', isExam: true },
  ]

  let totalInserted = 0
  for (const cls of targetClasses) {
    const lvl = detectLevel(cls.name, cls.level)
    const students = await db.student.findMany({
      where: { classId: cls.id, status: 'active' },
      select: { id: true, lastName: true, firstName: true }
    })

    // Get subjects for this level
    const subjectsForLevel = Array.from(allSubjects.values()).filter(s => s.level === lvl)

    console.log(`\n  ${cls.name} (level ${lvl}): ${students.length} students, ${subjectsForLevel.length} subjects`)

    for (const student of students) {
      for (const subj of subjectsForLevel) {
        // Find the DB subject
        const normName = normalizeText(subj.name)
        const code = `SUBJ_${normName.substring(0, 20).toUpperCase()}_${subj.level}`
        const dbSubject = await db.subject.findFirst({
          where: { OR: [{ code }, { name: subj.name }] }
        })
        if (!dbSubject) continue

        for (const gt of gradeTypes) {
          const max = gt.isExam ? subj.maxEX : subj.maxTJ
          if (max <= 0) continue

          const value = randomGrade(max)
          await db.grade.create({
            data: {
              studentId: student.id,
              subjectId: dbSubject.id,
              classId: cls.id,
              value: Number(value),
              maxValue: Number(max),
              type: String(gt.type),
              trimester: String(gt.trimester),
              schoolYear: String(schoolYear),
            } as any
          })
          totalInserted++
        }
      }
    }
  }

  console.log(`\n=== DONE ===`)
  console.log(`Total grades inserted: ${totalInserted}`)
  console.log(`Students and avatars: preserved (unchanged)`)
}

main()
  .catch(e => { console.error('Error:', e); process.exit(1) })
  .finally(async () => { await db.$disconnect() })
