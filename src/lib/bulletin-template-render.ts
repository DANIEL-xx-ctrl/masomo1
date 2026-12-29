
/**
 * Bulletin Template Render — Génère un bulletin rempli à partir d'un
 * template Excel uploadé par promotion.
 *
 * Flux :
 *   1. findTemplateForStudent(studentId) → trouve le BulletinTemplate
 *      correspondant au niveau (1-12) de la classe de l'élève.
 *   2. renderBulletinFromTemplate({ studentId, classId, schoolYear })
 *      → charge le MediaFile (xlsx base64), trouve la bonne feuille LISTE,
 *      efface les lignes de données (rows 3+), insère UNE ligne avec
 *      l'identité de l'élève + ses notes placées dans les colonnes
 *      correspondant aux en-têtes de cours.
 *      → renvoie un Buffer xlsx prêt à l'export.
 *
 * Feuille LISTE (format BULLETINSENTETES.xlsx) :
 *   - Row 1 : en-têtes identité (cols 1-11) + noms matières (col 12+,
 *             une matière tous les 9 colonnes)
 *   - Row 2 : labels période/examen (1er, 2èP, EX, 3èP, 4èP, EX, 5èP, 6èP, EX)
 *   - Row 3+ : une ligne par élève
 *
 * Mapping des 9 colonnes d'une matière vers (trimester, type) :
 *   index 0 → T1, 1ère période
 *   index 1 → T1, 2ème période
 *   index 2 → T1, examen
 *   index 3 → T2, 1ère période
 *   index 4 → T2, 2ème période
 *   index 5 → T2, examen
 *   index 6 → T3, 1ère période
 *   index 7 → T3, 2ème période
 *   index 8 → T3, examen
 */

import * as XLSX from 'xlsx'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { db } from '@/lib/db'
import { detectLevel, levelLabel } from '@/lib/bulletin-parser'
import { ensureBulletinTemplateSourceColumn } from '@/lib/ensure-bulletin-source'

// ---- Types ----

export interface RenderResult {
  /** Buffer du fichier xlsx modifié (prêt pour export Excel ou conversion PDF/Word). */
  buffer: Buffer
  /** Nom de feuille LISTE utilisée. */
  sheetName: string
  /** Niveau (1-12) détecté pour l'élève. */
  level: number
  /** Template utilisé. */
  templateId: string
  templateName: string
  /** Nombre de matières détectées dans la feuille LISTE. */
  subjectsCount: number
  /** Nombre de notes insérées pour l'élève. */
  gradesInserted: number
  /** Total obtenu annuel (TOTAUX col V) — lu directement depuis le bulletin rendu. */
  annualTotal: number
  /** Max annuel (MAXIMA col U) — lu directement depuis le bulletin rendu. */
  annualMax: number
}

export interface RenderError {
  error: string
  code: 'NO_TEMPLATE' | 'NO_STUDENT' | 'NO_CLASS' | 'NO_LEVEL' | 'NO_LISTE_SHEET' | 'NO_MEDIAFILE'
}

// ---- Helpers ----

/** Post-traite un buffer xlsx pour ajouter `<calcPr fullCalcOnLoad="1"/>`
 *  dans workbook.xml. SheetJS (community) n'écrit PAS cet attribut — il faut
 *  le faire à la main en dézippant le xlsx, modifiant le XML, puis re-zippant.
 *
 *  Pourquoi c'est critique :
 *    - SheetJS ne calcule PAS les formules — il garde les valeurs cachées (.v)
 *      telles quelles.
 *    - Après modification de LISTE + BULLETIN!I3, les 247 formules VLOOKUP ont
 *      des valeurs cachées STALE (de l'ancien élève).
 *    - Sans fullCalcOnLoad, Excel peut afficher les valeurs stale jusqu'à ce
 *      que l'utilisateur appuie sur F9.
 *    - Avec fullCalcOnLoad, Excel ET LibreOffice recalculent toutes les
 *      formules à l'ouverture du fichier → valeurs correctes immédiatement.
 */
async function addFullCalcOnLoad(xlsxBuffer: Buffer): Promise<Buffer> {
  try {
    const zip = await JSZip.loadAsync(xlsxBuffer)
    const wbXmlFile = zip.file('xl/workbook.xml')
    if (!wbXmlFile) return xlsxBuffer

    let xml = await wbXmlFile.async('string')

    // Si calcPr est déjà présent, on le remplace
    if (/<calcPr[^>]*\/>/.test(xml)) {
      xml = xml.replace(/<calcPr[^>]*\/>/, '<calcPr fullCalcOnLoad="1" calcMode="auto"/>')
    } else if (/<calcPr[^>]*>.*?<\/calcPr>/.test(xml)) {
      xml = xml.replace(/<calcPr[^>]*>.*?<\/calcPr>/, '<calcPr fullCalcOnLoad="1" calcMode="auto"/>')
    } else {
      // Pas de calcPr — on l'insère avant </workbook>
      // On l'insère après <sheets>...</sheets> pour être sûr d'être au bon endroit
      const sheetsClose = '</sheets>'
      if (xml.includes(sheetsClose)) {
        xml = xml.replace(
          sheetsClose,
          sheetsClose + '<calcPr fullCalcOnLoad="1" calcMode="auto"/>'
        )
      } else {
        // Fallback : avant </workbook>
        xml = xml.replace(/<\/workbook>/, '<calcPr fullCalcOnLoad="1" calcMode="auto"/></workbook>')
      }
    }

    zip.file('xl/workbook.xml', xml)
    const outBuf = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    })
    return Buffer.from(outBuf)
  } catch (err) {
    console.warn('[BULLETIN_RENDER] addFullCalcOnLoad failed:', err instanceof Error ? err.message : err)
    // En cas d'erreur, on retourne le buffer original — le fichier reste
    // utilisable, juste sans recalcul auto.
    return xlsxBuffer
  }
}

/** Convertit un numéro de colonne (1-based) en lettre Excel (A, B, ..., Z, AA, ...). */
function colNumberToLetter(num: number): string {
  let result = ''
  let n = num
  while (n > 0) {
    const rem = (n - 1) % 26
    result = String.fromCharCode(65 + rem) + result
    n = Math.floor((n - 1) / 26)
  }
  return result
}

/** Convertit une lettre de colonne Excel en numéro (1-based). */
function colLetterToNumber(letter: string): number {
  let result = 0
  for (let i = 0; i < letter.length; i++) {
    result = result * 26 + (letter.charCodeAt(i) - 64)
  }
  return result
}

/** Recalcule les formules VLOOKUP de la feuille BULLETIN en utilisant les
 *  données fraîchement insérées dans la feuille LISTE.
 *
 *  Pourquoi : ni ExcelJS ni SheetJS ne calculent les formules. Après avoir
 *  modifié LISTE + BULLETIN!I3, les valeurs cachées des 247 formules VLOOKUP
 *  sont STALE (elles reflètent l'ancien élève du template). Cette fonction
 *  parcourt chaque cellule de BULLETIN, détecte les formules VLOOKUP,
 *  recherche la valeur dans LISTE, et met à jour le `.result` de la cellule.
 *
 *  Pattern géré :
 *    =IF(I3<>"",VLOOKUP(I3,LISTE!A3:HP72,N,FALSE),"")
 *    =IF(I3<>"",VLOOKUP(I3,LISTE!$A$3:$HP$72,N,FALSE),"")
 *
 *  Sans cette fonction :
 *    - L'aperçu HTML (ExcelJS) affiche des valeurs stale
 *    - L'export Word (html-to-docx) affiche des valeurs stale
 *    - Sur Vercel (pas de LibreOffice), l'aperçu et le PDF sont cassés
 */
function recalculateBulletinFormulas(
  wb: ExcelJS.Workbook,
  listeSheetName: string,
  bulletinSheetName: string,
): void {
  const listeWs = wb.getWorksheet(listeSheetName)
  const bulletinWs = wb.getWorksheet(bulletinSheetName)
  if (!listeWs || !bulletinWs) {
    console.warn('[RECALC] LISTE or BULLETIN worksheet not found')
    return
  }

  // Récupérer la clé de recherche (BULLETIN!I3 = nom de l'élève)
  const i3Cell = bulletinWs.getCell('I3')
  let lookupValue: string
  if (i3Cell.value === null || i3Cell.value === undefined) {
    console.warn('[RECALC] BULLETIN!I3 is empty — no lookup value')
    return
  }
  if (typeof i3Cell.value === 'object' && 'formula' in i3Cell.value) {
    // I3 a une formule (ne devrait pas, on l'a remplacée par une valeur)
    lookupValue = String((i3Cell.value as { result?: unknown }).result || '')
  } else {
    lookupValue = String(i3Cell.value)
  }
  if (!lookupValue) {
    console.warn('[RECALC] BULLETIN!I3 lookup value is empty string')
    return
  }
  console.log(`[RECALC] Lookup value (I3): "${lookupValue}"`)

  // Regex pour parser VLOOKUP(I3,LISTE!A3:HP72,N,FALSE) ou avec $ absolus
  // Groupes : 1=startCol, 2=startRow, 3=endCol, 4=endRow, 5=colIndex
  const vlookupRegex = /VLOOKUP\([^,]+,\s*LISTE!\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)\s*,\s*(\d+)\s*,\s*(?:FALSE|0|true|1)\s*\)/i

  let recalculated = 0
  let totalFormulas = 0

  // Parcourir chaque cellule de BULLETIN
  bulletinWs.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (
        cell.value !== null &&
        cell.value !== undefined &&
        typeof cell.value === 'object' &&
        'formula' in cell.value
      ) {
        totalFormulas++
        const formulaObj = cell.value as { formula: string; result?: unknown }
        const formula = formulaObj.formula || ''

        // Vérifier si c'est un IF avec VLOOKUP
        const match = formula.match(vlookupRegex)
        if (!match) return

        const startCol = match[1] // ex: "A"
        const startRow = parseInt(match[2], 10) // ex: 3
        const colIndex = parseInt(match[5], 10) // ex: 8 (1-based, relatif au début de la plage)

        // Calculer la colonne de retour :
        // La plage commence à startCol, le VLOOKUP retourne la colonne à
        // l'offset colIndex-1 depuis startCol.
        const startColNum = colLetterToNumber(startCol)
        const returnColNum = startColNum + colIndex - 1
        const returnColLetter = colNumberToLetter(returnColNum)

        // Chercher lookupValue dans la colonne startCol de LISTE (rows startRow → endRow)
        let result: unknown = ''
        for (let r = startRow; r <= listeWs.rowCount; r++) {
          const lookupCell = listeWs.getCell(`${startCol}${r}`)
          let cellValue: string
          if (lookupCell.value === null || lookupCell.value === undefined) {
            continue
          }
          if (typeof lookupCell.value === 'object' && 'formula' in lookupCell.value) {
            cellValue = String((lookupCell.value as { result?: unknown }).result || '')
          } else {
            cellValue = String(lookupCell.value)
          }
          if (cellValue.trim() === lookupValue.trim()) {
            // Trouvé ! Récupérer la valeur de retour
            const returnCell = listeWs.getCell(`${returnColLetter}${r}`)
            if (returnCell.value === null || returnCell.value === undefined) {
              result = ''
            } else if (typeof returnCell.value === 'object' && 'formula' in returnCell.value) {
              result = (returnCell.value as { result?: unknown }).result || ''
            } else {
              result = returnCell.value
            }
            break
          }
        }

        // Mettre à jour le résultat caché de la cellule
        formulaObj.result = result

        // ⚠ CRITIQUE : Remplacer la formule par sa valeur calculée.
        // ExcelJS ne préserve pas toujours le `.result` quand on écrit le
        // buffer — le rendu HTML (renderExcelToHtmlFragment) peut alors
        // afficher les valeurs STALE du template original au lieu des
        // valeurs recalculées.
        // En remplaçant la cellule par une valeur simple (sans formule),
        // on garantit que le preview HTML affiche les bonnes données.
        // L'utilisateur qui ouvre le fichier dans Excel verra les valeurs
        // directement (pas besoin de F9).
        cell.value = result as string | number | boolean | null

        recalculated++
      }
    })
  })

  console.log(`[RECALC] Recalculated ${recalculated} VLOOKUP formulas out of ${totalFormulas} total formulas in BULLETIN`)
}

/** Détecte le numéro de niveau (1-12) à partir du nom de classe. */
function detectClassLevel(className: string, classLevel?: string | null): number {
  // Priorité au nom de classe (ex: "4ème ANNEE")
  if (className) {
    const l = detectLevel(className)
    if (l > 0) return l
  }
  if (classLevel) {
    const l = detectLevel(classLevel)
    if (l > 0) return l
  }
  return 0
}

/** Trouve la feuille LISTE pour un niveau donné.
 *  Patterns testés (par ordre de priorité) :
 *    - "LISTE 1ère", "LISTE 2è", "LISTE 3è", "LISTE 4è", "LISTE 5è", "LISTE 6è"
 *    - "LISTE 1", "LISTE 2", ... (format alternatif)
 *    - "LISTE" (single sheet)
 *    - "BULLETIN" (fallback si le template ne contient qu'une feuille bulletin)
 *    - première feuille du classeur
 */
function findListeSheet(sheetNames: string[], level: number): string {
  // Pretty level label suffixes commonly used in BULLETINSENTETES.xlsx
  const levelSuffixes = [
    `LISTE ${level}ère`,
    `LISTE ${level}è`,
    `LISTE ${level}eme`,
    `LISTE ${level}ème`,
    `LISTE ${level}eme`,
    `LISTE ${level}`,
    `LISTE ${level}ER`,
    `LISTE ${level}ERE`,
  ]
  for (const candidate of levelSuffixes) {
    const found = sheetNames.find((n) => n.toUpperCase() === candidate.toUpperCase())
    if (found) return found
  }
  // Loose match: any sheet starting with "LISTE"
  const anyListe = sheetNames.find((n) => n.toUpperCase().startsWith('LISTE'))
  if (anyListe) return anyListe
  // Fallback BULLETIN sheet
  const bulletin = sheetNames.find((n) => n.toUpperCase() === 'BULLETIN')
  if (bulletin) return bulletin
  // Last resort: first sheet
  return sheetNames[0]
}

/** Extrait le nom de matière du header brut.
 *  Headers de LISTE 1ère : "DOMAINE DES LANGUES-LANGUES CONGOLAISES-Expression 0rale"
 *  → on garde le dernier segment après '-' comme nom de matière.
 *  Headers de LISTE 4è : "Exp. Orale & Vocabulaire" (pas de tiret) → on garde tel quel.
 */
function extractSubjectName(rawHeader: string): string {
  const s = String(rawHeader).trim()
  if (!s) return ''
  // Si la cellule contient '-' comme séparateur hiérarchique, on prend le dernier segment
  if (s.includes('-')) {
    const segments = s.split('-').map((seg) => seg.trim()).filter(Boolean)
    if (segments.length > 0) return segments[segments.length - 1]
  }
  return s
}

/** Normalise un nom pour la comparaison (minuscules, sans accents, sans espaces superflues). */
function normalizeName(s: string | null | undefined): string {
  if (!s) return ''
  return String(s)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents
    .replace(/\s+/g, ' ')
    .replace(/[.'',]/g, '') // strip punctuation that varies
    .trim()
}


/** Normalise un LIBELLÉ DE LIGNE du bulletin pour la comparaison :
 *  majuscules, sans accents (É→E), espaces superflus réduits, ponctuation variable
 *  retirée. « MAXIMA GÉNÉRAUX », « Maxima generaux », « MAXIMA GENERAL »
 *  et « MAXIMA GENERAUX » deviennent tous «MAXIMA GENERAUX».
 *  ⚠ CRITIQUE : les libellés des templates Excel utilisent parfois des
 *  accents (« GÉNÉRAUX »). Une comparaison toUpperCase().includes('GENERAUX')
 *  ÉCHOUE sur « GÉNÉRAUX » (É ≠ E) → la ligne MAXIMA n'est jamais remplie
 *  et le bulletin affiche les valeurs erronées du template d'origine. */
function normalizeLabel(s: string | null | undefined): string {
  if (!s) return ''
  return String(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents (É→E, È→E…)
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/[.:'']/g, '') // strip punctuation that varies
    .trim()
}

/** Clé canonique d'une note, insensible aux accents et aux variantes d'écriture. */
function canonicalGradeKey(trimester: unknown, type: unknown): string {
  const clean = (v: unknown) =>
    String(v ?? '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()
  const tr = clean(trimester)
  const ty = clean(type)
  let trimesterKey = tr
  if (tr.includes('1') || tr.includes('premier')) trimesterKey = '1er'
  else if (tr.includes('2') || tr.includes('deuxieme')) trimesterKey = '2eme'
  else if (tr.includes('3') || tr.includes('troisieme')) trimesterKey = '3eme'
  let typeKey = ty
  const periodMatch = ty.match(/(?:^|\D)([1-6])(?:\D|$)/)
  if (ty.includes('exam') || ty === 'ex') {
    typeKey = 'examen'
  } else if (periodMatch && (ty.includes('periode') || ty.includes('period') || /^p[1-6]$/.test(ty.replace(/\s/g, '')))) {
    const n = periodMatch[1]
    typeKey = n === '1' ? '1\u00e8re p\u00e9riode' : `${n}\u00e8me p\u00e9riode`
  }
  return `${trimesterKey}|${typeKey}`.normalize('NFC')
}

// ---- Types internes ----

interface SubjectColumn {
  /** Nom brut du header (ex: "DOMAINE DES LANGUES-LANGUES CONGOLAISES-Expression 0rale"). */
  rawHeader: string
  /** Nom extrait (dernier segment). */
  subjectName: string
  /** Index de la première colonne (0-based) parmi les 9 colonnes de la matière. */
  startCol: number
}

/** Détecte les colonnes de matières dans la row 1 (header). */
function identifySubjectColumns(headerRow: unknown[]): SubjectColumn[] {
  const subjects: SubjectColumn[] = []
  const startCol = 11 // 0-based ; col 12 Excel = index 11
  let current: SubjectColumn | null = null
  let columnPositionInSubject = 0

  for (let col = startCol; col < headerRow.length; col++) {
    const raw = headerRow[col]
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      // Cellule vide : on continue (matière multi-colonnes — seule la 1ère colonne a le nom)
      columnPositionInSubject++
      continue
    }
    const rawHeader = String(raw).trim()
    const normalized = rawHeader.toLowerCase()
    // Terminator : "classement" ou "proclamation" → on arrête
    if (normalized.includes('classement') || normalized.includes('proclam')) {
      if (current) subjects.push(current)
      current = null
      break
    }
    // Nouvelle matière si on est à la position 9 (fin du groupe précédent)
    // ou si le header est différent du précédent ET non-vide.
    if (columnPositionInSubject >= 9 || !current || (current && rawHeader !== current.rawHeader && columnPositionInSubject > 0)) {
      if (current) subjects.push(current)
      current = {
        rawHeader,
        subjectName: extractSubjectName(rawHeader),
        startCol: col,
      }
      columnPositionInSubject = 0
    } else if (!current) {
      current = { rawHeader, subjectName: extractSubjectName(rawHeader), startCol: col }
      columnPositionInSubject = 0
    }
    columnPositionInSubject++
  }
  if (current) subjects.push(current)
  return subjects
}

/** Trouve les matières DB qui correspondent au nom extrait du header.
 *  Gère les headers composés avec "&" (ex: "Exp. Orale & Vocabulaire")
 *  en splittant et en matchant chaque sous-nom séparément.
 *  Renvoie un tableau (possiblement plusieurs matières si header composé). */
async function matchSubjectsToDb(
  subjectName: string,
  rawHeader: string,
  institutionId: string,
  subjectCache: Map<string, { id: string; name: string; title: string | null; subtitle: string | null }[]>
): Promise<{ id: string; name: string; title: string | null; subtitle: string | null }[]> {
  // Utilise le cache pour éviter de requêter la DB à chaque matière
  let subjects = subjectCache.get(institutionId)
  if (!subjects) {
    const all = await db.subject.findMany({
      where: { OR: [{ level: 'primaire' }, { level: null }, { level: 'secondaire' }] },
      select: { id: true, name: true, title: true, subtitle: true },
    })
    subjects = all as { id: string; name: string; title: string | null; subtitle: string | null }[]
    subjectCache.set(institutionId, subjects)
  }

  // Helper : normalise en remplaçant 0 → o (typo "Expression 0rale")
  // ⚠ CASE-SENSITIVE : ne PAS lowercaser. On normalise seulement les
  // accents et la ponctuation. Ainsi "Expression orale" (o minuscule)
  // et "Expression Orale" (O majuscule) sont traités comme DIFFÉRENTS.
  const norm = (s: string | null | undefined) => {
    if (!s) return ''
    return String(s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // strip accents
      .replace(/\s+/g, ' ')
      .replace(/[.'',]/g, '') // strip punctuation
      .replace(/0/g, 'o') // typo fix
      .trim()
  }

  /** Match TOUTES les matières DB correspondantes (ex: deux "Expression Orale"). */
  const matchAll = (queryName: string): { id: string; name: string; title: string | null; subtitle: string | null }[] => {
    const target = norm(queryName)
    if (!target) return []

    // 1. Match exact sur le nom (normalisé, avec 0→o) — peut matcher plusieurs
    const exacts = subjects!.filter((s) => norm(s.name) === target)
    if (exacts.length > 0) return exacts

    // 2. Match permissif : "exp orale" ≈ "expression orale"
    //    Soit par inclusion stricte, soit par préfixe (pour "Exp." vs "Expression").
    const permissifs = subjects!.filter((s) => {
      const sName = norm(s.name)
      if (!sName || sName.length < 3) return false
      // Égalité
      if (sName === target) return true
      // Inclusion dans un sens ou l'autre
      if (sName.length >= 4 && target.includes(sName)) return true
      if (target.length >= 4 && sName.includes(target)) return true
      // Préfixe du premier mot : "exp" prefix of "expression"
      // (pour les abréviations "Exp." → "Expression", "Conjug." → "Conjugaison", "Orth." → "Orthographe")
      const targetFirstWord = target.split(' ')[0]
      const sNameFirstWord = sName.split(' ')[0]
      if (targetFirstWord.length >= 3 && sNameFirstWord.startsWith(targetFirstWord)) {
        // Et le reste du target doit être proche du reste du sName
        const targetRest = target.split(' ').slice(1).join(' ')
        const sNameRest = sName.split(' ').slice(1).join(' ')
        if (!targetRest || !sNameRest) return true
        if (sNameRest === targetRest || sNameRest.includes(targetRest) || targetRest.includes(sNameRest)) return true
      }
      // Si target est un préfixe de sName au début (ex: "conjug" prefix of "conjugaison")
      if (target.length >= 4 && sName.startsWith(target)) return true
      return false
    })
    return permissifs
  }

  // Split sur "&" et "-" pour les headers composés.
  // IMPORTANT : on utilise rawHeader (header brut complet) et non subjectName
  // (qui peut être tronqué au dernier segment par extractSubjectName, par ex.
  // "Exp. Orale - Récit - Voc." → "Voc." — ce qui ne matcherait rien).
  const splitAndMatch = (rawName: string): string[] => {
    if (rawName.includes('&')) {
      return rawName.split('&').map((s) => s.trim()).filter(Boolean)
    }
    // Pour les headers avec " - " ou "- " comme séparateur de matières,
    // on splitte aussi — mais en excluant les cas où "-" est dans un mot
    // composé (ex: "SOUS-TOTAL", "LECT-ECRIT"). On ne split que si le "-"
    // est entouré d'espaces OU si "- " est en préfixe d'un mot.
    if (rawName.includes(' - ')) {
      return rawName.split(' - ').map((s) => s.trim()).filter(Boolean)
    }
    return [rawName]
  }
  // Pour "LECT-ECRIT EN LANGUES CONGOLAISES" (pas de " - "), on ne splitte
  // pas et on essaie de matcher le header brut entier.
  const subNames = splitAndMatch(rawHeader)
  const matches: { id: string; name: string; title: string | null; subtitle: string | null }[] = []
  const seenIds = new Set<string>()

  /** Ajoute toutes les matières matchées (sans doublons par id). */
  const addMatches = (matched: { id: string; name: string; title: string | null; subtitle: string | null }[]) => {
    for (const m of matched) {
      if (!seenIds.has(m.id)) { matches.push(m); seenIds.add(m.id) }
    }
  }

  if (subNames.length === 0) {
    addMatches(matchAll(rawHeader))
  } else {
    for (const subName of subNames) {
      addMatches(matchAll(subName))
    }
  }

  // Fallback : si aucun match via sub-names, essayer le header brut entier
  if (matches.length === 0) {
    addMatches(matchAll(rawHeader))
  }

  // Fallback : si toujours rien, essayer via les segments hiérarchiques "-"
  // (ex: "DOMAINE DES LANGUES-LANGUES CONGOLAISES-Expression 0rale")
  if (matches.length === 0 && rawHeader.includes('-')) {
    const segments = rawHeader.split('-').map((s) => s.trim()).filter(Boolean)
    if (segments.length >= 2) {
      const possibleSubtitle = segments[segments.length - 2]
      const possibleName = segments[segments.length - 1]
      const subNorm = norm(possibleSubtitle)
      const nameNorm = norm(possibleName)
      const candidates = subjects!.filter((s) => {
        const sSub = norm(s.subtitle)
        const sName = norm(s.name)
        return sSub && sSub === subNorm && (sName === nameNorm || sName.includes(nameNorm) || nameNorm.includes(sName))
      })
      addMatches(candidates)
    }
  }

  return matches
}

/** Convertit une valeur cellule en nombre si possible. */
function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return isNaN(v) ? null : v
  const s = String(v).trim().replace(',', '.')
  const n = parseFloat(s)
  return isNaN(n) ? null : n
}

// ---- API publique ----

/**
 * Sélection du modèle d'un niveau — PRIORITÉ aux modèles ORIGINAUX
 * (source='original' : formulaires officiels 1ère–6ème primaire restaurés).
 * S'il n'existe pas de modèle original pour ce niveau, on retombe sur
 * n'importe quel modèle du niveau (ex: modèle uploadé par le Super Admin
 * tel que BULLETINSENTETES.xlsx). Ainsi les deux familles de modèles
 * coexistent sans que le rendu devienne non déterministe.
 */
export async function findPreferredTemplate(institutionId: string, level: number) {
  // Migration auto (idempotente) : colonne BulletinTemplate.source
  await ensureBulletinTemplateSourceColumn().catch(() => {})

  return (
    (await db.bulletinTemplate.findFirst({
      where: { institutionId, level, source: 'original' },
    })) ??
    (await db.bulletinTemplate.findFirst({
      where: { institutionId, level },
    }))
  )
}

/**
 * Trouve le BulletinTemplate correspondant à l'élève (basé sur sa classe).
 * Renvoie null si aucun template n'est trouvé pour le niveau de l'élève.
 *
 * Note : BulletinTemplate n'a pas de relation directe avec MediaFile
 * (seulement mediaFileId). Le MediaFile doit être chargé séparément.
 */
export async function findTemplateForStudent(studentId: string) {
  const student = await db.student.findUnique({
    where: { id: studentId },
    include: {
      class: { select: { id: true, name: true, level: true, promotion: true, institutionId: true } },
    },
  })
  if (!student?.class) return null
  const institutionId = student.class.institutionId
  if (!institutionId) return null
  const level = detectClassLevel(student.class.name, student.class.level)
  if (level === 0) return null
  const template = await findPreferredTemplate(institutionId, level)
  if (!template?.mediaFileId) return null
  // Charger le MediaFile séparément (pas de relation directe dans le schéma)
  const mediaFile = await db.mediaFile.findUnique({
    where: { id: template.mediaFileId },
  })
  if (!mediaFile) return null
  return { ...template, mediaFile }
}

/**
 * Remplit les pourcentages pour chaque colonne quand selection=all.
 * ⚠ IMPORTANT : On calcule les pourcentages depuis les notes DB de l'élève,
 * PAS depuis les cellules du BULLETIN (qui peuvent contenir les valeurs
 * du template au lieu des vraies notes).
 *
 * ⚠ SANS LIGNE TOTAUX (templates 5ème/6ème : bulletin_6_LISTE) : il n'y a pas
 * de ligne « TOTAUX » sous MAXIMA GENERAUX. On calcule alors les totaux de
 * l'élève colonne par colonne en sommant directement les lignes SOUS-TOTAL +
 * les cours isolés (mêmes lignes que le calcul du MAXIMA GENERAUX), passées
 * via fallbackTotalRows.
 */
async function fillPourcentagePerColumn(
  bulletinWs: ExcelJS.Worksheet,
  rankRowNum: number,
  startCol: number,
  student: { id: string },
  schoolYear: string,
  db: typeof import('@/lib/db').db,
  fallbackTotalRows?: number[],
): Promise<void> {
  // ⚠ IMPORTANT : On calcule les pourcentages depuis les CELLULES du BULLETIN
  // (TOTAUX / MAXIMA) au lieu de la DB. Les valeurs du template peuvent différer
  // des valeurs DB (ex: 3ème a maxTJ=5 pour Orth. Rédaction, mais DB a maxTJ=10).
  //
  // ⚠ CRITIQUE — Pourcentage = TOTAUX[grade_col] / MAXIMA[MAX_col] × 100
  //   où MAX_col est la colonne MAX correspondant au TYPE de la grade_col :
  //     - Périodes (C, D, I, J, O, P) → MAXIMA[B] (MAX per)
  //     - Examens  (F, L, R)          → MAXIMA[E/K/Q] (MAX EX du trimestre)
  //     - Trims    (H, N, T)          → MAXIMA[G/M/S] (MAX TRIM du trimestre)
  //     - Annuel   (V)                → MAXIMA[U] (MAX ANNUEL)
  //   On ne divise JAMAIS par MAXIMA[grade_col] (qui contient la SOMME des notes,
  //   pas le MAX). Cela correspond aux formules du template :
  //     C53/B52, D53/B52, F53/E52, H53/G52, I53/B52, ..., V53/U52

  // Trouver les rows TOTAUX et MAXIMA
  let totauxRowNum = -1
  let maximaRowNum = -1
  for (let r = 40; r <= 60; r++) {
    const aVal = bulletinWs.getRow(r).getCell(1).value
    let aStr = ''
    if (aVal) {
      if (typeof aVal === 'object') {
        if ('result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
        else aStr = String(aVal)
      } else aStr = String(aVal)
    }
    const upper = normalizeLabel(aStr)
    if (upper === 'TOTAUX') totauxRowNum = r
    if (upper.includes('MAXIMA')) maximaRowNum = r
  }

  if (maximaRowNum < 0 || (totauxRowNum < 0 && (!fallbackTotalRows || fallbackTotalRows.length === 0))) {
    console.warn('[POURC] MAXIMA row not found, or TOTAUX row not found without fallback rows — skipping pourcentage')
    return
  }
  if (totauxRowNum < 0) {
    console.log(`[POURC] TOTAUX row not found — computing totals from ${fallbackTotalRows!.length} sous-total/isolated rows`)
  }

  // Helper : lire une valeur numérique depuis une cellule
  const readNum = (rowNum: number, col: number): number => {
    const v = bulletinWs.getRow(rowNum).getCell(col).value
    if (v === null || v === undefined) return 0
    if (typeof v === 'number') return v
    if (typeof v === 'object' && 'result' in v) {
      const r = Number((v as { result?: unknown }).result)
      return isNaN(r) ? 0 : r
    }
    const n = parseFloat(String(v))
    return isNaN(n) ? 0 : n
  }

  // Helper : total de l'élève pour une colonne — depuis la ligne TOTAUX si
  // elle existe, sinon en sommant les lignes SOUS-TOTAL + cours isolés.
  const readTotal = (col: number): number => {
    if (totauxRowNum > 0) return readNum(totauxRowNum, col)
    let sum = 0
    for (const r of fallbackTotalRows || []) sum += readNum(r, col)
    return Math.round(sum * 100) / 100
  }

  // ⚠ Map : chaque grade_col → la MAX_col correspondante (à diviser)
  // Périodes : toutes divisent par B (2) — MAX per
  // Examens  : F→E(5), L→K(11), R→Q(17)
  // Trims    : H→G(7), N→M(13), T→S(19)
  // Annuel   : V→U(21)
  const gradeColToMaxCol: { [gradeCol: number]: number } = {
    3: 2,   // C → B
    4: 2,   // D → B
    9: 2,   // I → B
    10: 2,  // J → B
    15: 2,  // O → B
    16: 2,  // P → B
    6: 5,   // F → E
    12: 11, // L → K
    18: 17, // R → Q
    8: 7,   // H → G
    14: 13, // N → M
    20: 19, // T → S
    22: 21, // V → U
  }

  for (const colStr of Object.keys(gradeColToMaxCol)) {
    const col = Number(colStr)
    if (col <= startCol) continue

    const totauxVal = readTotal(col)
    const maxCol = gradeColToMaxCol[col]
    const maximaVal = readNum(maximaRowNum, maxCol)

    if (maximaVal > 0 && totauxVal > 0) {
      const pct = Math.round((totauxVal / maximaVal) * 1000) / 10
      const cell = bulletinWs.getRow(rankRowNum).getCell(col)
      cell.value = pct
      // ⚠ Police compacte (7 pt, comme la ligne MAXIMA) : la ligne
      // POURCETAGE doit être plus discrète que les lignes de notes.
      cell.font = { size: 7, bold: true }
      cell.alignment = { horizontal: 'center', vertical: 'middle', textRotation: 0, wrapText: false }
      cell.numFmt = '0.0'
    } else {
      bulletinWs.getRow(rankRowNum).getCell(col).value = null
    }
  }
}

/**
 * Remplit les rangs pour chaque colonne quand selection=all.
 * Pour chaque colonne (C=1èP, D=2èP, F=EX T1, H=TRIM T1, etc.),
 * calcule le rang de l'élève parmi ses camarades basé sur les notes
 * de cette colonne.
 */
async function fillRankPerColumn(
  bulletinWs: ExcelJS.Worksheet,
  rankRowNum: number,
  startCol: number,
  student: { id: string },
  classmates: { id: string }[],
  schoolYear: string,
  db: typeof import('@/lib/db').db,
  gradeColMap: { type: string; trimester: string; col: number; isExam: boolean }[],
): Promise<void> {
  // Pour chaque colonne de note (C, D, F, H, I, J, L, N, O, P, R, T, V)
  const colToGradeMap: { col: number; trimester: string; type: string }[] = []
  for (const entry of gradeColMap) {
    colToGradeMap.push({ col: entry.col, trimester: entry.trimester, type: entry.type })
  }
  // Ajouter les colonnes TRIM (H=8, N=14, T=20) et ANNUEL (V=22)
  colToGradeMap.push({ col: 8, trimester: '1er', type: '__trim__' })
  colToGradeMap.push({ col: 14, trimester: '2eme', type: '__trim__' })
  colToGradeMap.push({ col: 20, trimester: '3eme', type: '__trim__' })
  colToGradeMap.push({ col: 22, trimester: '__all__', type: '__annuel__' })

  for (const cm of colToGradeMap) {
    if (cm.col <= startCol) continue // Skip B

    try {
      // Calculer le total de chaque camarade pour cette colonne
      const totals: { studentId: string; total: number }[] = []
      for (const m of classmates) {
        let total = 0
        if (cm.type === '__trim__') {
          // Trim = somme des 3 colonnes (périodes + examen) du trimestre
          // ⚠ Utiliser findMany + sum (pas findFirst) pour correspondre au classement
          const periodCols = cm.trimester === '1er' ? [3, 4, 6] : cm.trimester === '2eme' ? [9, 10, 12] : [15, 16, 18]
          for (const pc of periodCols) {
            const entry = gradeColMap.find(e => e.col === pc)
            if (entry) {
              const grades = await db.grade.findMany({
                where: { studentId: m.id, schoolYear, trimester: entry.trimester, type: entry.type },
                select: { value: true },
              })
              total += grades.reduce((s, g) => s + g.value, 0)
            }
          }
        } else if (cm.type === '__annuel__') {
          // Annuel = toutes les notes
          const grades = await db.grade.findMany({
            where: { studentId: m.id, schoolYear },
            select: { value: true },
          })
          total = grades.reduce((s, g) => s + g.value, 0)
        } else {
          // Une seule période/examen — ⚠ Utiliser findMany + sum (pas findFirst)
          // pour correspondre au calcul du classement
          const grades = await db.grade.findMany({
            where: { studentId: m.id, schoolYear, trimester: cm.trimester, type: cm.type },
            select: { value: true },
          })
          total = grades.reduce((s, g) => s + g.value, 0)
        }
        totals.push({ studentId: m.id, total })
      }
      totals.sort((a, b) => b.total - a.total)
      const colRank = totals.findIndex(t => t.studentId === student.id) + 1
      if (colRank > 0) {
        const cell = bulletinWs.getRow(rankRowNum).getCell(cm.col)
        cell.value = `${colRank}${colRank === 1 ? 'er' : '\u00e8me'}`
        // ⚠ Réduire la police pour que le rang tienne dans la cellule
        // (les cellules sont étroites, "1er"/"2ème" doit tenir)
        cell.font = { size: 7, bold: true }
        cell.alignment = { horizontal: 'center', vertical: 'middle' }
      }
    } catch {
      // Skip cette colonne en cas d'erreur
    }
  }
}

/**
 * Remplit DIRECTEMENT la feuille BULLETIN avec les notes de l'élève.
 *
 * On parcourt chaque ligne du BULLETIN à partir de la row 11 (après les
 * headers en rows 8-10). Pour chaque ligne :
 *   - Si col A contient un nom de matière → on remplit les notes
 *   - Si col A = "Sous-Total" → on calcule la somme des lignes au-dessus
 *   - Si col A = "MAXIMA" ou similaire → on calcule le total général
 *
 * Colonnes du BULLETIN (layout standard) :
 *   A = matière | B = MAX per | C = 1èP | D = 2èP | E = MAX EX | F = PTS OBT EX
 *   G = MAX TRIM | H = PTS OBT TRIM | I = 3èP | J = 4èP | K = MAX EX | L = PTS OBT EX
 *   M = MAX TRIM | N = PTS OBT TRIM | O = 5èP | P = 6èP | Q = MAX EX | R = PTS OBT EX
 *   S = MAX TRIM | T = PTS OBT TRIM | U = MAX ANNUEL | V = PTS OBT ANNUEL
 *
 * La sélection détermine quelles colonnes sont remplies :
 *   "all" → toutes les colonnes
 *   "1er" → T1 seulement (C, D, F, H)
 *   "2eme" → T2 seulement (I, J, L, N)
 *   "3eme" → T3 seulement (O, P, R, T)
 *   "p1".."p6" → une seule période
 *   "examen" → examens seulement
 */
async function fillBulletinSheetDirectly(
  bulletinWs: ExcelJS.Worksheet,
  listeWs: ExcelJS.Worksheet,
  matchedSubjects: unknown[],
  gradesBySubject: Map<string, Map<string, number[]>>,
  student: { id: string; lastName: string; firstName: string; gender: string | null; dateOfBirth: string | null; user: { userCode: string | null }; class: { id: string; name: string; level: string; promotion: string | null; institutionId: string } | null },
  selection: string,
  db: typeof import('@/lib/db').db,
  schoolYear: string,
  level: number,
): Promise<void> {
  console.log(`[BULLETIN_FILL] Starting direct fill, selection: ${selection}, level: ${level}`)

  // Mapping des types DB → colonnes BULLETIN (1-based)
  // T1: C=1èP(3), D=2èP(4), F=EX(6), H=TRIM(8)
  // T2: I=3èP(9), J=4èP(10), L=EX(12), N=TRIM(14)
  // T3: O=5èP(15), P=6èP(16), R=EX(18), T=TRIM(20)
  // Annuel: V=PTS(22)
  const gradeColMap: { type: string; trimester: string; col: number; isExam: boolean }[] = [
    { type: '1ère période', trimester: '1er', col: 3, isExam: false },   // C
    { type: '2ème période', trimester: '1er', col: 4, isExam: false },   // D
    { type: 'examen', trimester: '1er', col: 6, isExam: true },          // F
    { type: '3ème période', trimester: '2eme', col: 9, isExam: false },  // I
    { type: '4ème période', trimester: '2eme', col: 10, isExam: false }, // J
    { type: 'examen', trimester: '2eme', col: 12, isExam: true },        // L
    { type: '5ème période', trimester: '3eme', col: 15, isExam: false }, // O
    { type: '6ème période', trimester: '3eme', col: 16, isExam: false }, // P
    { type: 'examen', trimester: '3eme', col: 18, isExam: true },        // R
  ]

  // Déterminer quelles colonnes remplir selon la sélection
  const shouldFill = (entry: { type: string; trimester: string; isExam: boolean }): boolean => {
    if (selection === 'all') return true
    if (selection === '1er' && entry.trimester === '1er') return true
    if (selection === '2eme' && entry.trimester === '2eme') return true
    if (selection === '3eme' && entry.trimester === '3eme') return true
    if (selection === 'examen' && entry.isExam) return true
    if (selection === 'p1' && entry.type === '1ère période') return true
    if (selection === 'p2' && entry.type === '2ème période') return true
    if (selection === 'p3' && entry.type === '3ème période') return true
    if (selection === 'p4' && entry.type === '4ème période') return true
    if (selection === 'p5' && entry.type === '5ème période') return true
    if (selection === 'p6' && entry.type === '6ème période') return true
    return false
  }

  // Colonnes PTS OBT TRIM à calculer selon la sélection
  const trimColMap = [
    { trim: '1er', ptsCol: 8, periodCols: [3, 4], examCol: 6 },  // H = C + D + F
    { trim: '2eme', ptsCol: 14, periodCols: [9, 10], examCol: 12 }, // N = I + J + L
    { trim: '3eme', ptsCol: 20, periodCols: [15, 16], examCol: 18 }, // T = O + P + R
  ]
  const shouldCalcTrim = (trim: string): boolean => {
    if (selection === 'all') return true
    if (selection === '1er' && trim === '1er') return true
    if (selection === '2eme' && trim === '2eme') return true
    if (selection === '3eme' && trim === '3eme') return true
    if (selection.startsWith('p') || selection === 'examen') return false // Single period/exam → no trim calc
    return false
  }

  // Préparer le cache des matières DB pour le matching
  const normalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').replace(/[.'',]/g, '').trim()
  const allDbSubjects = await db.subject.findMany({
    where: { OR: [{ level: 'primaire' }, { level: null }] },
    select: { id: true, name: true, title: true, subtitle: true, maxTJ: true, maxEX: true, maxTRIM: true, maxAnnuel: true },
  })

  // Tracker les matières déjà utilisées (évite duplication)
  const usedSubjectIds = new Set<string>()
  // Tracker les noms de matières déjà vus (évite les doublons de VLOOKUP cachés)
  const seenCourseNames = new Set<string>()
  // Stocker les valeurs calculées (H, N, T, V) pour application différée
  const cellOverrides: { rowNum: number; col: number; value: number }[] = []
  // Stocker les sous-totaux pour recalcul après application différée
  const sousTotalsToRecalc: { rowNum: number; courseRows: number[] }[] = []
  // Stocker les cours isolés (sans Sous-Total) pour le calcul MAXIMA
  const isolatedCourseRows: number[] = []
  // Flag : la ligne précédente était un sous-titre LECT → le cours qui suit
  // est un cours ISOLÉ (pas de Sous-Total propre)
  let isAfterLECTSubTitle = false
  // ⚠ MAXIMA EXACTS — maxima RÉELS par ligne cours (template ?? DB ?? barème
  // LECT standard), mémorisés PENDANT le remplissage. Sert à écrire une ligne
  // MAXIMA GENERAUX = SOMME EXACTE des maxima affichés dans les lignes cours
  // du bulletin (et non des multiples dérivés maxTJ×2/×4/×12), quel que soit
  // le barème de l'établissement ni le filtre d'export (les colonnes E/G/U
  // des cours peuvent être vidées selon la sélection, les valeurs mémorisées
  // restent complètes).
  const exactMaxByRow = new Map<number, { tj: number; ex: number; trim: number; annuel: number }>()

  // ⚠ Bannières fusionnées : lignes dont la zone de données (col A ou B →
  // colonnes lointaines) est couverte par UNE fusion horizontale large
  // (ex: B23:V23, B25:V25, A27:V27). Ce sont des sous-titres, PAS des cours.
  // Les templates 5e/6e contiennent parfois une VALEUR PARASITE dans la
  // bannière « LECT. - ECRITURE EN LANGUES FRANCAIS » (ex: 164.2 dans la
  // fusion B25:V25) : sans cette détection, elle est traitée comme le maxTJ
  // d'un cours et fausse le MAXIMA GENERAUX (454.2 au lieu de 310).
  const bannerRowMasters = new Map<number, { left: number; right: number }>()
  if (Array.isArray(bulletinWs.model?.merges)) {
    for (const m of bulletinWs.model.merges) {
      if (typeof m !== 'string') continue
      const mm = m.match(/^([A-Z]+)(\d+):([A-Z]+)(\d+)$/)
      if (!mm) continue
      const top = parseInt(mm[2], 10)
      const left = colLetterToNumber(mm[1])
      const bottom = parseInt(mm[4], 10)
      const right = colLetterToNumber(mm[3])
      // Fusion horizontale large ancrée en colonne A ou B uniquement
      if (bottom !== top) continue
      if (right - left < 3) continue
      if (left > 2) continue
      const prev = bannerRowMasters.get(top)
      if (!prev || right - left > prev.right - prev.left) {
        bannerRowMasters.set(top, { left, right })
      }
    }
  }

  // Parcourir les lignes du BULLETIN à partir de row 11
  let currentDomain = ''
  // ⚠ RÈGLE DPC — MAXIMA GENERAUX = SOMME DES SOUS-TOTAUX DES BRANCHES
  // COMPTÉES. Le DOMAINE DU DÉVELOPPEMENT PERSONNEL (Init. Trav. Prod.,
  // Éd. phys. & sportive, Religion) reste affiché sur le bulletin avec son
  // propre sous-total, mais ses cours NE COMPTENT PAS dans la ligne
  // MAXIMA GENERAUX (1re période = Σ sous-totaux des 9 branches : Langues
  // congolaises, Français, Lect-écriture cong./franç., Mathématique,
  // Sciences, Technologie, Univers social, Éducation artistique).
  // On suit donc le domaine PRINCIPAL (ligne « DOMAINE … ») de chaque
  // ligne cours pour pouvoir l'exclure des sommations générales.
  let currentMainDomain = ''
  const courseRowMainDomain = new Map<number, string>()
  const isDevPersoDomain = (domain: string): boolean => {
    const d = normalizeLabel(domain)
    return d.includes('DEVELOPPEMENT') && d.includes('PERSONNEL')
  }
  const isExcludedFromMaxima = (rowNum: number): boolean =>
    isDevPersoDomain(courseRowMainDomain.get(rowNum) || '')
  let sousTotalStartRow = -1 // première ligne cours du sous-total en cours
  const courseRowsForSousTotal: number[] = [] // lignes cours depuis le dernier sous-total/domaine

  for (let rowNum = 11; rowNum <= bulletinWs.rowCount; rowNum++) {
    const row = bulletinWs.getRow(rowNum)
    const colA = row.getCell(1).value
    let colAStr = ''
    if (colA !== null && colA !== undefined) {
      if (typeof colA === 'object' && 'formula' in colA) {
        colAStr = String((colA as { result?: unknown }).result ?? '')
      } else if (typeof colA === 'object' && 'richText' in colA) {
        colAStr = (colA as { richText: { text: string }[] }).richText.map(rt => rt.text).join('')
      } else {
        colAStr = String(colA)
      }
    }
    colAStr = colAStr.trim()

    // Debug: log Row 20-22 pour diagnostiquer LECT
    if (rowNum >= 20 && rowNum <= 22) {
      console.log(`[BULLETIN_FILL] Row ${rowNum}: colAStr="${colAStr.substring(0, 40)}", isAfterLECT=${isAfterLECTSubTitle}`)
    }

    // NOTE : On NE skip PAS les lignes vides ici — la détection de
    // continuation ci-dessous peut récupérer le nom de la matière depuis
    // la row précédente. Le skip se fait après la détection de continuation.

    // Détecter "Sous-Total" (insensible aux accents : « SOUS-TOTAL », « Sous total »…)
    if (normalizeLabel(colAStr).includes('SOUS-TOTAL') || normalizeLabel(colAStr).includes('SOUS TOTAL')) {
      // Stocker pour recalcul APRÈS l'application différée des H, N, T, V
      // (sinon on lirait les anciennes valeurs de H avant qu'elles soient mises à jour)
      if (courseRowsForSousTotal.length > 0) {
        sousTotalsToRecalc.push({ rowNum, courseRows: [...courseRowsForSousTotal] })
      }
      courseRowsForSousTotal.length = 0
      continue
    }

    // Détecter "MAXIMA" ou "TOTAL GENERAL" (insensible aux accents)
    if (normalizeLabel(colAStr).includes('MAXIMA') || normalizeLabel(colAStr).includes('TOTAL')) {
      // Avant le MAXIMA, vérifier s'il reste des cours sans Sous-Total
      if (courseRowsForSousTotal.length > 0) {
        isolatedCourseRows.push(...courseRowsForSousTotal)
        console.log(`[BULLETIN_FILL] ${courseRowsForSousTotal.length} isolated courses before MAXIMA: rows ${courseRowsForSousTotal.join(',')}`)
      }
      courseRowsForSousTotal.length = 0
      continue
    }

    const upperFooterCheck = colAStr.toUpperCase().trim()
    if (
      upperFooterCheck.startsWith('POURC') ||
      upperFooterCheck.startsWith('PLACE') ||
      upperFooterCheck.startsWith('RANG') ||
      upperFooterCheck === 'APPLICATION' ||
      upperFooterCheck === 'CONDUITE' ||
      upperFooterCheck === 'SIGNATURE' ||
      upperFooterCheck.includes('CLASSE SUP') ||
      upperFooterCheck.includes('DOUBLE LA CLASSE') ||
      upperFooterCheck.includes('BULLETIN EST SANS VALEUR') ||
      upperFooterCheck.includes('CHEF D') ||
      upperFooterCheck.includes('SCEAU DE L')
    ) {
      break
    }

    // Détecter les en-têtes de domaine (DOMAINE DES LANGUES, MATHEMATIQUES, etc.)
    // ⚠ IMPORTANT : Ne PAS clear courseRowsForSousTotal sur les sous-domaines
    // (MATHEMATIQUES, SCIENCES, TECHNOLOGIE, FRANCAIS, LANGUES CONGOLAISES)
    // car plusieurs sous-domaines peuvent partager un même Sous-Total.
    // On clear SEULEMENT sur "DOMAINE" (changement de domaine principal).
    // ⚠ CORRECTION TYPO : Le template contient "DOMIANE" (typo) au lieu de
    // "DOMAINE" pour la section "DEVELOPPEMENT PERSONNEL". On accepte les deux.
    const upperColA = colAStr.toUpperCase()
    if (upperColA.includes('DOMAINE') || upperColA.includes('DOMIANE')) {
      // Changement de domaine principal — avant de clear, vérifier s'il reste
      // des cours sans Sous-Total (cours isolés)
      if (courseRowsForSousTotal.length > 0) {
        isolatedCourseRows.push(...courseRowsForSousTotal)
        console.log(`[BULLETIN_FILL] ${courseRowsForSousTotal.length} isolated courses before DOMAINE: rows ${courseRowsForSousTotal.join(',')}`)
      }
      courseRowsForSousTotal.length = 0
      currentDomain = colAStr
      currentMainDomain = colAStr
      continue
    }
    // Sous-domaines (FRANCAIS, LANGUES CONGOLAISES, MATHEMATIQUES, etc.)
    // → on ne clear PAS, on continue juste
    // ⚠ IMPORTANT : Les sous-domaines sont en MAJUSCULES dans le template
    // (ex: "TECHNOLOGIE" à la row 30), tandis que les cours sont en casse
    // titre (ex: "Technologie" à la row 31). On ne skip QUE si le texte
    // original est en MAJUSCULES — sinon on traiterait "Technologie" (cours)
    // comme un sous-domaine, et il serait ignoré.
    const isAllCapsHeader = colAStr === colAStr.toUpperCase() && /[A-Z]/.test(colAStr) && colAStr.length > 3
    const isShortHeader = colAStr.length < 20
    if (isAllCapsHeader && (upperColA === 'FRANCAIS' || upperColA === 'FRANCAIS ' ||
         upperColA === 'LANGUES CONGOLAISES' ||
         upperColA === 'MATHEMATIQUES' ||
         upperColA === 'SCIENCES' ||
         upperColA === 'TECHNOLOGIE' ||
         upperColA === 'EDUCATION ARTISTIQUE' ||
         upperColA.includes('EDUCATION ARTIST'))) {
      currentDomain = colAStr
      continue
    }
    // ⚠ Aussi skip "EDUCATION ARTISTIQUE" même sans all-caps (si le template a des variations)
    if (upperColA.includes('EDUCATION ARTIST') && !upperColA.includes('DRAMATIQUE') && !upperColA.includes('PLASTIQUE')) {
      currentDomain = colAStr
      continue
    }
    if ((upperColA.includes('ART') && isShortHeader && !upperColA.includes('DRAMATIQUE') && !upperColA.includes('PLASTIQUE') && !upperColA.includes('PHYS') && !upperColA.includes('EDUCATION')) ||
        (upperColA.includes('DEVELOPPEMENT') && isShortHeader) ||
        (upperColA.includes('UNIVERS') && isShortHeader)) {
      currentDomain = colAStr
      continue
    }

    // ⚠ "LECT. - ECRITURE..." est un SOUS-TITRE (comme "FRANCAIS"), pas un
    // cours. Les données du cours sont sur la ligne EN-DESSOUS (Row 21).
    // Ce cours n'a pas de Sous-Total propre — il doit être traité comme
    // un cours ISOLÉ pour le calcul du MAXIMA GENERAUX.
    // ⚠ MAIS : dans le template 3ème, "LECT-ECRIT EN LANGUES CONGOLAISES" est
    // un VRAI cours (B=30, numérique). On ne le traite comme sous-titre QUE
    // si la colonne B n'est PAS numérique (texte ou vide = sous-titre).
    // ⚠ 5e/6e : la bannière « LECT. - ECRITURE EN LANGUES FRANCAIS » est une
    // fusion B:V qui peut contenir une VALEUR PARASITE (ex: 164.2). On la
    // reconnaît à sa fusion B:V (bannerRowMasters) et on nettoie la valeur,
    // sinon elle est comptée comme le maxTJ d'un cours et fausse le MAXIMA
    // GENERAUX (454.2 au lieu de 310).
    const bValForLECT = row.getCell(2).value
    let bIsNumeric = false
    if (bValForLECT !== null && bValForLECT !== undefined) {
      if (typeof bValForLECT === 'number') bIsNumeric = true
      else if (typeof bValForLECT === 'object' && 'result' in bValForLECT) {
        bIsNumeric = !isNaN(Number((bValForLECT as { result?: unknown }).result))
      }
    }
    const isLectBannerRow = bannerRowMasters.has(rowNum)
    if (
      !isAfterLECTSubTitle &&
      (!bIsNumeric || isLectBannerRow) &&
      upperColA.includes('LECT') && upperColA.includes('ECRIT') &&
      (upperColA.includes('CONGOLAISE') || upperColA.includes('FRANCAIS'))
    ) {
      // Nettoyer la valeur parasite de la bannière fusionnée (ex: B25:V25)
      const bannerRange = bannerRowMasters.get(rowNum)
      if (bannerRange) {
        for (let c = bannerRange.left; c <= bannerRange.right; c++) {
          row.getCell(c).value = null
        }
        row.commit()
        console.log(`[BULLETIN_FILL] Bannière LECT nettoyée (row ${rowNum}, fusion ${bannerRange.left}→${bannerRange.right})`)
      }
      isAfterLECTSubTitle = true
      continue
    }

    // ⚠ Si col A est vide, vérifier si la ligne précédente était un sous-titre
    // (comme "LECT. - ECRITURE EN LANGUES CONGOLAISES"). Si oui, cette ligne
    // contient les données du cours — on utilise le nom de la ligne précédente.
    if (!colAStr) {
      // Si on était après un sous-titre LECT, utiliser directement "LECT..."
      // comme nom de matière (sans vérifier la row précédente)
      if (isAfterLECTSubTitle) {
        colAStr = 'LECT. - ECRITURE EN LANGUES CONGOLAISES'
      } else {
        const prevRow = bulletinWs.getRow(rowNum - 1)
        const prevColA = prevRow.getCell(1).value
        let prevName = ''
        if (prevColA !== null && prevColA !== undefined) {
          if (typeof prevColA === 'object' && 'result' in prevColA) prevName = String((prevColA as { result?: unknown }).result ?? '')
          else if (typeof prevColA === 'object' && 'richText' in prevColA) prevName = (prevColA as { richText: { text: string }[] }).richText.map(rt => rt.text).join('')
          else prevName = String(prevColA)
        }
        if (prevName.trim() && !prevName.toLowerCase().includes('sous-total') &&
            !prevName.toUpperCase().includes('DOMAINE') &&
            !normalizeLabel(prevName).includes('MAXIMA') &&
            !normalizeLabel(prevName).includes('TOTAUX') &&
            !prevName.toUpperCase().includes('POURC') &&
            !prevName.toUpperCase().includes('PLACE') &&
            prevName.length > 3) {
          colAStr = prevName.trim()
        } else {
          for (let c = 2; c <= 22; c++) { row.getCell(c).value = null }
          continue
        }
      }
    }

    // C'est une ligne de matière (course row)
    const normColA = normalize(colAStr)
    // ⚠ Skip si le nom de matière + subtitle a déjà été traité (doublon).
    // On utilise normColA + currentSubtitle comme clé pour permettre
    // "Exp. Orale et Vocab." sous LANGUES CONGOLAISES ET sous FRANCAIS
    // (ces deux cours ont le même nom mais sont des matières différentes).
    const dedupKey = normColA + '|' + (currentDomain || '')
    if (seenCourseNames.has(dedupKey)) {
      // ⚠ VIDER les colonnes B-V de cette ligne en doublon
      for (let c = 2; c <= 22; c++) {
        row.getCell(c).value = null
      }
      row.commit()
      continue
    }
    seenCourseNames.add(dedupKey)
    // Essayer de matcher avec une matière DB
    // ⚠ IMPORTANT : L'ordre des fallbacks est crucial pour éviter qu'une matière
    // non-matchée (ex: "Ed. phys. & sportive") vole la place d'une autre (ex: "Religion").
    // Ordre:
    //   1. Match exact par nom + notes + maxTJ non-null
    //   2. Match exact par nom + notes (sans condition maxTJ)
    //   3. Match exact par nom SANS notes (garantit que "Religion" → "Religion")
    //   4. Fuzzy match + notes + maxTJ non-null
    //   5. Fuzzy match + notes
    //   6. Dernier fallback: première matière avec notes non utilisée
    let bestSubj = allDbSubjects.find(s => {
      const ns = normalize(s.name)
      return !usedSubjectIds.has(s.id) && ns === normColA && gradesBySubject.has(s.id) && s.maxTJ !== null && s.maxTJ !== undefined
    })
    if (!bestSubj) {
      // Second try : exact match mais sans exiger maxTJ non-null (fallback)
      bestSubj = allDbSubjects.find(s => {
        const ns = normalize(s.name)
        return !usedSubjectIds.has(s.id) && ns === normColA && gradesBySubject.has(s.id)
      })
    }
    if (!bestSubj) {
      // ⚠ Third try : exact match par nom SANS exiger de notes.
      // Ceci garantit que "Religion" → "Religion" même si les notes ne sont pas
      // liées à ce subjectId précis. Empêche "Ed. phys." de voler "Religion".
      bestSubj = allDbSubjects.find(s => {
        const ns = normalize(s.name)
        return !usedSubjectIds.has(s.id) && ns === normColA && s.maxTJ !== null && s.maxTJ !== undefined
      })
    }
    if (!bestSubj) {
      // Fourth try : exact match par nom sans notes ni maxTJ
      bestSubj = allDbSubjects.find(s => {
        const ns = normalize(s.name)
        return !usedSubjectIds.has(s.id) && ns === normColA
      })
    }
    if (!bestSubj) {
      // Fuzzy match : préfixe ou inclusion — préférer maxTJ non-null
      bestSubj = allDbSubjects.find(s => {
        const ns = normalize(s.name)
        return !usedSubjectIds.has(s.id) && ns.length > 3 && (normColA.includes(ns) || ns.includes(normColA)) && gradesBySubject.has(s.id) && s.maxTJ !== null && s.maxTJ !== undefined
      })
    }
    if (!bestSubj) {
      // Fuzzy match sans condition maxTJ
      bestSubj = allDbSubjects.find(s => {
        const ns = normalize(s.name)
        return !usedSubjectIds.has(s.id) && ns.length > 3 && (normColA.includes(ns) || ns.includes(normColA)) && gradesBySubject.has(s.id)
      })
    }
    // ⚠ SUPPRIMÉ : le "dernier fallback" (any subject with grades) causait des
    // matchs incorrects. Ex: "Art plastique" (sans notes) matchait à "Art dramatique"
    // (avec notes), puis "Art dramatique" matchait à "Religion", laissant Religion
    // sans match → notes de Religion absentes du bulletin.
    // Maintenant, si aucune matière avec un nom similaire n'est trouvée, la ligne
    // reste sans match mais est quand même ajoutée au sous-total pour le maxTJ.

    if (bestSubj) {
      usedSubjectIds.add(bestSubj.id)
      const subjGrades = gradesBySubject.get(bestSubj.id)

      // ⚠ CRITIQUE : Lire les valeurs MAX depuis le TEMPLATE (colonnes B, E, G, U)
      // au lieu de la DB. Le template contient les vraies valeurs maxTJ/maxEX/maxTRIM
      // pour chaque cours, qui peuvent différer entre degrés (élémentaire vs moyen).
      // Si le template a une valeur numérique, on l'utilise. Sinon, fallback DB.
      const readTemplateMax = (col: number): number | null => {
        const v = row.getCell(col).value
        if (v === null || v === undefined) return null
        if (typeof v === 'number') return v
        if (typeof v === 'object' && 'result' in v) {
          const r = Number((v as { result?: unknown }).result)
          return isNaN(r) ? null : r
        }
        const n = parseFloat(String(v))
        return isNaN(n) ? null : n
      }

      const templateMaxTJ = readTemplateMax(2)   // B = MAX per
      const templateMaxEX = readTemplateMax(5)    // E = MAX EX T1
      const templateMaxTRIM = readTemplateMax(7)  // G = MAX TRIM T1
      const templateMaxAnnuel = readTemplateMax(21) // U = MAX ANNUEL

      // Utiliser le template en priorité, fallback DB
      const maxTJ = templateMaxTJ ?? bestSubj.maxTJ ?? 20
      const maxEX = templateMaxEX ?? bestSubj.maxEX ?? 40
      const maxTRIM = templateMaxTRIM ?? bestSubj.maxTRIM ?? (maxTJ * 2 + maxEX)
      const maxAnnuel = templateMaxAnnuel ?? bestSubj.maxAnnuel ?? (maxTRIM * 3)
      // ⚠ MAXIMA EXACTS : mémoriser les maxima réels de CE cours (ceux qui
      // sont écrits dans ses cellules B/E/G/U) pour la ligne MAXIMA GENERAUX.
      exactMaxByRow.set(rowNum, { tj: maxTJ, ex: maxEX, trim: maxTRIM, annuel: maxAnnuel })

      // Remplir les colonnes MAX selon la sélection
      // B (MAX per) = toujours (c'est le max par période)
      row.getCell(2).value = maxTJ
      // T1 MAX (E, G) — seulement si T1 est sélectionné
      if (selection === 'all' || selection === '1er' || selection.startsWith('p1') || selection.startsWith('p2') || (selection === 'examen' && true)) {
        row.getCell(5).value = maxEX    // E = MAX EX T1
        row.getCell(7).value = maxTRIM  // G = MAX TRIM T1
      } else {
        row.getCell(5).value = null
        row.getCell(7).value = null
      }
      // T2 MAX (K, M)
      if (selection === 'all' || selection === '2eme' || selection.startsWith('p3') || selection.startsWith('p4')) {
        row.getCell(11).value = maxEX   // K
        row.getCell(13).value = maxTRIM // M
      } else {
        row.getCell(11).value = null
        row.getCell(13).value = null
      }
      // T3 MAX (Q, S)
      if (selection === 'all' || selection === '3eme' || selection.startsWith('p5') || selection.startsWith('p6')) {
        row.getCell(17).value = maxEX   // Q
        row.getCell(19).value = maxTRIM // S
      } else {
        row.getCell(17).value = null
        row.getCell(19).value = null
      }
      // U (MAX ANNUEL) — seulement si all
      if (selection === 'all') {
        row.getCell(21).value = maxAnnuel
      } else {
        row.getCell(21).value = null
      }

      // Remplir les notes selon la sélection
      const trimValues: { [key: string]: number } = { '1er': 0, '2eme': 0, '3eme': 0 }
      for (const entry of gradeColMap) {
        const key = canonicalGradeKey(entry.trimester, entry.type)
        if (shouldFill(entry)) {
          // Remplir la cellule sélectionnée
          const cellValues = subjGrades?.get(key)
          if (cellValues && cellValues.length > 0) {
            const val = cellValues[cellValues.length - 1]
            row.getCell(entry.col).value = val
            trimValues[entry.trimester] += val
          }
        } else {
          // ⚠ VIDER la cellule non-sélectionnée (sinon elle garde la
          // valeur du template original)
          row.getCell(entry.col).value = null
        }
      }

      // Calculer PTS OBT TRIM (H, N, T) selon la sélection
      // ⚠ IMPORTANT : On utilise trimValues (déjà calculé ci-dessus).
      // On stocke les valeurs dans cellOverrides pour les appliquer après
      // avoir nettoyé les sharedFormula (qui empêchent la modification
      // directe des cellules).
      let totalAnnuel = 0
      const ptsColMap: { [key: string]: number } = { '1er': 8, '2eme': 14, '3eme': 20 }
      for (const tc of trimColMap) {
        if (shouldCalcTrim(tc.trim)) {
          const trimSum = trimValues[tc.trim] || 0
          const col = ptsColMap[tc.trim]
          cellOverrides.push({ rowNum, col, value: trimSum })
          totalAnnuel += trimSum
        } else {
          // Vider le PTS OBT TRIM non-sélectionné
          row.getCell(ptsColMap[tc.trim]).value = null
        }
      }

      // Calculer PTS OBT ANNUEL (V)
      if (selection === 'all') {
        cellOverrides.push({ rowNum, col: 22, value: totalAnnuel })
      } else if (selection === '1er') {
        cellOverrides.push({ rowNum, col: 22, value: trimValues['1er'] })
      } else if (selection === '2eme') {
        cellOverrides.push({ rowNum, col: 22, value: trimValues['2eme'] })
      } else if (selection === '3eme') {
        cellOverrides.push({ rowNum, col: 22, value: trimValues['3eme'] })
      } else {
        // Sélection d'une seule période ou examen → vider V
        row.getCell(22).value = null
      }

      row.commit()
      // Mémoriser le domaine principal de cette ligne cours (pour exclure
      // le DOMAINE DU DÉVELOPPEMENT PERSONNEL des maxima généraux)
      courseRowMainDomain.set(rowNum, currentMainDomain)
      // Si ce cours vient après un sous-titre LECT, c'est un cours isolé
      // (pas de Sous-Total propre) → ajouter à isolatedCourseRows
      if (isAfterLECTSubTitle) {
        isolatedCourseRows.push(rowNum)
        isAfterLECTSubTitle = false
        console.log(`[BULLETIN_FILL] LECT isolated course: row ${rowNum}`)
      } else {
        courseRowsForSousTotal.push(rowNum)
      }
      console.log(`[BULLETIN_FILL] Row ${rowNum}: "${colAStr}" → matched "${bestSubj.name}"`)
    } else {
      // ⚠ Même si la matière n'est pas matchée dans la DB, on l'ajoute quand même
      // au sous-total / cours isolés pour que le maxTJ (col B) soit compté dans
      // le sous-total et le MAXIMA GENERAUX. Sans ça, le sous-total et le MAXIMA
      // seraient incorrects (ex: Religion manquant → sous-total=20 au lieu de 30).
      //
      // ⚠ Cours LECT. - ECRITURE sans correspondance DB (ex: « LECT. - ECRITURE
      // EN LANGUES FRANCAIS » dans les templates 5e/6e, dont la ligne cours est
      // vide) : écrire le barème standard (20/40/80/240) pour que la ligne ait
      // ses MAXIMA et que le MAXIMA GENERAUX soit correct (310), même avant
      // l'insertion de la matière dans la base de données.
      if (upperColA.includes('LECT') && upperColA.includes('ECRIT')) {
        const tplMaxVal = row.getCell(2).value
        let tplMaxTJ: number | null = null
        if (typeof tplMaxVal === 'number') tplMaxTJ = tplMaxVal
        else if (tplMaxVal && typeof tplMaxVal === 'object' && 'result' in tplMaxVal) {
          const n = Number((tplMaxVal as { result?: unknown }).result)
          tplMaxTJ = isNaN(n) ? null : n
        }
        if (tplMaxTJ === null) {
          const maxTJ = 20
          const maxEX = 40
          const maxTRIM = 80
          const maxAnnuel = 240
          // ⚠ MAXIMA EXACTS : barème LECT standard écrit → même référence exacte.
          exactMaxByRow.set(rowNum, { tj: maxTJ, ex: maxEX, trim: maxTRIM, annuel: maxAnnuel })
          row.getCell(2).value = maxTJ
          if (selection === 'all' || selection === '1er' || selection.startsWith('p1') || selection.startsWith('p2') || selection === 'examen') {
            row.getCell(5).value = maxEX
            row.getCell(7).value = maxTRIM
          } else {
            row.getCell(5).value = null
            row.getCell(7).value = null
          }
          if (selection === 'all' || selection === '2eme' || selection.startsWith('p3') || selection.startsWith('p4')) {
            row.getCell(11).value = maxEX
            row.getCell(13).value = maxTRIM
          } else {
            row.getCell(11).value = null
            row.getCell(13).value = null
          }
          if (selection === 'all' || selection === '3eme' || selection.startsWith('p5') || selection.startsWith('p6')) {
            row.getCell(17).value = maxEX
            row.getCell(19).value = maxTRIM
          } else {
            row.getCell(17).value = null
            row.getCell(19).value = null
          }
          if (selection === 'all') {
            row.getCell(21).value = maxAnnuel
          } else {
            row.getCell(21).value = null
          }
          // Vider les cellules de notes du template (elles ne concernent pas cet élève)
          for (const entry of gradeColMap) {
            row.getCell(entry.col).value = null
          }
          row.commit()
          console.log(`[BULLETIN_FILL] Row ${rowNum}: LECT sans match DB → barème standard écrit (maxTJ=${maxTJ})`)
        }
      }
      // ⚠ MAXIMA EXACTS : ligne sans match DB (hors barème LECT déjà mémorisé)
      // → les maxima du TEMPLATE restent affichés tels quels dans B/E/G/U :
      // on les mémorise pour que le MAXIMA GENERAUX soit la somme exacte de
      // ce qui est réellement affiché.
      if (!exactMaxByRow.has(rowNum)) {
        const readUnmatchedMax = (col: number): number => {
          const v = row.getCell(col).value
          if (v === null || v === undefined) return 0
          if (typeof v === 'number') return isNaN(v) ? 0 : v
          if (typeof v === 'object' && 'result' in v) {
            const n = Number((v as { result?: unknown }).result)
            return isNaN(n) ? 0 : n
          }
          const n = parseFloat(String(v))
          return isNaN(n) ? 0 : n
        }
        exactMaxByRow.set(rowNum, {
          tj: readUnmatchedMax(2),
          ex: readUnmatchedMax(5),
          trim: readUnmatchedMax(7),
          annuel: readUnmatchedMax(21),
        })
      }
      // Mémoriser aussi le domaine principal des cours sans match DB
      courseRowMainDomain.set(rowNum, currentMainDomain)
      if (isAfterLECTSubTitle) {
        isolatedCourseRows.push(rowNum)
        isAfterLECTSubTitle = false
      } else {
        courseRowsForSousTotal.push(rowNum)
      }
      console.log(`[BULLETIN_FILL] Row ${rowNum}: "${colAStr}" → NO MATCH (added to sous-total for maxTJ)`)
    }
  }

  // ⚠ CRITIQUE — Appliquer les valeurs différées (H, N, T, V) après avoir
  // nettoyé les sharedFormula. Les cellules avec sharedFormula résistent à
  // la modification directe — on doit d'abord remplacer TOUTES les formules
  // par leurs valeurs, PUIS écrire nos valeurs calculées.
  console.log(`[BULLETIN_FILL] Applying ${cellOverrides.length} deferred cell values...`)

  // 1. D'abord, remplacer toutes les formules par leurs valeurs cachées
  bulletinWs.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (cell.value !== null && cell.value !== undefined && typeof cell.value === 'object') {
        const cv = cell.value as unknown as Record<string, unknown>
        if ('formula' in cv || 'sharedFormula' in cv) {
          const result = cv.result
          cell.value = (result === null || result === undefined ? '' : result) as string | number | boolean | null
        }
      }
    })
  })

  // 2. PUIS écrire nos valeurs calculées (maintenant que les sharedFormula
  //    sont nettoyées, les cellules acceptent les nouvelles valeurs)
  for (const override of cellOverrides) {
    const row = bulletinWs.getRow(override.rowNum)
    row.getCell(override.col).value = override.value
  }
  console.log('[BULLETIN_FILL] Deferred values applied')

  // 3. PUIS recalculer les sous-totaux (maintenant que les H, N, T, V des
  //    lignes cours ont leurs valeurs finales)
  // ⚠ IMPORTANT : Si aucune ligne cours n'a de valeur NUMÉRIQUE pour une
  //    colonne, on VIDE la cellule sous-total (null) — pas 0.
  for (const st of sousTotalsToRecalc) {
    const row = bulletinWs.getRow(st.rowNum)
    for (let col = 2; col <= 22; col++) {
      let sum = 0
      let hasValue = false // true si au moins une cellule a une valeur numérique
      for (const courseRowNum of st.courseRows) {
        const cell = bulletinWs.getRow(courseRowNum).getCell(col)
        const cellVal = cell.value
        let numVal = 0
        if (typeof cellVal === 'number') {
          numVal = cellVal
          hasValue = true // Une vraie valeur numérique
        } else if (typeof cellVal === 'string') {
          numVal = parseFloat(cellVal) || 0
          if (numVal !== 0) hasValue = true
        } else if (cellVal !== null && cellVal !== undefined && typeof cellVal === 'object') {
          if ('result' in cellVal) {
            numVal = Number((cellVal as { result?: unknown }).result) || 0
            if (numVal !== 0) hasValue = true
          }
        }
        sum += numVal
      }
      // Si au moins une valeur numérique → écrire la somme (arrondie à 2 décimales)
      // Sinon → null (cellule vide, pas 0)
      row.getCell(col).value = hasValue ? Math.round(sum * 100) / 100 : null
    }
    row.commit()
    console.log(`[BULLETIN_FILL] Sous-Total row ${st.rowNum}: recalculated with ${st.courseRows.length} course rows`)
  }

  // ⚠ CRITIQUE — Recalculer la ligne MAXIMA GENERAUX.
  //   Cette ligne doit être la SOMME de toutes les lignes Sous-Total + les
  //   cours qui n'ont pas de Sous-Total (comme LECT-ECRITURE).
  //   On parcourt TOUTES les lignes entre 11 et MAXIMA, et on somme les
  //   Sous-Total + les cours isolés.
  let maximaRowNum = -1
  let totauxRowNum = -1
  // ⚠ Totaux MAXIMA calculés — remontés à la portée de la fonction pour pouvoir
  // ré-écrire la ligne MAXIMA GENERAUX APRÈS le nettoyage final des colonnes
  // non-sélectionnées (voir plus bas : « additionner les maxima généraux à
  // toutes les périodes et examens », quel que soit le filtre d'export).
  let computedMaxima: { maxTJ: number; maxEX: number; maxTRIM: number; maxAnnuel: number } | null = null
  for (let r = 11; r <= bulletinWs.rowCount; r++) {
    const aVal = bulletinWs.getRow(r).getCell(1).value
    let aStr = ''
    if (aVal !== null && aVal !== undefined) {
      if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
      else aStr = String(aVal)
    }
    // ⚠ Insensible aux accents : « MAXIMA GÉNÉRAUX » doit matcher comme
    // « MAXIMA GENERAUX » (sinon la ligne n'est jamais remplie et le
    // bulletin garde les valeurs erronées du template d'origine).
    const upperLbl = normalizeLabel(aStr)
    if (upperLbl.includes('MAXIMA') && (upperLbl.includes('GENERAL') || upperLbl.includes('GENERAUX'))) maximaRowNum = r
    if (upperLbl === 'TOTAUX' || (upperLbl.includes('TOTAUX') && !upperLbl.includes('MAXIMA'))) totauxRowNum = r
  }

  // ⚠ REPLI — Si la ligne MAXIMA n'a pas été trouvée avec le libellé complet
  // (« MAXIMA GENERAUX » / « MAXIMA GÉNÉRAUX »), essayer le mot-clé seul :
  // la dernière ligne contenant « MAXIMA » (hors TOTAUX). Garantit que la
  // ligne des sommations est TOUJOURS remplie, quel que soit le libellé
  // exact utilisé par le template uploadé.
  if (maximaRowNum < 0) {
    for (let r = 11; r <= bulletinWs.rowCount; r++) {
      const aVal = bulletinWs.getRow(r).getCell(1).value
      let aStr = ''
      if (aVal !== null && aVal !== undefined) {
        if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
        else aStr = String(aVal)
      }
      const u = normalizeLabel(aStr)
      if (u.includes('MAXIMA') && !u.includes('TOTAUX') && !u.includes('POURC')) maximaRowNum = r
    }
    if (maximaRowNum > 0) {
      console.log(`[BULLETIN_FILL] MAXIMA row détectée par repli (libellé non standard) → ligne ${maximaRowNum}`)
    }
  }

  if (maximaRowNum > 0) {
    // ⚠ CRITIQUE — MAXIMA GENERAUX = somme des MAX (pas des notes réelles).
    //
    // Pour chaque cours, on a 4 types de MAX :
    //   maxTJ    → max par période (1èP, 2èP, 3èP, 4èP, 5èP, 6èP)
    //   maxEX    → max par examen (EX T1, EX T2, EX T3)
    //   maxTRIM  → max par trimestre (PTS OBT TRIM T1, T2, T3)
    //   maxAnnuel→ max annuel (PTS OBT ANNUEL)
    //
    // Donc MAXIMA GENERAUX doit avoir :
    //   - Col B (MAX per), C/D (périodes T1), I/J (périodes T2), O/P (périodes T3)
    //     → tous égaux à SOMME des maxTJ de tous les cours
    //   - Col E (MAX EX T1), F (Examen T1), K/L (T2), Q/R (T3)
    //     → tous égaux à SOMME des maxEX
    //   - Col G (MAX TRIM T1), H (PTS TRIM T1), M/N (T2), S/T (T3)
    //     → tous égaux à SOMME des maxTRIM
    //   - Col U (MAX ANNUEL), V (PTS ANNUEL)
    //     → tous égaux à SOMME des maxAnnuel
    //
    // On calcule ces 4 sommes DEPUIS LES CELLULES du BULLETIN (col B/E/G/U),
    // qui contiennent les valeurs du TEMPLATE (pas de la DB).
    // ⚠ CRITIQUE : On ne peut PAS utiliser subj.maxTJ de la DB car les valeurs
    // du template peuvent être différentes (ex: 3ème a maxTJ=5 pour Orth.
    // Rédaction, mais la DB a maxTJ=10).

    // Collecter toutes les lignes cours (depuis sous-totaux + isolés)
    // ⚠ RÈGLE DPC — MAXIMA GENERAUX = somme des sous-totaux des branches
    // COMPTÉES : les cours du DOMAINE DU DÉVELOPPEMENT PERSONNEL (Init.
    // Trav. Prod., Éd. phys. & sportive, Religion) sont EXCLUS de la
    // sommation — ils restent affichés avec leur propre sous-total mais
    // ne comptent pas dans les maxima généraux (première période, examens,
    // trimestres et annuel).
    let excludedFromMaximaCount = 0
    const allCourseRowsForMaxima = new Set<number>()
    for (const st of sousTotalsToRecalc) {
      for (const cr of st.courseRows) {
        if (isExcludedFromMaxima(cr)) { excludedFromMaximaCount++; continue }
        allCourseRowsForMaxima.add(cr)
      }
    }
    for (const ir of isolatedCourseRows) {
      if (isExcludedFromMaxima(ir)) { excludedFromMaximaCount++; continue }
      allCourseRowsForMaxima.add(ir)
    }
    if (excludedFromMaximaCount > 0) {
      console.log(`[BULLETIN_FILL] MAXIMA GENERAUX : ${excludedFromMaximaCount} ligne(s) du DOMAINE DU DÉVELOPPEMENT PERSONNEL exclue(s) de la sommation (règle DPC : somme des sous-totaux des branches comptées)`)
    }

    // Fonction pour lire une valeur numérique depuis une cellule
    const readCellNum = (rowNum: number, col: number): number => {
      const v = bulletinWs.getRow(rowNum).getCell(col).value
      if (v === null || v === undefined) return 0
      if (typeof v === 'number') return v
      if (typeof v === 'object' && 'result' in v) {
        const r = Number((v as { result?: unknown }).result)
        return isNaN(r) ? 0 : r
      }
      const n = parseFloat(String(v))
      return isNaN(n) ? 0 : n
    }

    let totalMaxTJ = 0
    let totalMaxEX = 0
    let totalMaxTRIM = 0
    let totalMaxAnnuel = 0
    let hasAnyMatchedSubject = allCourseRowsForMaxima.size > 0

    // ⠂ Calculer MAXIMA — ⚠ TOTAUX EXACTS (correctif utilisateur) :
    // la ligne MAXIMA GENERAUX doit contenir la SOMME EXACTE des maxima
    // affichés dans les lignes cours du bulletin (colonnes B, E, G, U),
    // QUEL QUE SOIT le barème de l'établissement. Les multiples dérivés
    // (maxTJ×2, ×4, ×12) ne sont plus qu'un REPLI : ils ne correspondent
    // pas aux barèmes réels quand un cours a un ratio différent
    // (ex: maxTJ=10 mais maxEX=10 au lieu de 20).
    // exactMaxByRow est rempli pendant le remplissage des cours : il
    // mémorise, ligne par ligne, les maxima réellement écrits
    // (template ?? DB ?? barème LECT standard), indépendamment du filtre
    // d'export (les colonnes E/G/K/M/Q/S/U peuvent être vidées selon la
    // sélection, les valeurs mémorisées restent complètes).
    for (const rowNum of allCourseRowsForMaxima) {
      const exact = exactMaxByRow.get(rowNum)
      if (exact) {
        totalMaxTJ += exact.tj
        totalMaxEX += exact.ex
        totalMaxTRIM += exact.trim
        totalMaxAnnuel += exact.annuel
      } else {
        // Repli : lire les cellules (E/G/U si présentes, sinon dériver de B)
        const b = readCellNum(rowNum, 2)
        const e = readCellNum(rowNum, 5)
        const g = readCellNum(rowNum, 7)
        const u = readCellNum(rowNum, 21)
        totalMaxTJ += b
        totalMaxEX += e > 0 ? e : b * 2
        totalMaxTRIM += g > 0 ? g : b * 4
        totalMaxAnnuel += u > 0 ? u : b * 12
      }
    }
    const exactCount = [...allCourseRowsForMaxima].filter(r => exactMaxByRow.has(r)).length
    console.log(`[BULLETIN_FILL] MAXIMA exacts par cours: maxTJ=${totalMaxTJ}, maxEX=${totalMaxEX}, maxTRIM=${totalMaxTRIM}, maxAnnuel=${totalMaxAnnuel} (${exactCount}/${allCourseRowsForMaxima.size} lignes exactes)`)

    // Si aucun sujet matché, fallback : sommer depuis les sous-totaux + isolés
    // (hors DOMAINE DU DÉVELOPPEMENT PERSONNEL, même règle d'exclusion)
    if (!hasAnyMatchedSubject) {
      const rowsToSum = [
        ...sousTotalsToRecalc.filter(st => !st.courseRows.some(cr => isExcludedFromMaxima(cr))).map(st => st.rowNum),
        ...isolatedCourseRows.filter(r => !isExcludedFromMaxima(r)),
      ]
      for (const rowNum of rowsToSum) {
        const getNum = (col: number): number => {
          const v = bulletinWs.getRow(rowNum).getCell(col).value
          if (typeof v === 'number') return v
          if (typeof v === 'string') return parseFloat(v) || 0
          if (v && typeof v === 'object' && 'result' in v) return Number((v as { result?: unknown }).result) || 0
          return 0
        }
        totalMaxTJ += getNum(2)   // B
        totalMaxEX += getNum(5)   // E
        totalMaxTRIM += getNum(7) // G
        totalMaxAnnuel += getNum(21) // U
      }
      console.log(`[BULLETIN_FILL] MAXIMA fallback from ${rowsToSum.length} rows: maxTJ=${totalMaxTJ}, maxEX=${totalMaxEX}, maxTRIM=${totalMaxTRIM}, maxAnnuel=${totalMaxAnnuel}`)
    }

    // ⚠ Mémoriser les totaux pour la ré-écriture post-nettoyage (voir plus bas).
    computedMaxima = { maxTJ: totalMaxTJ, maxEX: totalMaxEX, maxTRIM: totalMaxTRIM, maxAnnuel: totalMaxAnnuel }

    const maximaRow = bulletinWs.getRow(maximaRowNum)

    // Map : chaque colonne → quelle somme MAX utiliser
    // Périodes (max = maxTJ) : B, C, D, I, J, O, P
    // Examens (max = maxEX)  : E, F, K, L, Q, R
    // Trimestres (max = maxTRIM): G, H, M, N, S, T
    // Annuel (max = maxAnnuel): U, V
    const colToMax: { [col: number]: number } = {
      2: totalMaxTJ, 3: totalMaxTJ, 4: totalMaxTJ, 9: totalMaxTJ, 10: totalMaxTJ, 15: totalMaxTJ, 16: totalMaxTJ,
      5: totalMaxEX, 6: totalMaxEX, 11: totalMaxEX, 12: totalMaxEX, 17: totalMaxEX, 18: totalMaxEX,
      7: totalMaxTRIM, 8: totalMaxTRIM, 13: totalMaxTRIM, 14: totalMaxTRIM, 19: totalMaxTRIM, 20: totalMaxTRIM,
      21: totalMaxAnnuel, 22: totalMaxAnnuel,
    }

    for (const colStr of Object.keys(colToMax)) {
      const col = Number(colStr)
      const val = colToMax[col]
      const cell = maximaRow.getCell(col)
      cell.value = val > 0 ? val : null
      // ⚠ Réduire la police pour MAXIMA (les valeurs sont grandes)
      cell.font = { size: 7, bold: true }
      cell.alignment = { horizontal: 'center', vertical: 'middle' }
    }
    maximaRow.commit()
    console.log(`[BULLETIN_FILL] MAXIMA GENERAUX row ${maximaRowNum}: maxTJ=${totalMaxTJ} → B,C,D,I,J,O,P; maxEX=${totalMaxEX} → E,F,K,L,Q,R; maxTRIM=${totalMaxTRIM} → G,H,M,N,S,T; maxAnnuel=${totalMaxAnnuel} → U,V`)

    // ⚠ TOTAUX = somme des NOTES RÉELLES (pas des MAX).
    // Pour chaque colonne de notes (C, D, F, H, I, J, L, N, O, P, R, T, V),
    // on somme les valeurs des lignes cours.
    // Les colonnes MAX (B, E, G, K, M, Q, S, U) restent vides pour TOTAUX.
    if (totauxRowNum > 0 && totauxRowNum !== maximaRowNum) {
      const totauxRow = bulletinWs.getRow(totauxRowNum)
      
      // ⚠ TOTAUX = somme des SOUS-TOTAUX + cours isolés (pas des cours individuels)
      // Les sous-totaux ont déjà été recalculés (ils contiennent les sommes correctes
      // des cours de leur section). Les cours isolés (comme LECT-ECRIT) sont ajoutés
      // directement. Cela correspond à la structure du template.
      // ⚠ RÈGLE DPC : comme pour MAXIMA GENERAUX, la ligne TOTAUX (points de
      // l'élève) ne somme que les branches comptées — le sous-total du
      // DOMAINE DU DÉVELOPPEMENT PERSONNEL et ses cours isolés éventuels
      // sont exclus, pour que POURCENTAGE = TOTAUX / MAXIMA GENERAUX reste
      // cohérent (numérateur et dénominateur sur les mêmes branches).
      const rowsToSumForTotaux: number[] = []
      for (const st of sousTotalsToRecalc) {
        if (!st.courseRows.some(cr => isExcludedFromMaxima(cr))) {
          rowsToSumForTotaux.push(st.rowNum)  // sous-total row
        }
      }
      for (const ir of isolatedCourseRows) {
        if (!isExcludedFromMaxima(ir)) {
          rowsToSumForTotaux.push(ir)  // isolated course row
        }
      }
      
      // Colonnes de notes à sommer
      const gradeColsToSum = [3, 4, 6, 8, 9, 10, 12, 14, 15, 16, 18, 20, 22]
      
      for (const col of gradeColsToSum) {
        let sum = 0
        let hasValue = false
        for (const rowNum of rowsToSumForTotaux) {
          const cellVal = bulletinWs.getRow(rowNum).getCell(col).value
          let numVal = 0
          if (typeof cellVal === 'number') { numVal = cellVal; hasValue = true }
          else if (typeof cellVal === 'string') { numVal = parseFloat(cellVal) || 0; if (numVal !== 0) hasValue = true }
          else if (cellVal !== null && cellVal !== undefined && typeof cellVal === 'object' && 'result' in cellVal) {
            numVal = Number((cellVal as { result?: unknown }).result) || 0; if (numVal !== 0) hasValue = true
          }
          sum += numVal
        }
        const tCell = totauxRow.getCell(col)
        tCell.value = hasValue ? Math.round(sum * 100) / 100 : null
        // ⚠ Réduire la police pour TOTAUX (les valeurs sont grandes)
        tCell.font = { size: 7, bold: true }
        tCell.alignment = { horizontal: 'center', vertical: 'middle' }
      }
      
      // Vider les colonnes MAX (B, E, G, K, M, Q, S, U) pour TOTAUX
      for (const col of [2, 5, 7, 11, 13, 17, 19, 21]) {
        totauxRow.getCell(col).value = null
      }
      
      totauxRow.commit()
      console.log(`[BULLETIN_FILL] TOTAUX row ${totauxRowNum}: summed ${rowsToSumForTotaux.length} rows (${sousTotalsToRecalc.length} sous-totaux + ${isolatedCourseRows.length} isolés)`)

      // ⚠ SPÉCIAL PRIMAIRE (niveaux 3-6) : TOTAUX et MAXIMA GENERAUX doivent
      // être IDENTIQUES. Pour chaque type de colonne :
      //   - MAX cols (B, E, G, K, M, Q, S, U) = valeurs CALCULÉES depuis les
      //     maxTJ du template (totalMaxTJ, totalMaxEX, totalMaxTRIM, totalMaxAnnuel)
      //   - NOTES cols (C, D, F, H, I, J, L, N, O, P, R, T, V) = COPIÉES de TOTAUX
      // On ÉCRIT ces valeurs dans MAXIMA GENERAUX ET TOTAUX (les deux lignes
      // correspondent exactement).
      //
      // Valeurs calculées (différentes selon le niveau) :
      //   3ème/4ème : maxTJ=300, maxEX=600, maxTRIM=1200, maxAnnuel=3600
      //   5ème      : maxTJ=310, maxEX=620, maxTRIM=1240, maxAnnuel=3720
      //   6ème      : maxTJ=calculé, etc.
      if ((level === 1 || level === 2 || level === 3 || level === 4 || level === 5 || level === 6) && maximaRowNum > 0) {
        // Map : chaque MAX col → sa valeur calculée
        const fixedMaxByCol: { [col: number]: number } = {
          2: totalMaxTJ,          // B = MAX per
          5: totalMaxEX,          // E = MAX EX T1
          7: totalMaxTRIM,        // G = MAX TRIM T1
          11: totalMaxEX,         // K = MAX EX T2
          13: totalMaxTRIM,       // M = MAX TRIM T2
          17: totalMaxEX,         // Q = MAX EX T3
          19: totalMaxTRIM,       // S = MAX TRIM T3
          21: totalMaxAnnuel,     // U = MAX ANNUEL
        }
        // NOTES cols à recopier de TOTAUX → MAXIMA GENERAL
        const notesColsToCopy = [3, 4, 6, 8, 9, 10, 12, 14, 15, 16, 18, 20, 22]
        const maximaRowFix = bulletinWs.getRow(maximaRowNum)
        const totauxRowFix = bulletinWs.getRow(totauxRowNum)

        // 1) MAX cols = valeurs fixes (dans les deux lignes)
        for (const colStr of Object.keys(fixedMaxByCol)) {
          const col = Number(colStr)
          const val = fixedMaxByCol[col]
          const mCell = maximaRowFix.getCell(col)
          mCell.value = val
          mCell.font = { size: 7, bold: true }
          mCell.alignment = { horizontal: 'center', vertical: 'middle' }
          const tCell = totauxRowFix.getCell(col)
          tCell.value = val
          tCell.font = { size: 7, bold: true }
          tCell.alignment = { horizontal: 'center', vertical: 'middle' }
        }

        // 2) NOTES cols = COPIÉES de TOTAUX → MAXIMA GENERAL
        //    (récopie PTS OBT : 1èP, 2èP, EX, TRIM, ..., ANNUEL)
        for (const col of notesColsToCopy) {
          const srcVal = totauxRowFix.getCell(col).value
          const dstCell = maximaRowFix.getCell(col)
          // Copier la valeur telle quelle (number, null, ou résultat de formule)
          if (srcVal === null || srcVal === undefined) {
            dstCell.value = null
          } else if (typeof srcVal === 'object' && 'result' in srcVal) {
            const r = (srcVal as { result?: unknown }).result
            dstCell.value = (typeof r === 'number') ? r : (r !== null && r !== undefined ? String(r) : null)
          } else {
            dstCell.value = srcVal
          }
          dstCell.font = { size: 7, bold: true }
          dstCell.alignment = { horizontal: 'center', vertical: 'middle' }
        }

        maximaRowFix.commit()
        totauxRowFix.commit()
        console.log(`[BULLETIN_FILL] [3ème] MAXIMA GENERAUX = TOTAUX (identiques): MAX fixes (B=300, E/K/Q=600, G/M/S=1200, U=3600) + NOTES cols copiées depuis TOTAUX`)
      }
    }
  }
  try {
    // ⚠ IMPORTANT : Le rang et le pourcentage sont calculés sur la PÉRIODE
    // SÉLECTIONNÉE, pas sur toutes les notes.
    const gradeFilter: { trimester?: string; type?: string } = {}
    if (selection === '1er') gradeFilter.trimester = '1er'
    else if (selection === '2eme') gradeFilter.trimester = '2eme'
    else if (selection === '3eme') gradeFilter.trimester = '3eme'
    else if (selection === 'p1') { gradeFilter.trimester = '1er'; gradeFilter.type = '1ère période' }
    else if (selection === 'p2') { gradeFilter.trimester = '1er'; gradeFilter.type = '2ème période' }
    else if (selection === 'p3') { gradeFilter.trimester = '2eme'; gradeFilter.type = '3ème période' }
    else if (selection === 'p4') { gradeFilter.trimester = '2eme'; gradeFilter.type = '4ème période' }
    else if (selection === 'p5') { gradeFilter.trimester = '3eme'; gradeFilter.type = '5ème période' }
    else if (selection === 'p6') { gradeFilter.trimester = '3eme'; gradeFilter.type = '6ème période' }
    else if (selection === 'examen') { gradeFilter.type = 'examen' }

    const classmates = await db.student.findMany({
      where: { classId: student.class?.id || '' },
      select: { id: true },
    })

    const totals: { studentId: string; total: number }[] = []
    for (const cm of classmates) {
      const where: Record<string, unknown> = { studentId: cm.id, schoolYear }
      if (gradeFilter.trimester) where.trimester = gradeFilter.trimester
      if (gradeFilter.type) where.type = gradeFilter.type
      const cmGrades = await db.grade.findMany({ where, select: { value: true } })
      const total = cmGrades.reduce((sum, g) => sum + g.value, 0)
      totals.push({ studentId: cm.id, total })
    }
    totals.sort((a, b) => b.total - a.total)
    const studentTotal = totals.find(t => t.studentId === student.id)?.total || 0
    const rank = totals.findIndex(t => t.studentId === student.id) + 1

    // Pourcentage = total élève / max possible pour la période sélectionnée
    const maxWhere: Record<string, unknown> = { studentId: student.id, schoolYear }
    if (gradeFilter.trimester) maxWhere.trimester = gradeFilter.trimester
    if (gradeFilter.type) maxWhere.type = gradeFilter.type
    const maxGrades = await db.grade.findMany({ where: maxWhere, select: { maxValue: true } })
    const maxTotal = maxGrades.reduce((sum, g) => sum + g.maxValue, 0)
    const pourcentage = maxTotal > 0 ? Math.round((studentTotal / maxTotal) * 1000) / 10 : 0

    console.log(`[BULLETIN_FILL] Rank: ${rank}/${totals.length} | total: ${studentTotal}/${maxTotal} | ${pourcentage}% | sel: ${selection}`)

    // Trouver et remplir RANG et POURCENTAGE dans le BULLETIN
    // ⚠ IMPORTANT : Le rang et le pourcentage vont dans les colonnes de NOTES
    // (C, D, F, H, I, J, L, N, O, P, R, T, V) — PAS dans la colonne B (MAX per).
    // La colonne B reste vide pour les lignes POURCETAGE et PLACE.
    // ⚠ Pour TOUTES les sélections (all, 1er, 2eme, p1, etc.), on calcule
    // le rang/pourcentage pour chaque colonne via fillRankPerColumn /
    // fillPourcentagePerColumn, puis on vide les colonnes non-sélectionnées.
    for (let rowNum = 1; rowNum <= bulletinWs.rowCount; rowNum++) {
      const prow = bulletinWs.getRow(rowNum)
      for (let colNum = 1; colNum <= 25; colNum++) {
        const cell = prow.getCell(colNum)
        const val = cell.value
        let valStr = ''
        if (val !== null && val !== undefined) {
          if (typeof val === 'object' && 'result' in val) valStr = String((val as { result?: unknown }).result ?? '')
          else valStr = String(val)
        }
        if (valStr.toUpperCase().includes('RANG') || valStr.toUpperCase().includes('PLACE') || valStr.toUpperCase().includes('RANK')) {
          // ⚠ NE PAS mettre le rang dans la colonne B (MAX per).
          // La colonne B doit rester vide pour PLACE.
          prow.getCell(colNum + 1).value = null  // Vider B
          
          // Calculer le rang pour chaque colonne de notes (C-V)
          // fillRankPerColumn remplit C(3) à V(22) en sautant B
          await fillRankPerColumn(bulletinWs, rowNum, colNum + 1, student, classmates, schoolYear, db, gradeColMap)
          
          // Vider les colonnes non-sélectionnées
          for (const entry of gradeColMap) {
            if (!shouldFill(entry)) {
              prow.getCell(entry.col).value = null
            }
          }
          // Vider les colonnes TRIM non-calculées
          for (const tc of trimColMap) {
            if (!shouldCalcTrim(tc.trim)) {
              prow.getCell(tc.ptsCol).value = null
            }
          }
          // Vider V (annuel) si pas all
          if (selection !== 'all') {
            prow.getCell(22).value = null
          }
          // Vider les colonnes MAX (B déjà vidé, E, G, K, M, Q, S, U)
          for (const c of [5, 7, 11, 13, 17, 19, 21]) {
            prow.getCell(c).value = null
          }
          console.log(`[BULLETIN_FILL] Rang at row ${rowNum}: filled per-column (B empty)`)
        }
        if (valStr.toUpperCase().includes('POURC') || valStr === '%') {
          // ⚠ NE PAS mettre le pourcentage dans la colonne B (MAX per).
          prow.getCell(colNum + 1).value = null  // Vider B
          
          // Calculer le pourcentage pour chaque colonne de notes (C-V)
          // ⚠ fallback : si le template n'a PAS de ligne TOTAUX (5ème/6ème),
          // on somme directement les lignes SOUS-TOTAL + les cours isolés.
          // ⚠ RÈGLE DPC : le numérateur du pourcentage somme les mêmes
          // branches que le MAXIMA GENERAUX (dénominateur) — hors DOMAINE
          // DU DÉVELOPPEMENT PERSONNEL.
          await fillPourcentagePerColumn(
            bulletinWs, rowNum, colNum + 1, student, schoolYear, db,
            [
              ...sousTotalsToRecalc.filter(st => !st.courseRows.some(cr => isExcludedFromMaxima(cr))).map(st => st.rowNum),
              ...isolatedCourseRows.filter(r => !isExcludedFromMaxima(r)),
            ],
          )
          
          // Vider les colonnes non-sélectionnées
          for (const entry of gradeColMap) {
            if (!shouldFill(entry)) {
              prow.getCell(entry.col).value = null
            }
          }
          // Vider les colonnes TRIM non-calculées
          for (const tc of trimColMap) {
            if (!shouldCalcTrim(tc.trim)) {
              prow.getCell(tc.ptsCol).value = null
            }
          }
          // Vider V (annuel) si pas all
          if (selection !== 'all') {
            prow.getCell(22).value = null
          }
          // Vider les colonnes MAX (B déjà vidé, E, G, K, M, Q, S, U)
          for (const c of [5, 7, 11, 13, 17, 19, 21]) {
            prow.getCell(c).value = null
          }
          console.log(`[BULLETIN_FILL] Pourcentage at row ${rowNum}: filled per-column (B empty)`)
        }
      }
    }
  } catch (rankErr) {
    console.warn('[BULLETIN_FILL] Rank calculation failed:', rankErr instanceof Error ? rankErr.message : rankErr)
  }

  // Remplacer TOUTES les formules restantes par leurs valeurs (déjà fait
  // dans l'étape 12e2, mais on le refait ici pour être sûr)
  bulletinWs.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (cell.value !== null && cell.value !== undefined && typeof cell.value === 'object') {
        const cv = cell.value as unknown as Record<string, unknown>
        if ('formula' in cv || 'sharedFormula' in cv) {
          const result = cv.result
          cell.value = (result === null || result === undefined ? '' : result) as string | number | boolean | null
        }
      }
    })
  })

  // ⚠ CRITIQUE — Nettoyage final : vider TOUTES les colonnes non-sélectionnées
  // dans TOUTES les lignes du BULLETIN (pas seulement les lignes cours).
  // Sans cette étape, les lignes MAXIMA GENERAUX, POURCETAGE, PLACE,
  // les lignes sans nom (Row 21), et les matières non-matchées gardent
  // les anciennes valeurs du template pour les périodes non-sélectionnées.
  //
  // Colonnes à vider selon la sélection :
  //   C(3)=1èP, D(4)=2èP, F(6)=EX T1, H(8)=TRIM T1
  //   I(9)=3èP, J(10)=4èP, L(12)=EX T2, N(14)=TRIM T2
  //   O(15)=5èP, P(16)=6èP, R(18)=EX T3, T(20)=TRIM T3
  //   V(22)=ANNUEL
  // Et les MAX: E(5)=MAX EX T1, G(7)=MAX TRIM T1, K(11), M(13), Q(17), S(19), U(21)
  const colsToClear = new Set<number>()
  for (const entry of gradeColMap) {
    if (!shouldFill(entry)) {
      colsToClear.add(entry.col) // Vider la colonne grade
    }
  }
  // Vider les colonnes TRIM non-calculées
  for (const tc of trimColMap) {
    if (!shouldCalcTrim(tc.trim)) {
      colsToClear.add(tc.ptsCol) // H, N, ou T
    }
  }
  // Vider les colonnes MAX pour les trimestres non-sélectionnés
  if (!(selection === 'all' || selection === '1er' || selection.startsWith('p1') || selection.startsWith('p2') || selection === 'examen')) {
    colsToClear.add(5); colsToClear.add(7) // E, G (T1 MAX)
  }
  if (!(selection === 'all' || selection === '2eme' || selection.startsWith('p3') || selection.startsWith('p4'))) {
    colsToClear.add(11); colsToClear.add(13) // K, M (T2 MAX)
  }
  if (!(selection === 'all' || selection === '3eme' || selection.startsWith('p5') || selection.startsWith('p6'))) {
    colsToClear.add(17); colsToClear.add(19) // Q, S (T3 MAX)
  }
  // Vider U (MAX ANNUEL) si pas all
  if (selection !== 'all') {
    colsToClear.add(21)
  }
  // Vider V (PTS ANNUEL) si pas all/trimester
  if (selection !== 'all' && selection !== '1er' && selection !== '2eme' && selection !== '3eme') {
    colsToClear.add(22)
  }

  // ⚠ Remplir le petit tableau "RESULTAT FINAL" en dessous de SIGNATURE.
  // Ce tableau contient:
  //   - Moyenne École (sur 50) = pourcentage annuel × 50 / 100
  //   - Moyenne TENAFEP (sur 50) = 0 (pas de données TENAFEP)
  //   - Total (sur 100) = Moyenne École + Moyenne TENAFEP
  // Le tableau se trouve dans les lignes après SIGNATURE (rows 66-69 selon le template).
  let resultFinalRow = -1
  let moyEcoleRow = -1
  let moyTenafepRow = -1
  let totalRow = -1
  // ⚠ Boucle top-down pour trouver RESULTAT en premier, puis les lignes suivantes.
  // La boucle bottom-up précédente échouait car TOTAL (ligne 69) était rencontré
  // avant RESULTAT (ligne 66), et la condition `moyEcoleRow > 0` était fausse.
  for (let r = 11; r <= bulletinWs.rowCount; r++) {
    const aVal = bulletinWs.getRow(r).getCell(1).value
    let aStr = ''
    if (aVal) {
      if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
      else aStr = String(aVal)
    }
    const upper = aStr.toUpperCase().trim()
    if (upper.includes('RESULTAT FINAL') || upper.includes('RESULTAT')) {
      if (resultFinalRow < 0) resultFinalRow = r
    }
    // Une fois qu'on a trouvé RESULTAT, on cherche les lignes du petit tableau
    // qui se trouvent EN DESSOUS (MOYENNE ECOLE, MOYENNE TENAFEP, TOTAL).
    if (resultFinalRow > 0 && r > resultFinalRow) {
      if (upper.includes('MOYENNE') && upper.includes('ECOLE') && moyEcoleRow < 0) moyEcoleRow = r
      if (upper.includes('MOYENNE') && (upper.includes('TENAFEP') || upper.includes('EXAMEN')) && moyTenafepRow < 0) moyTenafepRow = r
      if (upper === 'TOTAL' && totalRow < 0) totalRow = r
    }
  }
  console.log(`[BULLETIN_FILL] Petit tableau: RESULTAT=${resultFinalRow}, MOY_ECOLE=${moyEcoleRow}, MOY_TENAFEP=${moyTenafepRow}, TOTAL=${totalRow}`)
  if (moyEcoleRow > 0) {
    // Calculer la moyenne école = (total obtenu / max total) × 50
    let moyEcole = 0
    if (totauxRowNum > 0) {
      const vVal = bulletinWs.getRow(totauxRowNum).getCell(22).value
      let totalObtenu = 0
      if (typeof vVal === 'number') totalObtenu = vVal
      else if (vVal && typeof vVal === 'object' && 'result' in vVal) totalObtenu = Number((vVal as { result?: unknown }).result) || 0
      // maxTotal from MAXIMA row col U
      let maxTotal = 0
      if (maximaRowNum > 0) {
        const uVal = bulletinWs.getRow(maximaRowNum).getCell(21).value
        if (typeof uVal === 'number') maxTotal = uVal
        else if (uVal && typeof uVal === 'object' && 'result' in uVal) maxTotal = Number((uVal as { result?: unknown }).result) || 0
      }
      if (maxTotal > 0) moyEcole = Math.round((totalObtenu / maxTotal) * 50 * 100) / 100
    }
    // Moyenne École (col B-D merged) = moyEcole
    const moyCell = bulletinWs.getRow(moyEcoleRow).getCell(2)
    moyCell.value = moyEcole
    moyCell.font = { size: 9, bold: true }
    moyCell.alignment = { horizontal: 'center', vertical: 'middle' }
    console.log(`[BULLETIN_FILL] Petit tableau: Moyenne École = ${moyEcole}/50 (row ${moyEcoleRow})`)
  }
  if (moyTenafepRow > 0) {
    // Moyenne TENAFEP = 0 (pas de données TENAFEP pour l'instant)
    const tenCell = bulletinWs.getRow(moyTenafepRow).getCell(2)
    tenCell.value = 0
    tenCell.font = { size: 9, bold: true }
    tenCell.alignment = { horizontal: 'center', vertical: 'middle' }
    console.log(`[BULLETIN_FILL] Petit tableau: Moyenne TENAFEP = 0/50 (row ${moyTenafepRow})`)
  }
  if (totalRow > 0 && moyEcoleRow > 0) {
    // Total = Moyenne École + Moyenne TENAFEP
    const moyEcoleCell = bulletinWs.getRow(moyEcoleRow).getCell(2)
    let moyEcoleVal = 0
    if (typeof moyEcoleCell.value === 'number') moyEcoleVal = moyEcoleCell.value
    const moyTenafepVal = moyTenafepRow > 0 ? 0 : 0
    const total = Math.round((moyEcoleVal + moyTenafepVal) * 100) / 100
    const totCell = bulletinWs.getRow(totalRow).getCell(2)
    totCell.value = total
    totCell.font = { size: 9, bold: true }
    totCell.alignment = { horizontal: 'center', vertical: 'middle' }
    console.log(`[BULLETIN_FILL] Petit tableau: Total = ${total}/100 (row ${totalRow})`)
  }

  // ⚠ NE PAS fusionner G{resultFinalRow}:V{totalRow}.
  // L'utilisateur veut que G-V reste comme cellules séparées avec AUCUNE bordure,
  // pas une cellule fusionnée. Le code de bordures dans renderBulletinFromTemplate
  // appliquera cell.border = {} sur chaque cellule G-V individuellement.
  if (resultFinalRow > 0 && totalRow > 0 && resultFinalRow <= totalRow) {
    // Vider les valeurs des cellules G-V du petit tableau (mais ne pas fusionner)
    for (let r = resultFinalRow; r <= totalRow; r++) {
      for (let c = 7; c <= 22; c++) { // G=7 à V=22
        const cell = bulletinWs.getRow(r).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }
    console.log(`[BULLETIN_FILL] Vidé G${resultFinalRow}:V${totalRow} (sans fusion, bordures gérées plus tard)`)
  }

  // Track les cellules déjà définies par cellOverrides (ne pas les vider)
  const overrideKeys = new Set(cellOverrides.map(o => `${o.rowNum}_${o.col}`))

  console.log(`[BULLETIN_FILL] Final cleanup: clearing ${colsToClear.size} columns in all rows`)
  bulletinWs.eachRow({ includeEmpty: true }, (row, rowNum) => {
    if (rowNum < 11) return // Skip headers (rows 1-10)
    // ⚠ BANNIÈRES FUSIONNÉES (titres de domaines/sous-domaines : A11:V11
    // « DOMAINE DES LANGUES », A12:V12 « LANGUES CONGOLAISES », …,
    // A53:V53 « DOMAINE DU DÉVELOPPEMENT PERSONNEL ») : dans ExcelJS,
    // écrire dans une cellule ESCLAVE d'une fusion écrit dans la cellule
    // MAÎTRE (col A ou B). Vider les colonnes non-sélectionnées sur ces
    // lignes EFFAÇAIT les titres de sections des exports filtrés
    // (1er/2eme/3eme, p1…p6, examen). On saute donc toutes les colonnes
    // couvertes par une bannière fusionnée de la ligne.
    const bannerRange = bannerRowMasters.get(rowNum)
    for (const col of colsToClear) {
      // Ne pas vider les cellules qui ont été explicitement définies
      if (overrideKeys.has(`${rowNum}_${col}`)) continue
      // Ne pas toucher aux cellules d'une bannière fusionnée (titre)
      if (bannerRange && col >= bannerRange.left && col <= bannerRange.right) continue
      const cell = row.getCell(col)
      if (cell.value !== null && cell.value !== undefined) {
        cell.value = null
      }
    }
    // ⚠ Fix: aligner les titres de domaine à GAUCHE (col A)
    // Les titres comme "DOMAINE DES LANGUES" s'affichaient à droite
    const aCell = row.getCell(1)
    if (aCell.value) {
      let aStr = ''
      if (typeof aCell.value === 'object' && 'result' in aCell.value) {
        aStr = String((aCell.value as { result?: unknown }).result ?? '')
      } else if (typeof aCell.value === 'string') {
        aStr = aCell.value
      }
      if (aStr.toUpperCase().includes('DOMAINE') || aStr.toUpperCase().includes('DOMIANE')) {
        aCell.alignment = { horizontal: 'left', vertical: 'middle' }
      }
    }
  })

  // ⚠ CRITIQUE — « Additionner les maxima généraux à toutes les périodes et
  // examens » : quand le template N'A PAS de ligne TOTAUX (5ème/6ème de la
  // famille bulletin_6_LISTE), la ligne MAXIMA GENERAUX est la SEULE ligne de
  // synthèse et porte les maxima sur TOUTES les colonnes. Le nettoyage final
  // ci-dessus vient de vider les colonnes des périodes/examens non-sélectionnés
  // — on ré-écrit donc les maxima sur toutes les colonnes, quel que soit le
  // filtre d'export (all, 1er, 2eme, p1…p6, examen).
  //   - B (MAX per), C/D (périodes T1), I/J (T2), O/P (T3)  → SOMME des maxTJ
  //   - E (MAX EX T1), F, K/L (T2), Q/R (T3)                → SOMME des maxEX
  //   - G (MAX TRIM T1), H, M/N (T2), S/T (T3)              → SOMME des maxTRIM
  //   - U (MAX ANNUEL), V                                   → SOMME des maxAnnuel
  if (maximaRowNum > 0 && totauxRowNum < 0 && computedMaxima) {
    const colToMax: { [col: number]: number } = {
      2: computedMaxima.maxTJ, 3: computedMaxima.maxTJ, 4: computedMaxima.maxTJ, 9: computedMaxima.maxTJ, 10: computedMaxima.maxTJ, 15: computedMaxima.maxTJ, 16: computedMaxima.maxTJ,
      5: computedMaxima.maxEX, 6: computedMaxima.maxEX, 11: computedMaxima.maxEX, 12: computedMaxima.maxEX, 17: computedMaxima.maxEX, 18: computedMaxima.maxEX,
      7: computedMaxima.maxTRIM, 8: computedMaxima.maxTRIM, 13: computedMaxima.maxTRIM, 14: computedMaxima.maxTRIM, 19: computedMaxima.maxTRIM, 20: computedMaxima.maxTRIM,
      21: computedMaxima.maxAnnuel, 22: computedMaxima.maxAnnuel,
    }
    const mRow = bulletinWs.getRow(maximaRowNum)
    for (const colStr of Object.keys(colToMax)) {
      const col = Number(colStr)
      const cell = mRow.getCell(col)
      cell.value = colToMax[col]
      cell.font = { size: 7, bold: true }
      cell.alignment = { horizontal: 'center', vertical: 'middle' }
    }
    mRow.commit()
    console.log(`[BULLETIN_FILL] MAXIMA GENERAUX ré-écrits sur TOUTES les colonnes (pas de ligne TOTAUX) : maxTJ=${computedMaxima.maxTJ} → B,C,D,I,J,O,P ; maxEX=${computedMaxima.maxEX} → E,F,K,L,Q,R ; maxTRIM=${computedMaxima.maxTRIM} → G,H,M,N,S,T ; maxAnnuel=${computedMaxima.maxAnnuel} → U,V`)
  }

  // ⚠ Arrondir TOUTES les valeurs numériques à 2 décimales pour éviter
  // le dépassement de caractères dans les cellules (ex: 15.700000000000001)
  bulletinWs.eachRow({ includeEmpty: true }, (row, rowNum) => {
    if (rowNum < 11) return // Skip headers (rows 1-10)
    for (let col = 2; col <= 22; col++) {
      const cell = row.getCell(col)
      const v = cell.value
      if (v === null || v === undefined) continue
      // Valeur numérique simple
      if (typeof v === 'number') {
        cell.value = Math.round(v * 100) / 100
        continue
      }
      // Objet avec formule et résultat
      if (typeof v === 'object' && v !== null && 'result' in v) {
        const r = (v as { result?: unknown }).result
        if (typeof r === 'number') {
          const rounded = Math.round(r * 100) / 100
          // Remplacer par la valeur arrondie (supprime la formule)
          cell.value = rounded
        }
      }
    }
  })

  console.log('[BULLETIN_FILL] Done')
}

/**
 * Rend un bulletin rempli pour un élève à partir du template Excel
 * de sa promotion. Retourne le buffer xlsx modifié + métadonnées.
 */
// ⚠ PORTABILITÉ IMPRESSION (toutes machines / OS / Offices / imprimantes) :
// marges d'impression SÛRES 0,5" (12,7 mm — équivalent du préréglage
// « Étroites » d'Excel). Les marges nulles (0") puis trop fines (0,25" =
// 6,35 mm) des templates d'origine faisaient tomber la bordure extérieure et
// la dernière partie du bulletin (décisions/signatures) dans la zone NON
// IMPRIMABLE des imprimantes sur d'autres ordinateurs → bordure coupée, pied
// masqué. 12,7 mm couvre la zone morte de quasiment toutes les imprimantes
// (laser ≈ 4,2 mm, jet d'encre ≈ 6,3–12,7 mm). Ces marges sont utilisées à
// la fois pour le budget « une page » et pour le XML final.
const PRINT_MARGIN_IN = 0.5 // gauche / droite / haut / bas (pouces)
// ⚠ header/footer < PRINT_MARGIN_IN : des marges d'en-tête/pied ≥ à la marge
// de page font que certains Offices réservent CET espace EN PLUS de la marge
// haute/basse (→ la dernière ligne bascule en page 2). 0.3" reste dans la
// marge de 0.5" (valeur par défaut d'Excel).
const PRINT_HDRFTR_IN = 0.3 // en-tête / pied de page (pouces)

export async function renderBulletinFromTemplate(params: {
  studentId: string
  classId?: string
  schoolYear: string
  selection?: string // 'all' | '1er' | '2eme' | '3eme' | 'p1'..'p6' | 'examen'
}): Promise<RenderResult | RenderError> {
  const { studentId, schoolYear } = params
  const selection = params.selection || 'all'
  console.log('[BULLETIN_RENDER] starting for student', studentId, '| year', schoolYear, '| selection:', selection)

  // 1. Charger l'élève + classe
  const student = await db.student.findUnique({
    where: { id: studentId },
    include: {
      user: { select: { userCode: true } },
      class: { select: { id: true, name: true, level: true, promotion: true, institutionId: true } },
    },
  })
  if (!student) return { error: 'Élève introuvable', code: 'NO_STUDENT' }
  if (!student.class) return { error: "L'élève n'a pas de classe assignée", code: 'NO_CLASS' }

  const institutionId = student.class.institutionId
  if (!institutionId) return { error: "La classe n'a pas d'institution", code: 'NO_CLASS' }

  // 2. Détecter le niveau (1-12)
  const level = detectClassLevel(student.class.name, student.class.level)
  if (level === 0) {
    return {
      error: `Impossible de détecter le niveau à partir du nom de classe "${student.class.name}"`,
      code: 'NO_LEVEL',
    }
  }

  // 3. Trouver le template + son MediaFile (pas de relation directe dans
  //    le schéma Prisma, on charge en deux étapes)
  //    Priorité aux modèles ORIGINAUX (source='original') — cf. findPreferredTemplate
  const template = await findPreferredTemplate(institutionId, level)
  if (!template) {
    return {
      error: `Aucun template bulletin uploadé pour le niveau ${levelLabel(level)} (${level}). Uploadez-le dans Paramètres → Institution → Modèles de bulletins.`,
      code: 'NO_TEMPLATE',
    }
  }
  let mediaFile: Awaited<ReturnType<typeof db.mediaFile.findUnique>> = null
  if (template.mediaFileId) {
    mediaFile = await db.mediaFile.findUnique({ where: { id: template.mediaFileId } })
  }
  if (!mediaFile?.data) {
    return { error: 'Le fichier Excel du template est introuvable', code: 'NO_MEDIAFILE' }
  }

  // 4. Décoder le xlsx
  //    cellFormula: true — PRÉSERVER les formules (VLOOKUP etc.) lors de la lecture.
  //    Sans cette option, SheetJS peut perdre les formules pendant le round-trip.
  const xlsxBuffer = Buffer.from(mediaFile.data, 'base64')
  const wb = XLSX.read(xlsxBuffer, { type: 'buffer', cellStyles: true, cellDates: true, cellFormula: true })

  // 5. Trouver la feuille LISTE pour ce niveau
  const sheetName = findListeSheet(wb.SheetNames, level)
  if (!sheetName) {
    return { error: 'Aucune feuille dans le fichier template', code: 'NO_LISTE_SHEET' }
  }
  const ws = wb.Sheets[sheetName]
  if (!ws) {
    return { error: `Feuille "${sheetName}" introuvable dans le template`, code: 'NO_LISTE_SHEET' }
  }

  // 6. Parser les en-têtes (rows 1-2)
  const data: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null })
  const headerRow1 = data[0] || []
  // row 2 = labels période/examen (pas besoin de parser en détail, on connaît le pattern)

  // 7. Identifier les colonnes de matières
  const subjectColumns = identifySubjectColumns(headerRow1)
  if (subjectColumns.length === 0) {
    return { error: "Aucune matière détectée dans la feuille LISTE du template", code: 'NO_LISTE_SHEET' }
  }

  // 8. Construire un cache des matières DB pour cette institution
  const subjectCache = new Map<string, { id: string; name: string; title: string | null; subtitle: string | null }[]>()

  // 9. Pour chaque matière du template, trouver les matières DB correspondantes
  //    (un header composé comme "Exp. Orale & Vocabulaire" peut matcher
  //    plusieurs matières DB — on somme leurs notes).
  const matchedSubjects = await Promise.all(
    subjectColumns.map(async (sc) => {
      const dbSubjects = await matchSubjectsToDb(sc.subjectName, sc.rawHeader, institutionId, subjectCache)
      // DEBUG: log matching results for the first 10 subjects
      console.log('[BULLETIN_MATCH] col', sc.startCol + 1, '| rawHeader:', JSON.stringify(sc.rawHeader).substring(0, 60), '| subjectName:', JSON.stringify(sc.subjectName).substring(0, 40), '| matches:', dbSubjects.length, dbSubjects.map(s => s.name).slice(0, 3).join(','))
      return { column: sc, dbSubjects }
    })
  )

  // 10. Charger toutes les notes de l'élève pour l'année scolaire
  const grades = await db.grade.findMany({
    where: {
      studentId,
      schoolYear,
    },
    select: {
      subjectId: true,
      value: true,
      maxValue: true,
      type: true,
      trimester: true,
    },
  })
  // Index : subjectId → Map<key=`${trimester}|${type}`, number[]>
  // ⚠ IMPORTANT : On normalise les clés en NFC (composed Unicode form) pour
  // éviter les problèmes de matching entre '3ème période' (composed) et
  // '3ème période' (decomposed). Sans cette normalisation, les notes de
  // T2 et T3 peuvent ne pas être trouvées si la DB stocke les types avec
  // une forme Unicode différente du cellTypeMap.
  const gradesBySubject = new Map<string, Map<string, number[]>>()
  for (const g of grades) {
    if (!gradesBySubject.has(g.subjectId)) gradesBySubject.set(g.subjectId, new Map())
    const key = canonicalGradeKey(g.trimester, g.type)
    if (!gradesBySubject.get(g.subjectId)!.has(key)) {
      gradesBySubject.get(g.subjectId)!.set(key, [])
    }
    gradesBySubject.get(g.subjectId)!.get(key)!.push(g.value)
  }

  // 11. Préparer la ligne de l'élève
  // Mapping des 9 colonnes par matière → (trimester, type)
  const cellTypeMap: Array<{ trimester: string; type: string }> = [
    { trimester: '1er', type: '1ère période' },
    { trimester: '1er', type: '2ème période' },
    { trimester: '1er', type: 'examen' },
    { trimester: '2eme', type: '3ème période' },
    { trimester: '2eme', type: '4ème période' },
    { trimester: '2eme', type: 'examen' },
    { trimester: '3eme', type: '5ème période' },
    { trimester: '3eme', type: '6ème période' },
    { trimester: '3eme', type: 'examen' },
  ]

  // Ligne élève : 11 colonnes identité + N×9 colonnes notes
  const studentRow: unknown[] = new Array(headerRow1.length).fill(null)
  // Identité
  studentRow[0] = `${student.lastName || ''} ${student.firstName || ''}`.trim() // NOMS
  studentRow[1] = student.user.userCode || '' // NÂ° ID
  studentRow[2] = student.gender || '' // SEXE
  studentRow[3] = student.dateOfBirth || '' // DATE DE NAISS
  studentRow[4] = student.class.name // CLASSE
  // Cols 5-10 (NÂ° PERM, PROVINCE, VILLE, COMMUNE, ECOLE, CODE) : laisser vide

  // Notes : pour chaque matière du template, placer les 9 valeurs
  // ⚠ IMPORTANT : On suit les matières déjà utilisées pour éviter que
  // deux colonnes "Exp. Orale" (une pour Français, une pour Langues
  // congolaises) ne pointent vers la MÊME matière DB. Chaque colonne
  // doit utiliser une matière DIFFÉRENTE.
  let gradesInserted = 0
  const usedSubjectIds = new Set<string>() // Track les matières déjà assignées
  for (const { column, dbSubjects } of matchedSubjects) {
    if (dbSubjects.length === 0) continue

    // ⚠ Trouver la première matière NON ENCORE UTILISÉE qui A DES NOTES.
    // On ne prend pas juste la première non-utilisée — on veut celle qui
    // a des grades pour cet élève, sinon la colonne sera vide.
    let bestDbSub = dbSubjects.find(s =>
      !usedSubjectIds.has(s.id) && gradesBySubject.has(s.id)
    )
    // Si aucune non-utilisée avec notes, fallback : première avec notes
    if (!bestDbSub) {
      bestDbSub = dbSubjects.find(s => gradesBySubject.has(s.id)) || dbSubjects[0]
    }
    // Marquer cette matière comme utilisée
    usedSubjectIds.add(bestDbSub.id)

    for (let i = 0; i < 9; i++) {
      const { trimester, type } = cellTypeMap[i]
      const key = canonicalGradeKey(trimester, type)
      // ⚠ IMPORTANT : On utilise UNIQUEMENT la matière choisie (bestDbSub).
      let cellValue: number | null = null
      const subjGrades = gradesBySubject.get(bestDbSub.id)
      if (subjGrades) {
        const cellValues = subjGrades.get(key)
        if (cellValues && cellValues.length > 0) {
          cellValue = cellValues[cellValues.length - 1]
        }
      }
      if (cellValue !== null) {
        studentRow[column.startCol + i] = cellValue
        gradesInserted++
      }
    }
  }

  // ⚠ Calculer le total annuel DIRECTEMENT depuis les notes placées dans la
  // LISTE (les mêmes notes que le bulletin visualisé utilise via VLOOKUP).
  // On ne PAS se base sur fillBulletinSheetDirectly (qui fait son propre
  // matching et peut donner des résultats différents).
  // Pour chaque matière matched, on somme les 9 notes (6 périodes + 3 examens).
  let computedAnnualTotal = 0
  const usedSubjectIdsForTotal = new Set<string>()
  for (const { column, dbSubjects } of matchedSubjects) {
    if (dbSubjects.length === 0) continue
    // Choisir la même matière DB que le remplissage LISTE
    let bestDbSub = dbSubjects.find(s =>
      !usedSubjectIdsForTotal.has(s.id) && gradesBySubject.has(s.id)
    )
    if (!bestDbSub) {
      bestDbSub = dbSubjects.find(s => gradesBySubject.has(s.id)) || dbSubjects[0]
    }
    usedSubjectIdsForTotal.add(bestDbSub.id)
    const subjGrades = gradesBySubject.get(bestDbSub.id)
    if (subjGrades) {
      for (let i = 0; i < 9; i++) {
        const { trimester, type } = cellTypeMap[i]
        const key = canonicalGradeKey(trimester, type)
        const cellValues = subjGrades.get(key)
        if (cellValues && cellValues.length > 0) {
          computedAnnualTotal += cellValues[cellValues.length - 1]
        }
      }
    }
  }
  computedAnnualTotal = Math.round(computedAnnualTotal * 100) / 100
  console.log(`[BULLETIN_RENDER] Computed annual total from matched subjects: ${computedAnnualTotal} (gradesInserted=${gradesInserted})`)

  // 12. ⚠ CRITIQUE — Utiliser ExcelJS pour modifier le template (pas SheetJS).
  //     SheetJS community perd 89% du formatage (styles, bordures, fusions,
  //     largeurs de colonnes) pendant le round-trip lecture→écriture.
  //     ExcelJS préserve ces éléments car il modifie le XML existant au lieu
  //     de le reconstruire from scratch.
  //
  //     Approche :
  //       a. Charger le template original avec ExcelJS (préserve tout le formatage)
  //       b. Effacer les données des rows 3+ dans la feuille LISTE
  //       c. Insérer la ligne de l'élève à row 3
  //       d. Mettre à jour BULLETIN!I3 avec le nom de l'élève
  //       e. Écrire le buffer (le formatage original est préservé)
  //       f. Post-traiter avec JSZip pour ajouter fullCalcOnLoad
  console.log('[BULLETIN_RENDER] Loading template with ExcelJS for style-preserving modification...')

  const exceljsWb = new ExcelJS.Workbook()
  await exceljsWb.xlsx.load(xlsxBuffer as unknown as ArrayBuffer)

  // 12a. Trouver la feuille LISTE dans ExcelJS (par nom)
  const listeWs = exceljsWb.getWorksheet(sheetName)
  if (!listeWs) {
    return { error: `Feuille "${sheetName}" introuvable après chargement ExcelJS`, code: 'NO_LISTE_SHEET' }
  }

  // 12b. Effacer toutes les lignes à partir de row 3 (row 1 et 2 = headers).
  //      On parcourt chaque ligne de row 3 jusqu'à la dernière, et on met
  //      chaque cellule à null. On préserve les styles de la ligne (pour
  //      que la ligne élève hérite du bon formatage).
  const lastRow = listeWs.rowCount
  console.log(`[BULLETIN_RENDER] Clearing LISTE rows 3 to ${lastRow}...`)
  for (let rowNum = 3; rowNum <= lastRow; rowNum++) {
    const row = listeWs.getRow(rowNum)
    // Mettre chaque cellule à null tout en préservant le style
    const lastCol = (headerRow1 as unknown[]).length || listeWs.columnCount
    for (let colNum = 1; colNum <= lastCol; colNum++) {
      const cell = row.getCell(colNum)
      // On efface la valeur mais on garde le style (cell.style reste intact)
      cell.value = null
    }
    // Marquer la ligne comme modifiée pour qu'ExcelJS la réécrive
    row.commit()
  }

  // 12c. Insérer la ligne élève à row 3.
  //      ExcelJS utilise 1-based indexing pour les rows ET les columns.
  //      studentRow est 0-based (index 0 = colonne A), donc on décale de +1.
  console.log(`[BULLETIN_RENDER] Inserting student data at LISTE row 3...`)
  const studentRowData = listeWs.getRow(3)
  // Identité (colonnes A à E = 1 à 5)
  // A3 = NOMS, B3 = NÂ° ID, C3 = SEXE, D3 = DATE DE NAISS, E3 = CLASSE
  studentRowData.getCell(1).value = `${student.lastName || ''} ${student.firstName || ''}`.trim() // NOMS
  studentRowData.getCell(2).value = student.user.userCode || '' // NÂ° ID
  studentRowData.getCell(3).value = student.gender || '' // SEXE
  // dateOfBirth : ExcelJS gère les dates comme objets Date
  if (student.dateOfBirth) {
    try {
      const dob = new Date(student.dateOfBirth)
      if (!isNaN(dob.getTime())) {
        studentRowData.getCell(4).value = dob
      } else {
        studentRowData.getCell(4).value = student.dateOfBirth
      }
    } catch {
      studentRowData.getCell(4).value = student.dateOfBirth
    }
  } else {
    studentRowData.getCell(4).value = null
  }
  studentRowData.getCell(5).value = student.class.name // CLASSE

  // ⚠ NOUVEAU — Insérer ville, commune, N° élève, N° PERM dans LISTE
  // LISTE headers: F=NÂ° PERM, G=PROVINCE, H=VILLE, I=COMMUNE, J=ECOLE, K=CODE
  // On utilise K (CODE) pour le N° élève (9 chiffres) et F pour N° PERM (13 chiffres)
  const studentAny = student as unknown as Record<string, unknown>
  studentRowData.getCell(6).value = (studentAny.numeroPerm as string) || ''  // F = NÂ° PERM
  studentRowData.getCell(8).value = (studentAny.ville as string) || ''       // H = VILLE
  studentRowData.getCell(9).value = (studentAny.commune as string) || ''     // I = COMMUNE
  studentRowData.getCell(11).value = (studentAny.numeroEleve as string) || '' // K = CODE (N° élève)

  // Notes : pour chaque matière, placer les 9 valeurs dans les colonnes correspondantes
  // studentRow était préparé avec les valeurs aux bons index (0-based)
  // On réutilise les valeurs déjà calculées dans studentRow[]
  for (let colIdx = 0; colIdx < studentRow.length; colIdx++) {
    const val = studentRow[colIdx]
    if (val === null || val === undefined) continue
    // Sauter les 5 premières colonnes (identité, déjà remplies ci-dessus)
    if (colIdx < 5) continue
    // ExcelJS : colonne = colIdx + 1 (1-based), row = 3
    const cell = studentRowData.getCell(colIdx + 1)
    if (typeof val === 'number') {
      cell.value = val
    } else {
      cell.value = String(val)
    }
  }
  studentRowData.commit()
  console.log(`[BULLETIN_RENDER] Student row inserted: ${gradesInserted} grades placed`)

  // 12d. ⚠ CRITIQUE — Mettre à jour BULLETIN!I3 avec le nom de l'élève.
  //      La feuille BULLETIN contient 247 formules VLOOKUP qui utilisent
  //      la cellule I3 comme clé de recherche pour puller les données de
  //      l'élève depuis LISTE.
  const bulletinWsExceljs = exceljsWb.getWorksheet('BULLETIN')
  if (bulletinWsExceljs) {
    // ⚠ Nom de l'élève en MAJUSCULES
    const studentName = `${student.lastName || ''} ${student.firstName || ''}`.trim().toUpperCase()
    // I3 = colonne I (9ème colonne, 1-based), row 3
    const i3Cell = bulletinWsExceljs.getCell('I3')
    i3Cell.value = studentName
    console.log('[BULLETIN_RENDER] BULLETIN!I3 mis à jour avec le nom élève (MAJ):', studentName)

    // ⚠ Insérer l'année scolaire selon l'année sélectionnée dans le tableau de bord
    // Le schoolYear passé en paramètre est comme "2024-2025"
    // Le template contient "ANNEE SCOLAIRE 20….. - 20….." → remplacer par l'année réelle
    const r7cell = bulletinWsExceljs.getRow(7).getCell(1)
    let r7val: string
    if (r7cell.value) {
      if (typeof r7cell.value === 'object' && 'result' in r7cell.value) {
        r7val = String((r7cell.value as { result?: unknown }).result ?? '')
      } else if (typeof r7cell.value === 'string') {
        r7val = r7cell.value
      } else {
        r7val = String(r7cell.value)
      }
    } else {
      r7val = ''
    }
    // Utiliser le schoolYear passé en paramètre (ex: "2024-2025")
    // Si schoolYear contient un "-", on l'utilise directement
    // Sinon, on calcule à partir de l'année courante
    let schoolYearStr: string
    if (schoolYear && schoolYear.includes('-')) {
      schoolYearStr = schoolYear.replace(/\s/g, '')
    } else if (schoolYear && schoolYear.length === 4) {
      const y = parseInt(schoolYear)
      schoolYearStr = `${y}-${y + 1}`
    } else {
      const currentYear = new Date().getFullYear()
      schoolYearStr = `${currentYear}-${currentYear + 1}`
    }
    // Remplacer "20….. - 20….." par l'année scolaire
    const updatedR7 = r7val.replace(/20[….]+\s*-\s*20[….]+/g, schoolYearStr)
      .replace(/20\.{2,}\s*-\s*20\.{2,}/g, schoolYearStr)
      .replace(/ANNEE SCOLAIRE\s*20[^\d]*-\s*20[^\d]*/g, `ANNEE SCOLAIRE ${schoolYearStr}`)
    if (updatedR7 !== r7val) {
      bulletinWsExceljs.getRow(7).getCell(1).value = updatedR7
      console.log('[BULLETIN_RENDER] Année scolaire insérée (selon sélection):', schoolYearStr)
    }

    // ⚠ NOUVEAU — Écrire directement ville, commune, N° élève, N° PERM
    // dans l'en-tête du BULLETIN (rows 3-6) AVEC LES ÉTIQUETTES.
    // On préserve le formatage du template (font, fill, border) et on
    // ajuste l'alignment pour que le texte avec étiquette tienne dans la cellule.
    const sAny = student as unknown as Record<string, unknown>
    const ville = (sAny.ville as string) || ''
    const commune = (sAny.commune as string) || ''
    const numeroEleve = (sAny.numeroEleve as string) || ''
    const numeroPerm = (sAny.numeroPerm as string) || ''

    // Helper : écrire une valeur avec étiquette en préservant le format du template
    const writeWithLabel = (rowNum: number, col: number, label: string, value: string) => {
      if (!value) return
      const cell = bulletinWsExceljs.getRow(rowNum).getCell(col)
      // Préserver le font existant (size, bold, color) du template
      const existingFont = cell.font
      cell.value = `${label} ${value}`
      // Ajuster l'alignment : réduire l'indent pour que le texte avec étiquette tienne
      cell.alignment = {
        horizontal: 'left',
        vertical: 'middle',
        indent: 1,  // indent réduit (le template utilise 13, trop grand avec étiquette)
        wrapText: false,
      }
      // Préserver le font du template
      if (existingFont) {
        cell.font = existingFont
      }
    }

    // Helper : écrire avec étiquette en alignment center (pour col I)
    const writeWithLabelCenter = (rowNum: number, col: number, label: string, value: string) => {
      if (!value) return
      const cell = bulletinWsExceljs.getRow(rowNum).getCell(col)
      const existingFont = cell.font
      cell.value = `${label} ${value}`
      cell.alignment = {
        horizontal: 'center',
        vertical: 'middle',
        wrapText: false,
      }
      if (existingFont) {
        cell.font = existingFont
      }
    }

    // Col A (rows 3-5) — étiquettes gauche EN MAJUSCULES
    writeWithLabel(3, 1, 'VILLE :', ville)
    writeWithLabel(4, 1, 'COMMUNE :', commune)
    // Row 5 col A = École — utiliser le nom de l'institution depuis la DB
    // (pas "C.S EXCEL" du template)
    let institutionName = ''
    try {
      const inst = await db.institution.findUnique({
        where: { id: student.class?.institutionId || '' },
        select: { name: true }
      })
      institutionName = inst?.name || ''
    } catch { institutionName = '' }
    if (institutionName) {
      writeWithLabel(5, 1, '\u00c9COLE :', institutionName)
    } else {
      // Fallback : utiliser la valeur du template
      const ecoleVal = bulletinWsExceljs.getRow(5).getCell(1).value
      let ecoleStr = ''
      if (ecoleVal) {
        if (typeof ecoleVal === 'object' && 'result' in ecoleVal) ecoleStr = String((ecoleVal as { result?: unknown }).result ?? '')
        else if (typeof ecoleVal === 'string') ecoleStr = ecoleVal
        else ecoleStr = String(ecoleVal)
      }
      if (ecoleStr && !ecoleStr.toLowerCase().startsWith('école') && !ecoleStr.toLowerCase().startsWith('ecole')) {
        writeWithLabel(5, 1, '\u00c9COLE :', ecoleStr)
      }
    }

    // ⚠ Code et N° PERM écrits en TEXTE SIMPLE (sans cases quadrillées) pour éviter le débordement.
    // ⚠ Code commence au même endroit que École (A6:H6 merged, même indent que writeWithLabel)
    // ⚠ N° PERM commence au même endroit que Classe (I6:V6 merged, même indent que writeWithLabel)
    // Toutes les étiquettes en MAJUSCULES.

    if (numeroEleve) {
      // Utiliser writeWithLabel pour avoir le MÊME indent que École (indent: 1)
      writeWithLabel(6, 1, 'CODE :', numeroEleve)
      console.log('[BULLETIN_RENDER] CODE écrit en texte simple:', numeroEleve)
    }

    if (numeroPerm) {
      // Utiliser writeWithLabel pour avoir le MÊME indent que Classe (indent: 1)
      writeWithLabel(6, 9, 'NÂ° PERM :', numeroPerm)
      console.log('[BULLETIN_RENDER] N° PERM écrit en texte simple:', numeroPerm)
    }

    // Col I (rows 3-5) — étiquettes droite EN MAJUSCULES
    // ⚠ Nom (row 3) et Date de naissance (row 4) doivent avoir le MÊME alignment
    // pour être au même niveau visuel
    writeWithLabel(3, 9, 'NOM :', studentName)
    // Row 4 col I = Date de naissance — même alignment que Nom (left, indent 1)
    let dobStr = ''
    if (student.dateOfBirth) {
      try {
        const dob = new Date(student.dateOfBirth)
        if (!isNaN(dob.getTime())) {
          dobStr = dob.toLocaleDateString('fr-FR')
        } else {
          dobStr = String(student.dateOfBirth)
        }
      } catch {
        dobStr = String(student.dateOfBirth)
      }
    }
    if (dobStr) {
      writeWithLabel(4, 9, 'DATE DE NAISSANCE :', dobStr)
    }
    // Row 5 col I = Classe
    const className = student.class?.name || ''
    if (className) {
      writeWithLabel(5, 9, 'CLASSE :', className)
    }
    // ⚠ SEXE : afficher "SEXE : M" ou "SEXE : F" dans Q5 (zone réservée Q5:V5)
    // Le template a Q5:V5 merged contenant "M" — c'est le champ SEXE
    const gender = student.gender || ''
    if (gender) {
      const sexCell = bulletinWsExceljs.getRow(5).getCell(17)  // Q = col 17
      const sexLabel = gender.toUpperCase().startsWith('M') ? 'M' : gender.toUpperCase().startsWith('F') ? 'F' : gender
      sexCell.value = `SEXE : ${sexLabel}`
      sexCell.alignment = { horizontal: 'center', vertical: 'middle' }
      const sexFont = sexCell.font || {}
      sexCell.font = { ...sexFont, size: 11, bold: true }
      console.log('[BULLETIN_RENDER] SEXE écrit dans Q5:', sexLabel)
    }

    // ⚠ N° PERM est déjà écrit dans la section combinée ci-dessus (Code + N° PERM)

    // ⚠ Configurer la mise en page pour impression Excel
    // Le bulletin doit REMPLIR toute la page A4 portrait sans être coupé.
    // 
    // Le template original a ~50 lignes. A4 portrait = ~813 points imprimables
    // (avec marges 0.2"). On calcule la hauteur exacte pour remplir la page.
    //
    // Hauteur totale disponible: ~813 points
    // Header rows 1-10: ~235 points (row 1 = 64.5, autres = ~15-22)
    // Data rows 11-46: 36 rows
    // Footer rows 47-50: 4 rows
    // Total data+footer rows: 40
    // Available: 813 - 235 = 578 points pour 40 rows = ~14.5 par row
    //
    // Pour REMPLIR la page, on augmente légèrement et laisse fitToHeight=1
    // faire l'ajustement exact.
    // ⚠ Les hauteurs de lignes sont définies APRÈS fillBulletinSheetDirectly
    // (plus bas dans le code) pour ne pas être écrasées.

    // 2. Augmenter la taille de police pour les données (rows 11-46)
    for (let r = 11; r <= 46; r++) {
      const row = bulletinWsExceljs.getRow(r)
      for (let c = 1; c <= 22; c++) {
        const cell = row.getCell(c)
        if (cell.value !== null && cell.value !== undefined) {
          const existingFont = cell.font || {}
          // Garder la taille existante si >= 9, sinon mettre à 9
          if (!existingFont.size || existingFont.size < 9) {
            cell.font = {
              ...existingFont,
              size: 9,
            }
          }
        }
      }
    }
    
    // 3. ⚠ PRÉSERVER la mise en page du template (ne pas override pageSetup/marges/printArea).
    // Le template a déjà: scale=69, fitToPage=true, marges ajustées, printArea=A1:V70.
    // Le post-traitement XML (plus bas) se chargera d'ajuster scale et marges pour
    // remplir toute la page A4.
    console.log('[BULLETIN_RENDER] Mise en page du template préservée (post-traitement XML ajustera scale+marges)')
  } else {
    console.log('[BULLETIN_RENDER] Pas de feuille BULLETIN dans le template — skip I3 update')
  }

  // 12e. ⚠ CRITIQUE — Recalculer les formules VLOOKUP de la feuille BULLETIN
  //      en JavaScript (sans LibreOffice).
  //
  //      Ni ExcelJS ni SheetJS ne calculent les formules — ils gardent les
  //      valeurs cachées (.result) telles quelles. Après modification de
  //      LISTE + BULLETIN!I3, les 247 formules VLOOKUP ont des valeurs
  //      cachées STALE (de l'ancien élève du template original).
  //
  //      Sur Vercel, LibreOffice (soffice) n'est PAS disponible — on ne peut
  //      pas convertir le xlsx en HTML via soffice. Il faut donc recalculer
  //      les VLOOKUP nous-mêmes pour que l'aperçu ExcelJS affiche les bonnes
  //      valeurs.
  //
  //      Le pattern de formule est :
  //        =IF(I3<>"",VLOOKUP(I3,LISTE!A3:HP72,N,FALSE),"")
  //      On parse N (l'index de colonne à retourner), on cherche le nom de
  //      l'élève dans LISTE colonne A (rows 3+), et on récupère la valeur à
  //      la colonne N (offset depuis A).
  console.log('[BULLETIN_RENDER] Recalculating VLOOKUP formulas in BULLETIN sheet (no LibreOffice needed)...')
  if (bulletinWsExceljs) {
    recalculateBulletinFormulas(exceljsWb, sheetName, 'BULLETIN')

    // 12e2. ⚠ CRITIQUE — Remplacer TOUTES les formules restantes par leurs
    //       valeurs calculées (pas seulement VLOOKUP).
    //
    //       Sur Windows, Excel propose un bouton "Activer le contenu" qui
    //       recalcule les formules à l'ouverture. Mais sur Android, iOS,
    //       macOS et Ubuntu, ce bouton n'existe pas — les formules affichent
    //       leurs valeurs CACHÉES STALE (du template original).
    //
    //       En remplaçant TOUTES les cellules formule par leur valeur
    //       calculée (ou vide si pas de valeur), on garantit que le fichier
    //       Excel affiche les bonnes données sur TOUS les navigateurs
    //       (Windows, Mac, Linux, Android, iOS) — sans besoin de recalc.
    console.log('[BULLETIN_RENDER] Replacing ALL remaining formulas with their cached values...')
    let replacedCount = 0
    bulletinWsExceljs.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (
          cell.value !== null &&
          cell.value !== undefined &&
          typeof cell.value === 'object'
        ) {
          const cellVal = cell.value as unknown as Record<string, unknown>
          // Gérer les cellules avec formule propre ET les cellules avec
          // formule partagée (sharedFormula). Les deux causent l'erreur
          // "Shared Formula master must exist" si on remplace le master
          // sans aussi remplacer les cells qui le référencent.
          if ('formula' in cellVal || 'sharedFormula' in cellVal) {
            const result = cellVal.result
            // Si le résultat est null/undefined, on met une chaîne vide
            cell.value = (result === null || result === undefined ? '' : result) as string | number | boolean | null
            replacedCount++
          }
        }
      })
    })
    console.log(`[BULLETIN_RENDER] Replaced ${replacedCount} remaining formula cells (including shared formulas) with their values`)
  }

  // 12e3. ⚠ CRITIQUE — Remplir DIRECTEMENT la feuille BULLETIN avec les notes
  //       de l'élève, les PTS OBT calculés, les sous-totaux et le rang.
  //       On ne depend plus des VLOOKUP — on remplit chaque ligne du BULLETIN
  //       ligne par ligne, en respectant la sélection (trimestre/période).
  // ⚠ Lignes de données pilotées par BULLETIN_ROW_HEIGHT — collectées pour
  // l'ajustement « une page A4 » (portée FUNCTION pour être visible partout).
  const dataRowNumbers: number[] = []
  const BULLETIN_ROW_HEIGHT_FALLBACK = 15.5
  // Échelle d'impression de SECOURS (sans fitToPage) : calculée par le bloc
  // « une page » pour que la LARGEUR du bulletin (colonnes A..V) tienne dans
  // la zone imprimable avec les marges sûres. Écrite dans le XML en plus de
  // fitToPage 1×1 : les Offices qui ignorent fitToPage impriment sur 1 page.
  let fallbackPrintScalePct: number | null = null
  if (bulletinWsExceljs) {
    // ⚠ Agrandir la largeur du bulletin pour qu'il remplisse TOUTE la page A4 portrait
    // tout en restant sur UNE SEULE page.
    //
    // Calcul: A4 ratio W/H = 8.27/11.69 = 0.707
    // Template naturel: 141.68 units (10.33 in) x 1185 pts (16.45 in) → ratio = 0.628
    // Pour que fit-to-page remplisse 100% largeur ET hauteur, il faut ratio = 0.707.
    // Avec height ≈ 16.88 in (après ajustements), width doit être = 11.94 in = 164 units.
    // Soit col A += 22 units (32.71 → 54.71).
    // À l'échelle 69%: width = 11.94 * 0.69 = 8.24 in (99.6% A4), height = 16.88 * 0.69 = 11.65 in (99.7% A4)

    // ⚠ Fixer la hauteur de la ligne 65 (vide entre SIGNATURE et RESULTAT FINAL).
    // Dans le template, row 65 a height=5.25 (trop petit). On la met à 15
    // (légèrement compressée pour que le bulletin tienne sur UNE SEULE page A4,
    // sans toucher à la largeur qui remplit déjà la page).
    bulletinWsExceljs.getRow(65).height = 15
    console.log(`[BULLETIN_RENDER] Row 65 height fixée à 15`)

    // ⚠ Le footer (row 70) est plafonné plus bas (cap 100) pour tenir sur UNE page —
    // on n'augmente PLUS sa hauteur de +20 pts.

    await fillBulletinSheetDirectly(
      bulletinWsExceljs,
      listeWs,
      matchedSubjects,
      gradesBySubject,
      student as unknown as { id: string; lastName: string; firstName: string; gender: string | null; dateOfBirth: string | null; user: { userCode: string | null }; class: { id: string; name: string; level: string; promotion: string | null; institutionId: string } | null },
      selection,
      db,
      schoolYear,
      level,
    )

    // ⚠ Définir les hauteurs de lignes APRÈS fillBulletinSheetDirectly
    // pour qu'elles ne soient pas écrasées par le traitement.
    // APPLICATION, CONDUITE, SIGNATURE doivent avoir la MÊME hauteur que MAXIMA GENERAUX.
    
    // Trouver dynamiquement les rows MAXIMA, TOTAUX, POURCETAGE, PLACE, APPLICATION, CONDUITE, SIGNATURE, FOOTER
    // ⚠ IMPORTANT : footerRow = -1 par défaut (pas de footer si non trouvé)
    let maximaRow = 46, totauxRow = 47, pourcetageRow = 48, placeRow = 49, applicationRow = 50, conduiteRow = -1, signatureRow = -1, footerRow = -1
    for (let r = 40; r <= Math.max(bulletinWsExceljs.rowCount, 62); r++) {
      const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
      let aStr = ''
      if (aVal) {
        if (typeof aVal === 'object') {
          if ('result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
          else if ('richText' in aVal) aStr = (aVal as { richText: { text: string }[] }).richText.map(rt => rt.text).join('')
          else aStr = String(aVal)
        } else aStr = String(aVal)
      }
      const upper = normalizeLabel(aStr)
      if (upper.includes('MAXIMA')) maximaRow = r
      if (upper === 'TOTAUX') totauxRow = r
      if (upper.includes('POURC')) pourcetageRow = r
      if (upper.includes('PLACE') || upper.includes('RANG')) placeRow = r
      if (upper === 'APPLICATION') applicationRow = r
      if (upper === 'CONDUITE') conduiteRow = r
      if (upper === 'SIGNATURE') signatureRow = r
      if (
        upper.includes('ÉLÈVE PASSE') ||
        upper.includes('ELEVE PASSE') ||
        upper.includes('CLASSE SUPÉRIEURE') ||
        upper.includes('CLASSE SUPERIEURE') ||
        upper.includes('BULLETIN EST SANS VALEUR') ||
        upper.includes('BIFFER LA MENTION') ||
        upper.includes("CHEF D'ETABLISSEMENT") ||
        upper.includes('CHEF D ETABLISSEMENT') ||
        upper.includes("SCEAU DE L'ECOLE")
      ) {
        footerRow = r
      }
    }

    console.log(`[BULLETIN_RENDER] Rows trouvés: MAXIMA=${maximaRow}, TOTAUX=${totauxRow}, POURC=${pourcetageRow}, PLACE=${placeRow}, APP=${applicationRow}, COND=${conduiteRow}, SIGN=${signatureRow}, FOOTER=${footerRow}`)

    // ⚠ Hauteur des lignes de données : 15.5 pt (au lieu de 16) pour que le bulletin
    // complet tienne sur UNE SEULE page A4, SANS réduire la largeur
    // (la largeur remplissant déjà ~100% de la page A4 reste strictement inchangée).
    // ⚠ GÉNÉRALISATION : le budget A4 dépend du niveau (nombre de lignes de données),
    // donc un ajustement automatique est fait plus bas (« tenir sur une page A4 »)
    // qui compresse ces lignes davantage si nécessaire — TOUS les niveaux tiennent
    // ainsi sur une page, avec exactement la même largeur.
    const BULLETIN_ROW_HEIGHT = 15.5

    // Hauteur des lignes de données (11 à MAXIMA) — 15.5
    for (let r = 11; r <= maximaRow; r++) {
      bulletinWsExceljs.getRow(r).height = BULLETIN_ROW_HEIGHT
      dataRowNumbers.push(r)
    }
    for (let r = maximaRow + 1; r < applicationRow; r++) {
      // ⚠ POURCETAGE : ligne plus PETITE (police réduite + hauteur 12 pt)
      // — gérée séparément juste après, hors des lignes de données compressibles.
      if (pourcetageRow > 0 && r === pourcetageRow) continue
      bulletinWsExceljs.getRow(r).height = BULLETIN_ROW_HEIGHT
      dataRowNumbers.push(r)
    }
    // ⚠ Ligne POURCETAGE : réduire la taille de la ligne et des cellules.
    //   - hauteur 12 pt (plus fine que les lignes de notes ~15 pt)
    //   - libellé « POURCETAGE » en 9 pt (au lieu de 12)
    //   - les valeurs sont écrites en 7 pt gras par fillPourcentagePerColumn
    // ⚠ Hors de dataRowNumbers : la compression « 1 page A4 » ne doit PAS
    // écraser cette hauteur (elle ne compresse que les lignes de données).
    if (pourcetageRow > 0) {
      bulletinWsExceljs.getRow(pourcetageRow).height = 12
      const pLabelCell = bulletinWsExceljs.getRow(pourcetageRow).getCell(1)
      const pFont = pLabelCell.font || {}
      pLabelCell.font = { ...pFont, size: 9, bold: true }
    }
    bulletinWsExceljs.getRow(applicationRow).height = BULLETIN_ROW_HEIGHT
    dataRowNumbers.push(applicationRow)
    for (let c = 2; c <= 22; c++) {
      const cell = bulletinWsExceljs.getRow(applicationRow).getCell(c)
      if (cell.value !== null && cell.value !== undefined) cell.value = null
    }
    if (conduiteRow > 0) {
      bulletinWsExceljs.getRow(conduiteRow).height = BULLETIN_ROW_HEIGHT
      dataRowNumbers.push(conduiteRow)
      for (let c = 2; c <= 22; c++) {
        const cell = bulletinWsExceljs.getRow(conduiteRow).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }
    // ⚠ Ligne SIGNATURE : plus HAUTE (30 pt au lieu de 15.5) pour laisser un
    // petit espace où écrire / voir le NOM et la SIGNATURE. Hors de
    // dataRowNumbers : la compression « 1 page A4 » compense sur les lignes
    // de données (budget identique, toujours une seule page).
    if (signatureRow > 0) {
      bulletinWsExceljs.getRow(signatureRow).height = 30
      for (let c = 2; c <= 22; c++) {
        const cell = bulletinWsExceljs.getRow(signatureRow).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }

    // ⚠ QUADRILLER les deux premières colonnes (A et B) des lignes
    // APPLICATION et CONDUITE : cases fermées sur les 4 côtés (haut, bas,
    // gauche, droite). Dans le template, la cellule B de ces lignes est
    // remplie de noir (marqueur « non applicable ») et les cases ne sont
    // pas fermées — on la blanchit pour obtenir une vraie case où écrire.
    {
      const appCondThin = { style: 'thin' as const, color: { argb: 'FF000000' } }
      for (const r of [applicationRow, conduiteRow]) {
        if (r <= 0) continue
        for (const c of [1, 2]) {
          const cell = bulletinWsExceljs.getRow(r).getCell(c)
          cell.border = { top: appCondThin, bottom: appCondThin, left: appCondThin, right: appCondThin }
          if (c === 2) {
            // Supprimer le fond noir du template → case blanche quadrillée
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } }
          }
        }
      }
      console.log(`[BULLETIN_RENDER] Colonnes A+B quadrillées pour APPLICATION (row ${applicationRow}) et CONDUITE (row ${conduiteRow})`)
    }

    // ⚠ Détecter la ligne du pied de page (footer).
    // On cherche d'abord une ligne avec du texte long ("L'élève", "passe", etc.)
    // APRÈS SIGNATURE. Si on la trouve, on l'utilise comme actualFooterRow.
    // Sinon, fallback sur signatureRow + 1.
    let actualFooterRow = -1
    if (signatureRow > 0) {
      // Chercher la ligne du footer (texte long contenant "élève", "passe", "classe")
      for (let r = signatureRow + 1; r <= Math.min(signatureRow + 10, bulletinWsExceljs.rowCount); r++) {
        const val = bulletinWsExceljs.getRow(r).getCell(1).value
        if (val) {
          let s = ''
          if (typeof val === 'object' && 'result' in val) s = String((val as { result?: unknown }).result ?? '')
          else s = String(val)
          if (s.length > 20 && (s.toLowerCase().includes('élève') || s.toLowerCase().includes('eleve') ||
              s.toLowerCase().includes('passe') || s.toLowerCase().includes('classe') ||
              s.toLowerCase().includes('bulletin'))) {
            actualFooterRow = r
            break
          }
        }
      }
    }
    // Fallback: si pas trouvé, utiliser signatureRow + 1
    if (actualFooterRow < 0) {
      actualFooterRow = signatureRow > 0 ? signatureRow + 1 : footerRow
    }
    if (actualFooterRow < 0) {
      if (conduiteRow > 0) {
        actualFooterRow = conduiteRow + 1
      } else if (applicationRow > 0) {
        actualFooterRow = applicationRow + 1
      } else {
        for (let r = maximaRow + 5; r <= maximaRow + 15; r++) {
          const val = bulletinWsExceljs.getRow(r).getCell(1).value
          if (val === null || val === undefined || String(val).trim() === '') {
            actualFooterRow = r
            break
          }
        }
      }
    }

    if (actualFooterRow > 0) {
      const targetRow = bulletinWsExceljs.getRow(actualFooterRow)
      const footerCell = targetRow.getCell(1)

      const defaultFooterText =
        "\n- L'élève passe dans la classe supérieure (1)\n" +
        "- L'élève double la classe (1)                                                                                                                                       Fait à...................................., le......./........20......\n\n" +
        "                                                                                                                                                                                                     LE CHEF D'ETABLISSEMENT                                                                                                                                     \n" +
        "                                                                    \n" +
        "                                                                                                                                                                                                           NOM & SIGNATURE\n" +
        "                                                                                                                        SCEAU DE L'ECOLE\n\n" +
        "(1) Biffer la mention inutile\n" +
        "NOTE IMPORTANTE : Le bulletin est sans valeur s'il est raturé ou surchargé"

      const currentValStr =
        typeof footerCell.value === 'string'
          ? footerCell.value
          : footerCell.value && typeof footerCell.value === 'object' && 'richText' in footerCell.value
            ? (footerCell.value as { richText: { text: string }[] }).richText.map((rt) => rt.text).join('')
            : ''

      const isAlreadyValidFooter =
        currentValStr.includes('classe supérieure') ||
        currentValStr.includes('CHEF D') ||
        currentValStr.includes('NOTE IMPORTANTE')

      if (!isAlreadyValidFooter) {
        footerCell.value = defaultFooterText
      }

      const mergeRange = `A${actualFooterRow}:V${actualFooterRow}`
      try {
        bulletinWsExceljs.unMergeCells(mergeRange)
      } catch {
        // Ignorer si non fusionnée
      }
      bulletinWsExceljs.mergeCells(mergeRange)

      footerCell.font = {
        name: 'Times New Roman',
        size: 10,
        bold: false,
      }
      footerCell.alignment = {
        horizontal: 'left',
        vertical: 'top',
        wrapText: true,
      }
      const origHeight = targetRow.height
      // ⚠ Hauteur du footer : plafonnée à 115 pts (au lieu de 100) pour que le
      // bloc « LE CHEF D'ETABLISSEMENT … NOM & SIGNATURE » garde un petit
      // espace VISIBLE sous les libellés — où écrire et voir le nom et la
      // signature. La compression « 1 page A4 » compense sur les lignes de
      // données (budget identique, toujours une seule page).
      targetRow.height = origHeight && origHeight >= 80 ? Math.min(origHeight, 115) : 95

      // Appliquer le quadrillage complet (haut, bas, gauche, droite) sur la zone du bas
      // (de APPLICATION/CONDUITE/SIGNATURE jusqu'à actualFooterRow, colonnes A à V)
      const gridStartRow = applicationRow > 0 ? applicationRow : (signatureRow > 0 ? signatureRow : actualFooterRow)
      const thinSide = { style: 'thin' as const, color: { argb: 'FF000000' } }
      for (let r = gridStartRow; r <= actualFooterRow; r++) {
        const rowObj = bulletinWsExceljs.getRow(r)
        for (let c = 1; c <= 22; c++) {
          const cell = rowObj.getCell(c)
          const prevBorder = cell.border || {}
          cell.border = {
            top: prevBorder.top || (r === gridStartRow ? thinSide : undefined),
            bottom: prevBorder.bottom || (r === actualFooterRow ? thinSide : thinSide),
            left: prevBorder.left || (c === 1 ? thinSide : undefined),
            right: prevBorder.right || (c === 22 ? thinSide : undefined),
          }
        }
      }
      // Garantir explicitement la bordure droite sur la dernière colonne V (col 22) et la bordure basse sur tout A:V de la ligne du pied de page
      for (let c = 1; c <= 22; c++) {
        const botCell = targetRow.getCell(c)
        const b = botCell.border || {}
        botCell.border = {
          top: b.top,
          left: b.left || (c === 1 ? thinSide : undefined),
          right: b.right || (c === 22 ? thinSide : undefined),
          bottom: thinSide,
        }
      }
      for (let r = gridStartRow; r <= actualFooterRow; r++) {
        const rightCell = bulletinWsExceljs.getRow(r).getCell(22)
        const b = rightCell.border || {}
        rightCell.border = {
          top: b.top,
          bottom: b.bottom,
          left: b.left,
          right: thinSide,
        }
      }

      // Vider toute ligne résiduelle située APRÈS le pied de page (ex: row 60)
      // ⚠ SAUF le petit tableau RESULTAT FINAL (MOYENNE ECOLE, TENAFEP, TOTAL)
      // qui se trouve après le pied de page et ne doit pas être effacé.
      for (let r = actualFooterRow + 1; r <= bulletinWsExceljs.rowCount; r++) {
        // Vérifier si cette ligne fait partie du petit tableau
        const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
        let aStr = ''
        if (aVal) {
          if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
          else aStr = String(aVal)
        }
        const upper = aStr.toUpperCase().trim()
        const isPetitTableau = upper.includes('RESULTAT') || upper.includes('MOYENNE') || upper === 'TOTAL' || upper.includes('POINT OBT')
        if (isPetitTableau) {
          console.log(`[BULLETIN_RENDER] Préservé petit tableau row ${r}: ${aStr.substring(0, 30)}`)
          continue // Ne pas effacer cette ligne
        }
        for (let c = 1; c <= 22; c++) {
          const cell = bulletinWsExceljs.getRow(r).getCell(c)
          if (cell.value !== null && cell.value !== undefined) cell.value = null
        }
        bulletinWsExceljs.getRow(r).height = BULLETIN_ROW_HEIGHT
        dataRowNumbers.push(r)
      }

      // ⚠ Étendre la zone d'impression pour inclure le petit tableau s'il existe
      let lastPrintRow = actualFooterRow
      for (let r = actualFooterRow + 1; r <= bulletinWsExceljs.rowCount; r++) {
        const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
        if (aVal) {
          let aStr = ''
          if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
          else aStr = String(aVal)
          if (aStr.trim()) { lastPrintRow = r; break }
        }
      }
      // Chercher plus loin (le petit tableau peut avoir des lignes vides entre le footer et le tableau)
      for (let r = actualFooterRow + 1; r <= Math.min(actualFooterRow + 10, bulletinWsExceljs.rowCount); r++) {
        for (let c = 1; c <= 8; c++) {
          const v = bulletinWsExceljs.getRow(r).getCell(c).value
          if (v !== null && v !== undefined) {
            let s = ''
            if (typeof v === 'object' && 'result' in v) s = String((v as { result?: unknown }).result ?? '')
            else s = String(v)
            if (s.trim()) { lastPrintRow = r; break }
          }
        }
      }
      bulletinWsExceljs.pageSetup.printArea = `A1:V${lastPrintRow}`

      console.log(`[BULLETIN_RENDER] Pied de page et bordures appliqués à row ${actualFooterRow} (plage A${actualFooterRow}:V${actualFooterRow})`)
    }

    console.log(`[BULLETIN_RENDER] Hauteurs définies: APPLICATION=${BULLETIN_ROW_HEIGHT}, CONDUITE=${BULLETIN_ROW_HEIGHT}, SIGNATURE=${BULLETIN_ROW_HEIGHT}`)

    // ⚠ RÉÉCRIRE l'en-tête APRÈS fillBulletinSheetDirectly pour garantir
    // que VILLE, COMMUNE, ÉCOLE, CODE, NOM, DATE DE NAISSANCE, CLASSE, SEXE, N° PERM
    // ne soient pas écrasés par le nettoyage ou le recalcul des formules.
    // Toutes les étiquettes en MAJUSCULES.
    // ⚠ IMPORTANT : Redéfinir les variables ici car elles étaient dans un bloc précédent.
    const sAny2 = student as unknown as Record<string, unknown>
    const ville2 = (sAny2.ville as string) || ''
    const commune2 = (sAny2.commune as string) || ''
    const numeroEleve2 = (sAny2.numeroEleve as string) || ''
    const numeroPerm2 = (sAny2.numeroPerm as string) || ''
    const studentNameUpper = `${student.lastName || ''} ${student.firstName || ''}`.trim().toUpperCase()
    
    // I3 = NOM de l'élève (MAJUSCULES)
    bulletinWsExceljs.getCell('I3').value = studentNameUpper
    
    // Row 3: VILLE (gauche) | NOM (droite)
    if (ville2) {
      const vCell = bulletinWsExceljs.getRow(3).getCell(1)
      vCell.value = `VILLE : ${ville2}`
      vCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }
    // Row 3 col I = NOM
    const nomCell = bulletinWsExceljs.getRow(3).getCell(9)
    nomCell.value = `NOM : ${studentNameUpper}`
    nomCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }

    // Row 4: COMMUNE (gauche) | DATE DE NAISSANCE (droite)
    if (commune2) {
      const cCell = bulletinWsExceljs.getRow(4).getCell(1)
      cCell.value = `COMMUNE : ${commune2}`
      cCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }
    let dobStr2 = ''
    if (student.dateOfBirth) {
      try {
        const dob = new Date(student.dateOfBirth)
        if (!isNaN(dob.getTime())) dobStr2 = dob.toLocaleDateString('fr-FR')
        else dobStr2 = String(student.dateOfBirth)
      } catch { dobStr2 = String(student.dateOfBirth) }
    }
    if (dobStr2) {
      const dCell = bulletinWsExceljs.getRow(4).getCell(9)
      dCell.value = `DATE DE NAISSANCE : ${dobStr2}`
      dCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }

    // Row 5: ÉCOLE (gauche) | CLASSE (droite) | SEXE (Q5)
    // ⚠ Utiliser le nom de l'institution depuis la DB (pas "C.S EXCEL" du template)
    let institutionName2 = ''
    try {
      const inst2 = await db.institution.findUnique({
        where: { id: student.class?.institutionId || '' },
        select: { name: true }
      })
      institutionName2 = inst2?.name || ''
    } catch { institutionName2 = '' }
    if (institutionName2) {
      const eCell = bulletinWsExceljs.getRow(5).getCell(1)
      eCell.value = `ÉCOLE : ${institutionName2}`
      eCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    } else {
      // Fallback : utiliser la valeur du template
      const ecoleVal2 = bulletinWsExceljs.getRow(5).getCell(1).value
      let ecoleStr2 = ''
      if (ecoleVal2) {
        if (typeof ecoleVal2 === 'object' && 'result' in ecoleVal2) ecoleStr2 = String((ecoleVal2 as { result?: unknown }).result ?? '')
        else if (typeof ecoleVal2 === 'string') ecoleStr2 = ecoleVal2
        else ecoleStr2 = String(ecoleVal2)
      }
      if (ecoleStr2 && !ecoleStr2.toUpperCase().startsWith('ÉCOLE') && !ecoleStr2.toUpperCase().startsWith('ECOLE')) {
        const eCell = bulletinWsExceljs.getRow(5).getCell(1)
        eCell.value = `ÉCOLE : ${ecoleStr2}`
        eCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
      }
    }
    const className2 = student.class?.name || ''
    if (className2) {
      const clCell = bulletinWsExceljs.getRow(5).getCell(9)
      clCell.value = `CLASSE : ${className2}`
      clCell.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }
    const gender2 = student.gender || ''
    if (gender2) {
      const sexLabel2 = gender2.toUpperCase().startsWith('M') ? 'M' : gender2.toUpperCase().startsWith('F') ? 'F' : gender2
      const sCell = bulletinWsExceljs.getRow(5).getCell(17)
      sCell.value = `SEXE : ${sexLabel2}`
      sCell.alignment = { horizontal: 'center', vertical: 'middle' }
    }

    // Row 6: CODE (gauche) | NÂ° PERM (droite)
    if (numeroEleve2) {
      const codeCell2 = bulletinWsExceljs.getRow(6).getCell(1)
      codeCell2.value = `CODE : ${numeroEleve2}`
      codeCell2.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }
    if (numeroPerm2) {
      const permCell2 = bulletinWsExceljs.getRow(6).getCell(9)
      permCell2.value = `NÂ° PERM : ${numeroPerm2}`
      permCell2.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: false }
    }

    // Année scolaire dans row 7
    const r7cell2 = bulletinWsExceljs.getRow(7).getCell(1)
    let r7val2: string
    if (r7cell2.value) {
      if (typeof r7cell2.value === 'object' && 'result' in r7cell2.value) r7val2 = String((r7cell2.value as { result?: unknown }).result ?? '')
      else if (typeof r7cell2.value === 'string') r7val2 = r7cell2.value
      else r7val2 = String(r7cell2.value)
    } else r7val2 = ''
    let schoolYearStr2: string
    if (schoolYear && schoolYear.includes('-')) schoolYearStr2 = schoolYear.replace(/\s/g, '')
    else if (schoolYear && schoolYear.length === 4) { const y = parseInt(schoolYear); schoolYearStr2 = `${y}-${y + 1}` }
    else { const cy = new Date().getFullYear(); schoolYearStr2 = `${cy}-${cy + 1}` }
    const updatedR7b = r7val2.replace(/20[….]+\s*-\s*20[….]+/g, schoolYearStr2)
      .replace(/20\.{2,}\s*-\s*20\.{2,}/g, schoolYearStr2)
      .replace(/ANNEE SCOLAIRE\s*20[^\d]*-\s*20[^\d]*/g, `ANNEE SCOLAIRE ${schoolYearStr2}`)
    if (updatedR7b !== r7val2) {
      bulletinWsExceljs.getRow(7).getCell(1).value = updatedR7b
    }

    console.log('[BULLETIN_RENDER] En-tête réécrit APRÈS fillBulletinSheetDirectly (VILLE, NOM, etc.)')
  }

  // 12f. Écrire le workbook modifié en buffer avec ExcelJS.
  //      ExcelJS préserve les styles, bordures, fusions, largeurs de colonnes
  //      du template original — contrairement à SheetJS qui les perd.
  // ⚠ Fix FINAL: aligner tous les titres de domaine à GAUCHE.
  // Les titres "DOMAINE DES LANGUES", "DOMAINE DES MATHS", etc. sont dans
  // des cellules fusionnées (A:V) avec alignement CENTER par défaut du template.
  // On les passe à LEFT pour qu'ils s'affichent au début de la ligne.
  if (bulletinWsExceljs) {
    bulletinWsExceljs.eachRow({ includeEmpty: true }, (row, rowNum) => {
      if (rowNum < 11) return
      const aCell = row.getCell(1)
      if (aCell.value) {
        let aStr = ''
        if (typeof aCell.value === 'object' && 'result' in aCell.value) {
          aStr = String((aCell.value as { result?: unknown }).result ?? '')
        } else if (typeof aCell.value === 'string') {
          aStr = aCell.value
        }
        if (aStr.toUpperCase().includes('DOMAINE') || aStr.toUpperCase().includes('DOMIANE')) {
          aCell.alignment = { horizontal: 'left', vertical: 'middle' }
        }
      }
    })
  }

  // ⚠ Style du petit tableau (RESULTAT FINAL) JUSTE AVANT d'écrire le buffer.
  // - G{resultRow}:V{totalRow}: AUCUNE bordure (cellules vides sans cadre)
  // - E{resultRow}:E{totalRow}: BORDURE EXTÉRIEURE (rectangle thin, noir)
  // ⚠ La détection utilise une boucle TOP-DOWN pour trouver RESULTAT en premier,
  // puis TOTAL en dessous. La boucle bottom-up précédente échouait car TOTAL
  // (ligne 69) était rencontré avant RESULTAT (ligne 66).
  if (bulletinWsExceljs) {
    let ptResultRow = -1, ptTotalRow = -1
    for (let r = 11; r <= bulletinWsExceljs.rowCount; r++) {
      const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
      let aStr = ''
      if (aVal) {
        if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
        else aStr = String(aVal)
      }
      const upper = aStr.toUpperCase().trim()
      if ((upper.includes('RESULTAT') || upper.includes('POINT OBT')) && ptResultRow < 0) {
        ptResultRow = r
      }
      // Une fois RESULTAT trouvé, chercher TOTAL EN DESSOUS
      if (ptResultRow > 0 && r > ptResultRow && upper === 'TOTAL' && ptTotalRow < 0) {
        ptTotalRow = r
      }
    }
    console.log(`[BULLETIN_RENDER] Détection petit tableau: RESULTAT=${ptResultRow}, TOTAL=${ptTotalRow}`)
    if (ptResultRow > 0 && ptTotalRow > 0 && ptResultRow <= ptTotalRow) {
      const thinBorder = { style: 'thin' as const, color: { argb: 'FF000000' } }

      // ⚠ ExcelJS bug workaround: les cellules adjacentes (ex: U et V) peuvent
      // partager le même objet style. Modifier cell.border d'une cellule modifie
      // aussi l'autre. Solution: cloner le style avant de set la border.
      // cell.style = { ...cell.style } crée une copie superficielle qui casse le sharing.
      const cloneStyle = (cell: ExcelJS.Cell) => {
        if (cell.style) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          cell.style = { ...cell.style } as any
        }
      }

      // ⚠ Dé-fusionner E-F n'est plus nécessaire. Au contraire, on MERGE E-F.
      // (L'utilisateur veut E66:F66, E67:F67, E68:F68, E69:F69 mergés et quadrillés.)

      // Étape 1: Cloner le style de chaque cellule qu'on va modifier (E, F, G-U, V)
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(5))   // E
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(6))   // F
        for (let c = 7; c <= 21; c++) {                       // G-U
          cloneStyle(bulletinWsExceljs.getRow(r).getCell(c))
        }
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(22))  // V
      }

      // Étape 2: G-U (cols 7-21): AUCUNE bordure
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        for (let c = 7; c <= 21; c++) {
          const cell = bulletinWsExceljs.getRow(r).getCell(c)
          cell.value = null
          cell.border = {
            top: undefined,
            bottom: undefined,
            left: undefined,
            right: undefined,
          }
        }
      }
      // Étape 3: V (col 22): seulement la bordure droite (thin)
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        const vCell = bulletinWsExceljs.getRow(r).getCell(22)
        vCell.value = null
        vCell.border = {
          top: undefined,
          bottom: undefined,
          left: undefined,
          right: thinBorder,
        }
      }
      // Étape 4: ⚠ MERGER E:F pour chaque ligne du petit tableau et appliquer QUADRILLE.
      // L'utilisateur veut: E66:F66, E67:F67, E68:F68, E69:F69 mergés avec toutes les bordures.
      // Chaque cellule mergée a: top=thin, bottom=thin, left=thin, right=thin (quadrille).
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        // Merger E:F
        try {
          bulletinWsExceljs.mergeCells(`E${r}:F${r}`)
        } catch { /* déjà mergé */ }
        // Appliquer quadrille sur E (master cell du merge)
        const eCell = bulletinWsExceljs.getRow(r).getCell(5)
        eCell.border = {
          top: thinBorder,
          bottom: thinBorder,
          left: thinBorder,
          right: thinBorder,
        }
        // Appliquer quadrille sur F aussi (pour que la bordure droite du rectangle soit tracée)
        const fCell = bulletinWsExceljs.getRow(r).getCell(6)
        fCell.border = {
          top: thinBorder,
          bottom: thinBorder,
          left: thinBorder,
          right: thinBorder,
        }
      }
      console.log(`[BULLETIN_RENDER] Petit tableau: E${ptResultRow}:F${ptTotalRow} mergé+quadrillé (toutes bordures), G${ptResultRow}:U${ptTotalRow} aucune bordure, V${ptResultRow}:V${ptTotalRow} bordure droite seulement`)
    } else {
      console.log(`[BULLETIN_RENDER] Petit tableau NON détecté (RESULTAT=${ptResultRow}, TOTAL=${ptTotalRow}) — bordures non appliquées`)
    }

    // ======================================================================
    // ⚠ GÉNÉRALISATION « UNE SEULE PAGE A4 » — TOUS LES NIVEAUX
    // ----------------------------------------------------------------------
    // Le nombre de lignes de données varie selon le niveau (1ère → 6ème
    // primaire). Pour que CHAQUE bulletin tienne sur UNE page A4 sans jamais
    // réduire la largeur (l'échelle du template reste inchangée), on calcule
    // le budget de hauteur disponible sur la page et on compresse les lignes
    // de données si le total dépasse ce budget.
    // Budget = (hauteur A4 en points − marges verticales) ÷ échelle.
    // ======================================================================
    try {
      const A4_HEIGHT_PT = 841.89
      // ⚠ Marges verticales SÛRES (~6,35 mm), identiques à celles écrites dans
      // le XML final : les marges nulles des templates faisaient tomber la
      // bordure extérieure et la dernière partie du bulletin dans la zone NON
      // IMPRIMABLE des imprimantes (bordure coupée, pied masqué sur d'autres
      // machines / OS / Offices).
      const VERTICAL_MARGINS_IN = PRINT_MARGIN_IN * 2
      const scalePct =
        Number((bulletinWsExceljs.pageSetup as { scale?: number } | undefined)?.scale) || 100
      // ⚠ LARGEUR — l'échelle native peut rendre le bulletin PLUS LARGE que la
      // zone imprimable (avec les marges sûres) : la dernière colonne (V)
      // bascule alors sur une 2e page horizontale (« dernière partie masquée »
      // chez certains Offices). On calcule l'échelle qui fait tenir la largeur
      // des colonnes A..V dans la zone imprimable, et on l'utilise comme
      // échelle de secours écrite dans le XML (fitToPage reste prioritaire
      // pour les Offices qui le supportent — Excel, LibreOffice, WPS).
      const A4_WIDTH_PT = 595.28
      const PRINT_COL_END = 22 // colonne V (dernière colonne de la zone d'impression)
      let contentWidthPt = 0
      for (let c = 1; c <= PRINT_COL_END; c++) {
        const col = bulletinWsExceljs.getColumn(c)
        if (col?.hidden) continue
        // Largeur Excel (en « caractères ») → points : (caractères × 7 px + 5 px) × 0,75
        const wChars = typeof col?.width === 'number' && col.width > 0 ? col.width : 8.43
        contentWidthPt += (wChars * 7 + 5) * 0.75
      }
      const usableWidthPt = A4_WIDTH_PT - 2 * PRINT_MARGIN_IN * 72
      // ×0,92 = marge de sécurité de 8% (les formules de conversion des
      // largeurs Excel « caractères » → points sont approchées et dépendent
      // de la police par défaut du classeur : sans cette marge, la dernière
      // colonne peut déborder de quelques points → 2e page horizontale).
      const widthFitPct = Math.floor((usableWidthPt / contentWidthPt) * 100 * 0.92)
      const effectiveScalePct = Math.max(10, Math.min(scalePct, widthFitPct))
      fallbackPrintScalePct = effectiveScalePct
      // 0,985 = marge de sécurité de 1,5% : garantit que le bulletin tient sur
      // une page même pour les Offices qui utilisent l'échelle au lieu de
      // fitToPage (l'échelle de secours est écrite dans le XML pour eux).
      const budgetPt = ((A4_HEIGHT_PT - VERTICAL_MARGINS_IN * 72) / (effectiveScalePct / 100)) * 0.985
      if (effectiveScalePct < scalePct) {
        console.log(`[1PAGE] Échelle de secours : ${scalePct}% → ${effectiveScalePct}% (largeur ${contentWidthPt.toFixed(0)} pt > zone imprimable ${usableWidthPt.toFixed(0)} pt)`)
      }

      // Dernière ligne imprimée = printArea « A1:V{n} » ou dernière ligne du tableau
      let endRow = bulletinWsExceljs.rowCount
      const printAreaStr = String(
        (bulletinWsExceljs.pageSetup as { printArea?: unknown } | undefined)?.printArea || '',
      )
      const paMatch = printAreaStr.match(/V\$?(\d+)/)
      if (paMatch) endRow = Math.min(endRow, Number(paMatch[1]))
      const rowHt = (r: number): number =>
        (bulletinWsExceljs.getRow(r).height as number | undefined) ?? 15

      let totalHt = 0
      for (let r = 1; r <= endRow; r++) totalHt += rowHt(r)
      console.log(`[1PAGE] Budget A4 = ${budgetPt.toFixed(1)} pt | hauteur totale = ${totalHt.toFixed(1)} pt (rows 1→${endRow}, échelle secours ${effectiveScalePct}%)`)

      if (totalHt > budgetPt) {
        // 1) Comprimer les lignes de données (celles pilotées par BULLETIN_ROW_HEIGHT)
        const dataRows: number[] = dataRowNumbers.filter((r) => r <= endRow)
        const baseDataHt = dataRows.length > 0 ? rowHt(dataRows[0]) : BULLETIN_ROW_HEIGHT_FALLBACK
        const MIN_DATA_HT = 12.5
        if (dataRows.length > 0) {
          const fixedTotal = totalHt - dataRows.length * baseDataHt
          let needed = (budgetPt - fixedTotal) / dataRows.length
          needed = Math.min(baseDataHt, Math.max(MIN_DATA_HT, needed))
          for (const r of dataRows) bulletinWsExceljs.getRow(r).height = needed
          totalHt = 0
          for (let r = 1; r <= endRow; r++) totalHt += rowHt(r)
          console.log(`[1PAGE] ${dataRows.length} lignes de données compressées à ${needed.toFixed(2)} pt → hauteur ${totalHt.toFixed(1)} pt`)
        }
        // 2) Si ça dépasse encore : plafonner le footer (row 70) à 80 pt puis l'en-tête (row 1) à 55 pt
        if (totalHt > budgetPt) {
          for (const [fr, minHt] of [[70, 80], [1, 55]] as Array<[number, number]>) {
            if (fr > bulletinWsExceljs.rowCount) continue
            const h = rowHt(fr)
            if (h > minHt) {
              const saving = Math.min(h - minHt, totalHt - budgetPt)
              bulletinWsExceljs.getRow(fr).height = h - saving
              totalHt -= saving
            }
          }
        }
        // 3) Dernier recours : resserrer proportionnellement toutes les lignes (plancher 10 pt)
        if (totalHt > budgetPt) {
          const factor = budgetPt / totalHt
          for (let r = 1; r <= endRow; r++) {
            const h = rowHt(r)
            bulletinWsExceljs.getRow(r).height = Math.max(10, Math.floor(h * factor * 100) / 100)
          }
          totalHt = 0
          for (let r = 1; r <= endRow; r++) totalHt += rowHt(r)
          console.log(`[1PAGE] Compression proportionnelle ×${factor.toFixed(3)} appliquée`)
        }
        console.log(`[1PAGE] Hauteur finale = ${totalHt.toFixed(1)} pt (budget ${budgetPt.toFixed(1)} pt) → ${totalHt <= budgetPt ? '✔ UNE page' : '⚠ encore > budget (fitToPage servira de filet de sécurité)'}`)
      } else {
        console.log(`[1PAGE] ✔ Le bulletin tient déjà sur une page A4 (aucune compression nécessaire)`)
      }
    } catch (e) {
      console.warn('[1PAGE] Ajustement une page échoué:', e instanceof Error ? e.message : e)
    }
  }

  console.log('[BULLETIN_RENDER] Writing modified workbook with ExcelJS (preserves styles)...')
  const exceljsBuffer = await exceljsWb.xlsx.writeBuffer({
    filename: 'bulletin.xlsx',
  })

  // ⚠ Post-traitement du buffer xlsx pour ajouter <pageMargins> et printArea
  // car ExcelJS ne les écrit pas correctement dans le XML (bug connu).
  // On utilise JSZip (déjà dependency d'ExcelJS) pour modifier le XML directement.
  let postProcessedBuffer = Buffer.from(exceljsBuffer as ArrayBuffer)
  try {
    const JSZip = (await import('jszip')).default
    const zip = await JSZip.loadAsync(postProcessedBuffer)
    // Trouver la feuille BULLETIN (généralement sheet1.xml)
    let bulletinSheetPath = 'xl/worksheets/sheet1.xml'
    // Vérifier si sheet1.xml existe, sinon chercher le bon
    const sheetFiles = Object.keys(zip.files).filter(p => p.match(/^xl\/worksheets\/sheet\d+\.xml$/))
    if (sheetFiles.length > 0) {
      // Chercher la feuille qui contient "BULLETIN" ou prendre la première
      for (const sf of sheetFiles) {
        const sfFile = zip.file(sf)
        if (!sfFile) continue
        const content = await sfFile.async('string')
        if (content.includes('BULLETIN') || content.length > 10000) {
          bulletinSheetPath = sf
          break
        }
      }
    }
    // 1. ⚠ <pageMargins> : marges SÛRES pour toutes les imprimantes (12,7 mm / 0,5",
    // préréglage « Étroites » d'Excel). Les marges nulles (0") puis trop fines
    // (0,25") des templates faisaient tomber la bordure extérieure et la
    // dernière partie du bulletin dans la zone NON IMPRIMABLE des imprimantes
    // sur d'autres machines → bordure coupée, pied masqué.
    // Ces marges sont cohérentes avec le budget « une page » calculé plus haut.
    const sheetFileObj = zip.file(bulletinSheetPath)
    if (!sheetFileObj) throw new Error(`Feuille ${bulletinSheetPath} introuvable dans le xlsx`)
    let sheetXml = await sheetFileObj.async('string')
    let modified = false
    const marginsTag = `<pageMargins left="${PRINT_MARGIN_IN}" right="${PRINT_MARGIN_IN}" top="${PRINT_MARGIN_IN}" bottom="${PRINT_MARGIN_IN}" header="${PRINT_HDRFTR_IN}" footer="${PRINT_HDRFTR_IN}"/>`
    if (/<pageMargins/.test(sheetXml)) {
      const nx = sheetXml.replace(/<pageMargins[^/]*\/>/, marginsTag)
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    } else {
      const nx = sheetXml.replace(/<pageSetup/, `${marginsTag}<pageSetup`)
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    }
    console.log(`[BULLETIN_RENDER] Post-traitement: marges sûres ${PRINT_MARGIN_IN}" (~${Math.round(PRINT_MARGIN_IN * 25.4)} mm) appliquées`)
    // Une seule page A4 : fitToWidth/fitToHeight, sans scale
    // ⚠ fitToWidth/fitToHeight sont IGNORÉS par Excel/LibreOffice si le drapeau
    // <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr> n'est pas présent. On
    // s'assure donc qu'il est TOUJOURS présent, quel que soit le template :
    //   - <pageSetUpPr> déjà présent → on le force à fitToPage="1"
    //   - <sheetPr .../> auto-fermé (ex: <sheetPr codeName="Feuil1"/>)
    //   - <sheetPr ...>...</sheetPr> ouvert (avec ou sans attributs)
    //   - aucun <sheetPr> → inséré en premier enfant de <worksheet>
    if (sheetXml.includes('<pageSetUpPr')) {
      const nx = sheetXml.replace(/<pageSetUpPr[^>]*\/>/, '<pageSetUpPr fitToPage="1"/>')
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    } else if (/<sheetPr[^>]*\/>/.test(sheetXml)) {
      const nx = sheetXml.replace(/<sheetPr([^>]*)\/>/, '<sheetPr$1><pageSetUpPr fitToPage="1"/></sheetPr>')
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    } else if (/<sheetPr[^>]*>/.test(sheetXml) && sheetXml.includes('</sheetPr>')) {
      const nx = sheetXml.replace('</sheetPr>', '<pageSetUpPr fitToPage="1"/></sheetPr>')
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    } else {
      const nx = sheetXml.replace(/(<worksheet[^>]*>)/, '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>')
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    }
    if (sheetXml.includes('<pageSetup')) {
      // ⚠ PORTABILITÉ : fitToWidth/fitToHeight=1 (avec le drapeau fitToPage)
      // est le mécanisme principal (Excel/LibreOffice/WPS ajustent sur 1 page).
      // En PLUS, on écrit l'échelle de secours calculée (fit à la largeur A..V
      // dans la zone imprimable) : les Offices qui ignoreraient fitToPage
      // utilisent cette échelle → le bulletin tient AUSSI sur 1 page par eux.
      // ⚠ NETTOYAGE des attributS NON STANDARD : ExcelJS écrit
      // horizontalDpi/verticalDpi="4294967295" (sentinelle 2^32-1, jamais écrite
      // par un vrai Excel) ainsi que copies/firstPageNumber/useFirstPageNumber.
      // Certains Offices / versions / lecteurs tiers réagissent mal à ces
      // valeurs (pageSetup ignoré → échelle 100 % → 2 pages, pied masqué,
      // bordure droite absente). On les SUPPRIME pour obtenir un pageSetup
      // strictement conforme à ce qu'Excel écrit lui-même.
      const nx = sheetXml.replace(/<pageSetup([^>]*)\/>/g, (_m, attrs: string) => {
        let a = attrs.replace(/\s+fitToWidth="[^"]*"/g, '')
          .replace(/\s+fitToHeight="[^"]*"/g, '').replace(/\s+paperSize="[^"]*"/g, '')
          .replace(/\s+orientation="[^"]*"/g, '')
          .replace(/\s+horizontalDpi="[^"]*"/g, '')
          .replace(/\s+verticalDpi="[^"]*"/g, '')
          .replace(/\s+copies="[^"]*"/g, '')
          .replace(/\s+firstPageNumber="[^"]*"/g, '')
          .replace(/\s+useFirstPageNumber="[^"]*"/g, '')
          .replace(/\s+blackAndWhite="[^"]*"/g, '')
          .replace(/\s+draft="[^"]*"/g, '')
          .replace(/\s+cellComments="[^"]*"/g, '')
          .replace(/\s+errors="[^"]*"/g, '')
        let extra = ' paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="1"'
        if (fallbackPrintScalePct) {
          a = a.replace(/\s+scale="[^"]*"/g, '')
          extra += ` scale="${fallbackPrintScalePct}"`
        }
        return `<pageSetup${a}${extra}/>`
      })
      if (nx !== sheetXml) { sheetXml = nx; modified = true }
    }
    // ⚠ 1bis. SUPPRIMER les sauts de page manuels (<rowBreaks>/<colBreaks>).
    // Excel ignore les sauts manuels en mode « ajuster à 1 page », mais
    // d'autres Offices (LibreOffice/WPS selon versions) les HONORENT quand
    // même → le bulletin se coupe en 2 pages sur ces machines uniquement
    // (« pas 1 page partout »). Les supprimer du XML rend le comportement
    // identique sur tous les Offices : aucune coupure manuelle, seul
    // fitToPage 1×1 / l'échelle de secours décident de la pagination.
    {
      const before = sheetXml
      sheetXml = sheetXml
        .replace(/<rowBreaks[^>]*(?:\/>|>\s*<brk[^>]*\/>\s*<\/rowBreaks>)/g, '')
        .replace(/<colBreaks[^>]*(?:\/>|>\s*<brk[^>]*\/>\s*<\/colBreaks>)/g, '')
        .replace(/<rowBreaks[^>]*>.*?<\/rowBreaks>/g, '')
        .replace(/<colBreaks[^>]*>.*?<\/colBreaks>/g, '')
      if (sheetXml !== before) {
        modified = true
        console.log('[BULLETIN_RENDER] Post-traitement: sauts de page manuels (rowBreaks/colBreaks) supprimés')
      }
    }
    
    if (modified) {
      zip.file(bulletinSheetPath, sheetXml)
      console.log(`[BULLETIN_RENDER] Post-traitement: marges sûres + fitToPage 1×1 + échelle de secours appliqués à ${bulletinSheetPath}`)
    }
    // 2. Ajouter printArea comme definedName dans workbook.xml
    const wbFileObj = zip.file('xl/workbook.xml')
    if (!wbFileObj) throw new Error('xl/workbook.xml introuvable dans le xlsx')
    const wbXml = await wbFileObj.async('string')
    if (!wbXml.includes('_xlnm.Print_Area')) {
      const lastPrintRowForArea = bulletinWsExceljs ? bulletinWsExceljs.rowCount : 70
      // ⚠ Utiliser $A$1 (littéral) — ne pas utiliser $1 qui est le groupe capturé par regex
      const printAreaValue = `'BULLETIN'!$A$1:$V$${lastPrintRowForArea}`
      const definedNamesXml = `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${printAreaValue}</definedName></definedNames>`
      // ⚠ Utiliser une fonction de remplacement au lieu d'une string pour éviter
      // que $1 dans printAreaValue soit interprété comme le groupe capturé.
      const newWbXml = wbXml.replace(/(<\/sheets>)/, (match) => match + definedNamesXml)
      if (newWbXml !== wbXml) {
        zip.file('xl/workbook.xml', newWbXml)
        console.log(`[BULLETIN_RENDER] Post-traitement: printArea '${printAreaValue}' ajouté à workbook.xml`)
      }
    }
    // 3. ⚠ PORTABILITÉ : à l'ouverture du fichier, activer la feuille BULLETIN
    //    et MASQUER les feuilles techniques (LISTE, Feuil1…). Sans cela, le
    //    fichier s'ouvre sur LISTE (des dizaines de pages à l'impression) sur
    //    d'autres machines → « le bulletin ne s'affiche pas sur une seule page ».
    {
      const wbXmlCur = (await zip.file('xl/workbook.xml')?.async('string')) || ''
      if (wbXmlCur) {
        let wbNew = wbXmlCur
        const sheetTags = wbNew.match(/<sheet\b[^>]*\/>/g) || []
        // Index de la feuille BULLETIN dans l'ordre des <sheet> de workbook.xml
        const bulletinIdx = sheetTags.findIndex((t) => /name="[^"]*BULLETIN[^"]*"/i.test(t))
        if (bulletinIdx >= 0 && sheetTags.length > 1) {
          // a) Masquer toutes les feuilles sauf BULLETIN (au moins une doit
          //    rester visible ; l'aperçu in-app lit la feuille par son nom,
          //    le masquage ne le gêne pas)
          sheetTags.forEach((tag, i) => {
            if (i === bulletinIdx) return
            const hiddenTag = /state="[^"]*"/.test(tag)
              ? tag.replace(/state="[^"]*"/, 'state="hidden"')
              : tag.replace(/\/>$/, ' state="hidden"/>')
            wbNew = wbNew.replace(tag, hiddenTag)
          })
          // b) Activer la feuille BULLETIN à l'ouverture (activeTab)
          if (/activeTab="\d+"/.test(wbNew)) {
            wbNew = wbNew.replace(/activeTab="\d+"/, `activeTab="${bulletinIdx}"`)
          } else if (/<workbookView\b[^>]*\/>/.test(wbNew)) {
            wbNew = wbNew.replace(/<workbookView\b([^>]*)\/>/, `<workbookView$1 activeTab="${bulletinIdx}"/>`)
          }
          if (wbNew !== wbXmlCur) {
            zip.file('xl/workbook.xml', wbNew)
            console.log(`[BULLETIN_RENDER] Post-traitement: feuille BULLETIN active (index ${bulletinIdx}), ${sheetTags.length - 1} feuille(s) technique(s) masquée(s)`)
          }
        }
      }
    }
    postProcessedBuffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    console.log('[BULLETIN_RENDER] Post-traitement XML terminé (pageMargins + printArea)')
  } catch (e) {
    console.log('[BULLETIN_RENDER] Post-traitement XML échoué:', e instanceof Error ? e.message : e)
  }

  const outBuffer = await addFullCalcOnLoad(postProcessedBuffer)
  console.log('[BULLETIN_RENDER] addFullCalcOnLoad appliqué au buffer de sortie')
  console.log('[BULLETIN_RENDER] Taille du buffer final:', outBuffer.length, 'octets (template original:', xlsxBuffer.length, 'octets)')

  // ⚠ Extraire TOTAUX et MAXIMA directement depuis la feuille BULLETIN rendue.
  // On lit le TOTAUX col V (22) et le MAXIMA col U (21) APRÈS que
  // fillBulletinSheetDirectly a calculé les totaux — ce sont les MÊMES valeurs
  // que celles affichées dans le bulletin visualisé/exporté.
  let annualTotal = 0
  let annualMax = 0
  if (bulletinWsExceljs) {
    let totauxRowNum = -1
    let maximaRowNum = -1
    for (let r = 11; r <= bulletinWsExceljs.rowCount; r++) {
      const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
      let aStr = ''
      if (aVal !== null && aVal !== undefined) {
        if (typeof aVal === 'object' && 'result' in aVal) {
          aStr = String((aVal as { result?: unknown }).result ?? '')
        } else {
          aStr = String(aVal)
        }
      }
      const upper = normalizeLabel(aStr)
      if (upper === 'TOTAUX' || (upper.includes('TOTAUX') && !upper.includes('MAXIMA'))) {
        totauxRowNum = r
      }
      if (upper.includes('MAXIMA') && (upper.includes('GENERAL') || upper.includes('GENERAUX'))) {
        maximaRowNum = r
        break
      }
    }
    // ⚠ REPLI accentué : libellé « MAXIMA » seul (ex. « MAXIMA GÉNÉRAUX »
    // avec accent, « MAXIMA » court). annualMax doit rester lu depuis la
    // VRAIE ligne des maxima même si le libellé complet ne matche pas.
    if (maximaRowNum < 0) {
      for (let r = 1; r <= bulletinWsExceljs.rowCount; r++) {
        const aVal2 = bulletinWsExceljs.getRow(r).getCell(1).value
        let aStr2 = ''
        if (aVal2 !== null && aVal2 !== undefined) {
          if (typeof aVal2 === 'object' && 'result' in aVal2) aStr2 = String((aVal2 as { result?: unknown }).result ?? '')
          else aStr2 = String(aVal2)
        }
        const u2 = normalizeLabel(aStr2)
        if (u2.includes('MAXIMA') && !u2.includes('TOTAUX') && !u2.includes('POURC')) maximaRowNum = r
      }
    }
    // Lire TOTAUX col V (22) = total obtenu annuel
    if (totauxRowNum > 0) {
      const vVal = bulletinWsExceljs.getRow(totauxRowNum).getCell(22).value
      if (typeof vVal === 'number') annualTotal = vVal
      else if (vVal !== null && typeof vVal === 'object' && 'result' in vVal) {
        annualTotal = Number((vVal as { result?: unknown }).result) || 0
      }
    }
    // Lire MAXIMA col U (21) = max annuel
    if (maximaRowNum > 0) {
      const uVal = bulletinWsExceljs.getRow(maximaRowNum).getCell(21).value
      if (typeof uVal === 'number') annualMax = uVal
      else if (uVal !== null && typeof uVal === 'object' && 'result' in uVal) {
        annualMax = Number((uVal as { result?: unknown }).result) || 0
      }
    }
    // Fallback: si TOTAUX est 0, utiliser computedAnnualTotal
    if (annualTotal === 0) annualTotal = computedAnnualTotal
    console.log(`[BULLETIN_RENDER] annualTotal=${annualTotal} (from TOTAUX row ${totauxRowNum} col V), annualMax=${annualMax} (from MAXIMA row ${maximaRowNum} col U)`)
  }

  return {
    buffer: outBuffer,
    sheetName,
    level,
    templateId: template.id,
    templateName: template.name,
    subjectsCount: subjectColumns.length,
    gradesInserted,
    annualTotal,
    annualMax,
  }
}
