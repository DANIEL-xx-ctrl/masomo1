/**
 * Bulletin Template Render â€” GÃ©nÃ¨re un bulletin rempli Ã  partir d'un
 * template Excel uploadÃ© par promotion.
 *
 * Flux :
 *   1. findTemplateForStudent(studentId) â†’ trouve le BulletinTemplate
 *      correspondant au niveau (1-12) de la classe de l'Ã©lÃ¨ve.
 *   2. renderBulletinFromTemplate({ studentId, classId, schoolYear })
 *      â†’ charge le MediaFile (xlsx base64), trouve la bonne feuille LISTE,
 *      efface les lignes de donnÃ©es (rows 3+), insÃ¨re UNE ligne avec
 *      l'identitÃ© de l'Ã©lÃ¨ve + ses notes placÃ©es dans les colonnes
 *      correspondant aux en-tÃªtes de cours.
 *      â†’ renvoie un Buffer xlsx prÃªt Ã  l'export.
 *
 * Feuille LISTE (format BULLETINSENTETES.xlsx) :
 *   - Row 1 : en-tÃªtes identitÃ© (cols 1-11) + noms matiÃ¨res (col 12+,
 *             une matiÃ¨re tous les 9 colonnes)
 *   - Row 2 : labels pÃ©riode/examen (1er, 2Ã¨P, EX, 3Ã¨P, 4Ã¨P, EX, 5Ã¨P, 6Ã¨P, EX)
 *   - Row 3+ : une ligne par Ã©lÃ¨ve
 *
 * Mapping des 9 colonnes d'une matiÃ¨re vers (trimester, type) :
 *   index 0 â†’ T1, 1Ã¨re pÃ©riode
 *   index 1 â†’ T1, 2Ã¨me pÃ©riode
 *   index 2 â†’ T1, examen
 *   index 3 â†’ T2, 1Ã¨re pÃ©riode
 *   index 4 â†’ T2, 2Ã¨me pÃ©riode
 *   index 5 â†’ T2, examen
 *   index 6 â†’ T3, 1Ã¨re pÃ©riode
 *   index 7 â†’ T3, 2Ã¨me pÃ©riode
 *   index 8 â†’ T3, examen
 */

import * as XLSX from 'xlsx'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { db } from '@/lib/db'
import { detectLevel, levelLabel } from '@/lib/bulletin-parser'

// ---- Types ----

export interface RenderResult {
  /** Buffer du fichier xlsx modifiÃ© (prÃªt pour export Excel ou conversion PDF/Word). */
  buffer: Buffer
  /** Nom de feuille LISTE utilisÃ©e. */
  sheetName: string
  /** Niveau (1-12) dÃ©tectÃ© pour l'Ã©lÃ¨ve. */
  level: number
  /** Template utilisÃ©. */
  templateId: string
  templateName: string
  /** Nombre de matiÃ¨res dÃ©tectÃ©es dans la feuille LISTE. */
  subjectsCount: number
  /** Nombre de notes insÃ©rÃ©es pour l'Ã©lÃ¨ve. */
  gradesInserted: number
  /** Total obtenu annuel (TOTAUX col V) â€” lu directement depuis le bulletin rendu. */
  annualTotal: number
  /** Max annuel (MAXIMA col U) â€” lu directement depuis le bulletin rendu. */
  annualMax: number
}

export interface RenderError {
  error: string
  code: 'NO_TEMPLATE' | 'NO_STUDENT' | 'NO_CLASS' | 'NO_LEVEL' | 'NO_LISTE_SHEET' | 'NO_MEDIAFILE'
}

// ---- Helpers ----

/** Post-traite un buffer xlsx pour ajouter `<calcPr fullCalcOnLoad="1"/>`
 *  dans workbook.xml. SheetJS (community) n'Ã©crit PAS cet attribut â€” il faut
 *  le faire Ã  la main en dÃ©zippant le xlsx, modifiant le XML, puis re-zippant.
 *
 *  Pourquoi c'est critique :
 *    - SheetJS ne calcule PAS les formules â€” il garde les valeurs cachÃ©es (.v)
 *      telles quelles.
 *    - AprÃ¨s modification de LISTE + BULLETIN!I3, les 247 formules VLOOKUP ont
 *      des valeurs cachÃ©es STALE (de l'ancien Ã©lÃ¨ve).
 *    - Sans fullCalcOnLoad, Excel peut afficher les valeurs stale jusqu'Ã  ce
 *      que l'utilisateur appuie sur F9.
 *    - Avec fullCalcOnLoad, Excel ET LibreOffice recalculent toutes les
 *      formules Ã  l'ouverture du fichier â†’ valeurs correctes immÃ©diatement.
 */
async function addFullCalcOnLoad(xlsxBuffer: Buffer): Promise<Buffer> {
  try {
    const zip = await JSZip.loadAsync(xlsxBuffer)
    const wbXmlFile = zip.file('xl/workbook.xml')
    if (!wbXmlFile) return xlsxBuffer

    let xml = await wbXmlFile.async('string')

    // Si calcPr est dÃ©jÃ  prÃ©sent, on le remplace
    if (/<calcPr[^>]*\/>/.test(xml)) {
      xml = xml.replace(/<calcPr[^>]*\/>/, '<calcPr fullCalcOnLoad="1" calcMode="auto"/>')
    } else if (/<calcPr[^>]*>.*?<\/calcPr>/.test(xml)) {
      xml = xml.replace(/<calcPr[^>]*>.*?<\/calcPr>/, '<calcPr fullCalcOnLoad="1" calcMode="auto"/>')
    } else {
      // Pas de calcPr â€” on l'insÃ¨re avant </workbook>
      // On l'insÃ¨re aprÃ¨s <sheets>...</sheets> pour Ãªtre sÃ»r d'Ãªtre au bon endroit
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
    // En cas d'erreur, on retourne le buffer original â€” le fichier reste
    // utilisable, juste sans recalcul auto.
    return xlsxBuffer
  }
}

/** Convertit un numÃ©ro de colonne (1-based) en lettre Excel (A, B, ..., Z, AA, ...). */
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

/** Convertit une lettre de colonne Excel en numÃ©ro (1-based). */
function colLetterToNumber(letter: string): number {
  let result = 0
  for (let i = 0; i < letter.length; i++) {
    result = result * 26 + (letter.charCodeAt(i) - 64)
  }
  return result
}

/** Recalcule les formules VLOOKUP de la feuille BULLETIN en utilisant les
 *  donnÃ©es fraÃ®chement insÃ©rÃ©es dans la feuille LISTE.
 *
 *  Pourquoi : ni ExcelJS ni SheetJS ne calculent les formules. AprÃ¨s avoir
 *  modifiÃ© LISTE + BULLETIN!I3, les valeurs cachÃ©es des 247 formules VLOOKUP
 *  sont STALE (elles reflÃ¨tent l'ancien Ã©lÃ¨ve du template). Cette fonction
 *  parcourt chaque cellule de BULLETIN, dÃ©tecte les formules VLOOKUP,
 *  recherche la valeur dans LISTE, et met Ã  jour le `.result` de la cellule.
 *
 *  Pattern gÃ©rÃ© :
 *    =IF(I3<>"",VLOOKUP(I3,LISTE!A3:HP72,N,FALSE),"")
 *    =IF(I3<>"",VLOOKUP(I3,LISTE!$A$3:$HP$72,N,FALSE),"")
 *
 *  Sans cette fonction :
 *    - L'aperÃ§u HTML (ExcelJS) affiche des valeurs stale
 *    - L'export Word (html-to-docx) affiche des valeurs stale
 *    - Sur Vercel (pas de LibreOffice), l'aperÃ§u et le PDF sont cassÃ©s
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

  // RÃ©cupÃ©rer la clÃ© de recherche (BULLETIN!I3 = nom de l'Ã©lÃ¨ve)
  const i3Cell = bulletinWs.getCell('I3')
  let lookupValue: string
  if (i3Cell.value === null || i3Cell.value === undefined) {
    console.warn('[RECALC] BULLETIN!I3 is empty â€” no lookup value')
    return
  }
  if (typeof i3Cell.value === 'object' && 'formula' in i3Cell.value) {
    // I3 a une formule (ne devrait pas, on l'a remplacÃ©e par une valeur)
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

        // VÃ©rifier si c'est un IF avec VLOOKUP
        const match = formula.match(vlookupRegex)
        if (!match) return

        const startCol = match[1] // ex: "A"
        const startRow = parseInt(match[2], 10) // ex: 3
        const colIndex = parseInt(match[5], 10) // ex: 8 (1-based, relatif au dÃ©but de la plage)

        // Calculer la colonne de retour :
        // La plage commence Ã  startCol, le VLOOKUP retourne la colonne Ã 
        // l'offset colIndex-1 depuis startCol.
        const startColNum = colLetterToNumber(startCol)
        const returnColNum = startColNum + colIndex - 1
        const returnColLetter = colNumberToLetter(returnColNum)

        // Chercher lookupValue dans la colonne startCol de LISTE (rows startRow â†’ endRow)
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
            // TrouvÃ© ! RÃ©cupÃ©rer la valeur de retour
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

        // Mettre Ã  jour le rÃ©sultat cachÃ© de la cellule
        formulaObj.result = result

        // âš  CRITIQUE : Remplacer la formule par sa valeur calculÃ©e.
        // ExcelJS ne prÃ©serve pas toujours le `.result` quand on Ã©crit le
        // buffer â€” le rendu HTML (renderExcelToHtmlFragment) peut alors
        // afficher les valeurs STALE du template original au lieu des
        // valeurs recalculÃ©es.
        // En remplaÃ§ant la cellule par une valeur simple (sans formule),
        // on garantit que le preview HTML affiche les bonnes donnÃ©es.
        // L'utilisateur qui ouvre le fichier dans Excel verra les valeurs
        // directement (pas besoin de F9).
        cell.value = result as string | number | boolean | null

        recalculated++
      }
    })
  })

  console.log(`[RECALC] Recalculated ${recalculated} VLOOKUP formulas out of ${totalFormulas} total formulas in BULLETIN`)
}

/** DÃ©tecte le numÃ©ro de niveau (1-12) Ã  partir du nom de classe. */
function detectClassLevel(className: string, classLevel?: string | null): number {
  // PrioritÃ© au nom de classe (ex: "4Ã¨me ANNEE")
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

/** Trouve la feuille LISTE pour un niveau donnÃ©.
 *  Patterns testÃ©s (par ordre de prioritÃ©) :
 *    - "LISTE 1Ã¨re", "LISTE 2Ã¨", "LISTE 3Ã¨", "LISTE 4Ã¨", "LISTE 5Ã¨", "LISTE 6Ã¨"
 *    - "LISTE 1", "LISTE 2", ... (format alternatif)
 *    - "LISTE" (single sheet)
 *    - "BULLETIN" (fallback si le template ne contient qu'une feuille bulletin)
 *    - premiÃ¨re feuille du classeur
 */
function findListeSheet(sheetNames: string[], level: number): string {
  // Pretty level label suffixes commonly used in BULLETINSENTETES.xlsx
  const levelSuffixes = [
    `LISTE ${level}Ã¨re`,
    `LISTE ${level}Ã¨`,
    `LISTE ${level}eme`,
    `LISTE ${level}Ã¨me`,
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

/** Extrait le nom de matiÃ¨re du header brut.
 *  Headers de LISTE 1Ã¨re : "DOMAINE DES LANGUES-LANGUES CONGOLAISES-Expression 0rale"
 *  â†’ on garde le dernier segment aprÃ¨s '-' comme nom de matiÃ¨re.
 *  Headers de LISTE 4Ã¨ : "Exp. Orale & Vocabulaire" (pas de tiret) â†’ on garde tel quel.
 */
function extractSubjectName(rawHeader: string): string {
  const s = String(rawHeader).trim()
  if (!s) return ''
  // Si la cellule contient '-' comme sÃ©parateur hiÃ©rarchique, on prend le dernier segment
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

// ---- Types internes ----

interface SubjectColumn {
  /** Nom brut du header (ex: "DOMAINE DES LANGUES-LANGUES CONGOLAISES-Expression 0rale"). */
  rawHeader: string
  /** Nom extrait (dernier segment). */
  subjectName: string
  /** Index de la premiÃ¨re colonne (0-based) parmi les 9 colonnes de la matiÃ¨re. */
  startCol: number
}

/** DÃ©tecte les colonnes de matiÃ¨res dans la row 1 (header). */
function identifySubjectColumns(headerRow: unknown[]): SubjectColumn[] {
  const subjects: SubjectColumn[] = []
  const startCol = 11 // 0-based ; col 12 Excel = index 11
  let current: SubjectColumn | null = null
  let columnPositionInSubject = 0

  for (let col = startCol; col < headerRow.length; col++) {
    const raw = headerRow[col]
    if (raw === null || raw === undefined || String(raw).trim() === '') {
      // Cellule vide : on continue (matiÃ¨re multi-colonnes â€” seule la 1Ã¨re colonne a le nom)
      columnPositionInSubject++
      continue
    }
    const rawHeader = String(raw).trim()
    const normalized = rawHeader.toLowerCase()
    // Terminator : "classement" ou "proclamation" â†’ on arrÃªte
    if (normalized.includes('classement') || normalized.includes('proclam')) {
      if (current) subjects.push(current)
      current = null
      break
    }
    // Nouvelle matiÃ¨re si on est Ã  la position 9 (fin du groupe prÃ©cÃ©dent)
    // ou si le header est diffÃ©rent du prÃ©cÃ©dent ET non-vide.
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

/** Trouve les matiÃ¨res DB qui correspondent au nom extrait du header.
 *  GÃ¨re les headers composÃ©s avec "&" (ex: "Exp. Orale & Vocabulaire")
 *  en splittant et en matchant chaque sous-nom sÃ©parÃ©ment.
 *  Renvoie un tableau (possiblement plusieurs matiÃ¨res si header composÃ©). */
async function matchSubjectsToDb(
  subjectName: string,
  rawHeader: string,
  institutionId: string,
  subjectCache: Map<string, { id: string; name: string; title: string | null; subtitle: string | null }[]>
): Promise<{ id: string; name: string; title: string | null; subtitle: string | null }[]> {
  // Utilise le cache pour Ã©viter de requÃªter la DB Ã  chaque matiÃ¨re
  let subjects = subjectCache.get(institutionId)
  if (!subjects) {
    const all = await db.subject.findMany({
      where: { OR: [{ level: 'primaire' }, { level: null }, { level: 'secondaire' }] },
      select: { id: true, name: true, title: true, subtitle: true },
    })
    subjects = all as { id: string; name: string; title: string | null; subtitle: string | null }[]
    subjectCache.set(institutionId, subjects)
  }

  // Helper : normalise en remplaÃ§ant 0 â†’ o (typo "Expression 0rale")
  // âš  CASE-SENSITIVE : ne PAS lowercaser. On normalise seulement les
  // accents et la ponctuation. Ainsi "Expression orale" (o minuscule)
  // et "Expression Orale" (O majuscule) sont traitÃ©s comme DIFFÃ‰RENTS.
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

  /** Match TOUTES les matiÃ¨res DB correspondantes (ex: deux "Expression Orale"). */
  const matchAll = (queryName: string): { id: string; name: string; title: string | null; subtitle: string | null }[] => {
    const target = norm(queryName)
    if (!target) return []

    // 1. Match exact sur le nom (normalisÃ©, avec 0â†’o) â€” peut matcher plusieurs
    const exacts = subjects!.filter((s) => norm(s.name) === target)
    if (exacts.length > 0) return exacts

    // 2. Match permissif : "exp orale" â‰ˆ "expression orale"
    //    Soit par inclusion stricte, soit par prÃ©fixe (pour "Exp." vs "Expression").
    const permissifs = subjects!.filter((s) => {
      const sName = norm(s.name)
      if (!sName || sName.length < 3) return false
      // Ã‰galitÃ©
      if (sName === target) return true
      // Inclusion dans un sens ou l'autre
      if (sName.length >= 4 && target.includes(sName)) return true
      if (target.length >= 4 && sName.includes(target)) return true
      // PrÃ©fixe du premier mot : "exp" prefix of "expression"
      // (pour les abrÃ©viations "Exp." â†’ "Expression", "Conjug." â†’ "Conjugaison", "Orth." â†’ "Orthographe")
      const targetFirstWord = target.split(' ')[0]
      const sNameFirstWord = sName.split(' ')[0]
      if (targetFirstWord.length >= 3 && sNameFirstWord.startsWith(targetFirstWord)) {
        // Et le reste du target doit Ãªtre proche du reste du sName
        const targetRest = target.split(' ').slice(1).join(' ')
        const sNameRest = sName.split(' ').slice(1).join(' ')
        if (!targetRest || !sNameRest) return true
        if (sNameRest === targetRest || sNameRest.includes(targetRest) || targetRest.includes(sNameRest)) return true
      }
      // Si target est un prÃ©fixe de sName au dÃ©but (ex: "conjug" prefix of "conjugaison")
      if (target.length >= 4 && sName.startsWith(target)) return true
      return false
    })
    return permissifs
  }

  // Split sur "&" et "-" pour les headers composÃ©s.
  // IMPORTANT : on utilise rawHeader (header brut complet) et non subjectName
  // (qui peut Ãªtre tronquÃ© au dernier segment par extractSubjectName, par ex.
  // "Exp. Orale - RÃ©cit - Voc." â†’ "Voc." â€” ce qui ne matcherait rien).
  const splitAndMatch = (rawName: string): string[] => {
    if (rawName.includes('&')) {
      return rawName.split('&').map((s) => s.trim()).filter(Boolean)
    }
    // Pour les headers avec " - " ou "- " comme sÃ©parateur de matiÃ¨res,
    // on splitte aussi â€” mais en excluant les cas oÃ¹ "-" est dans un mot
    // composÃ© (ex: "SOUS-TOTAL", "LECT-ECRIT"). On ne split que si le "-"
    // est entourÃ© d'espaces OU si "- " est en prÃ©fixe d'un mot.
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

  /** Ajoute toutes les matiÃ¨res matchÃ©es (sans doublons par id). */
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

  // Fallback : si toujours rien, essayer via les segments hiÃ©rarchiques "-"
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
 * Trouve le BulletinTemplate correspondant Ã  l'Ã©lÃ¨ve (basÃ© sur sa classe).
 * Renvoie null si aucun template n'est trouvÃ© pour le niveau de l'Ã©lÃ¨ve.
 *
 * Note : BulletinTemplate n'a pas de relation directe avec MediaFile
 * (seulement mediaFileId). Le MediaFile doit Ãªtre chargÃ© sÃ©parÃ©ment.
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
  const template = await db.bulletinTemplate.findFirst({
    where: { institutionId, level },
  })
  if (!template?.mediaFileId) return null
  // Charger le MediaFile sÃ©parÃ©ment (pas de relation directe dans le schÃ©ma)
  const mediaFile = await db.mediaFile.findUnique({
    where: { id: template.mediaFileId },
  })
  if (!mediaFile) return null
  return { ...template, mediaFile }
}

/**
 * Remplit les pourcentages pour chaque colonne quand selection=all.
 * âš  IMPORTANT : On calcule les pourcentages depuis les notes DB de l'Ã©lÃ¨ve,
 * PAS depuis les cellules du BULLETIN (qui peuvent contenir les valeurs
 * du template au lieu des vraies notes).
 */
async function fillPourcentagePerColumn(
  bulletinWs: ExcelJS.Worksheet,
  rankRowNum: number,
  startCol: number,
  student: { id: string },
  schoolYear: string,
  db: typeof import('@/lib/db').db,
): Promise<void> {
  // âš  IMPORTANT : On calcule les pourcentages depuis les CELLULES du BULLETIN
  // (TOTAUX / MAXIMA) au lieu de la DB. Les valeurs du template peuvent diffÃ©rer
  // des valeurs DB (ex: 3Ã¨me a maxTJ=5 pour Orth. RÃ©daction, mais DB a maxTJ=10).
  //
  // âš  CRITIQUE â€” Pourcentage = TOTAUX[grade_col] / MAXIMA[MAX_col] Ã— 100
  //   oÃ¹ MAX_col est la colonne MAX correspondant au TYPE de la grade_col :
  //     - PÃ©riodes (C, D, I, J, O, P) â†’ MAXIMA[B] (MAX per)
  //     - Examens  (F, L, R)          â†’ MAXIMA[E/K/Q] (MAX EX du trimestre)
  //     - Trims    (H, N, T)          â†’ MAXIMA[G/M/S] (MAX TRIM du trimestre)
  //     - Annuel   (V)                â†’ MAXIMA[U] (MAX ANNUEL)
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
    const upper = aStr.toUpperCase().trim()
    if (upper === 'TOTAUX') totauxRowNum = r
    if (upper.includes('MAXIMA')) maximaRowNum = r
  }

  if (totauxRowNum < 0 || maximaRowNum < 0) {
    console.warn('[POURC] TOTAUX or MAXIMA row not found, skipping pourcentage')
    return
  }

  // Helper : lire une valeur numÃ©rique depuis une cellule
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

  // âš  Map : chaque grade_col â†’ la MAX_col correspondante (Ã  diviser)
  // PÃ©riodes : toutes divisent par B (2) â€” MAX per
  // Examens  : Fâ†’E(5), Lâ†’K(11), Râ†’Q(17)
  // Trims    : Hâ†’G(7), Nâ†’M(13), Tâ†’S(19)
  // Annuel   : Vâ†’U(21)
  const gradeColToMaxCol: { [gradeCol: number]: number } = {
    3: 2,   // C â†’ B
    4: 2,   // D â†’ B
    9: 2,   // I â†’ B
    10: 2,  // J â†’ B
    15: 2,  // O â†’ B
    16: 2,  // P â†’ B
    6: 5,   // F â†’ E
    12: 11, // L â†’ K
    18: 17, // R â†’ Q
    8: 7,   // H â†’ G
    14: 13, // N â†’ M
    20: 19, // T â†’ S
    22: 21, // V â†’ U
  }

  for (const colStr of Object.keys(gradeColToMaxCol)) {
    const col = Number(colStr)
    if (col <= startCol) continue

    const totauxVal = readNum(totauxRowNum, col)
    const maxCol = gradeColToMaxCol[col]
    const maximaVal = readNum(maximaRowNum, maxCol)

    if (maximaVal > 0 && totauxVal > 0) {
      const pct = Math.round((totauxVal / maximaVal) * 1000) / 10
      const cell = bulletinWs.getRow(rankRowNum).getCell(col)
      cell.value = pct
      cell.font = { size: 6, bold: true }
      cell.alignment = { horizontal: 'center', vertical: 'middle', textRotation: 0, wrapText: false }
      cell.numFmt = '0.0'
    } else {
      bulletinWs.getRow(rankRowNum).getCell(col).value = null
    }
  }
}

/**
 * Remplit les rangs pour chaque colonne quand selection=all.
 * Pour chaque colonne (C=1Ã¨P, D=2Ã¨P, F=EX T1, H=TRIM T1, etc.),
 * calcule le rang de l'Ã©lÃ¨ve parmi ses camarades basÃ© sur les notes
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
          // Trim = somme des 3 colonnes (pÃ©riodes + examen) du trimestre
          // âš  Utiliser findMany + sum (pas findFirst) pour correspondre au classement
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
          // Une seule pÃ©riode/examen â€” âš  Utiliser findMany + sum (pas findFirst)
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
        cell.value = `${colRank}${colRank === 1 ? 'er' : 'Ã¨me'}`
        // âš  RÃ©duire la police pour que le rang tienne dans la cellule
        // (les cellules sont Ã©troites, "1er"/"2Ã¨me" doit tenir)
        cell.font = { name: 'Times New Roman', size: 10, bold: true, color: { argb: 'FF000000' } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } }
        cell.alignment = { horizontal: 'center', vertical: 'middle' }
      }
    } catch {
      // Skip cette colonne en cas d'erreur
    }
  }
}

/**
 * Remplit DIRECTEMENT la feuille BULLETIN avec les notes de l'Ã©lÃ¨ve.
 *
 * On parcourt chaque ligne du BULLETIN Ã  partir de la row 11 (aprÃ¨s les
 * headers en rows 8-10). Pour chaque ligne :
 *   - Si col A contient un nom de matiÃ¨re â†’ on remplit les notes
 *   - Si col A = "Sous-Total" â†’ on calcule la somme des lignes au-dessus
 *   - Si col A = "MAXIMA" ou similaire â†’ on calcule le total gÃ©nÃ©ral
 *
 * Colonnes du BULLETIN (layout standard) :
 *   A = matiÃ¨re | B = MAX per | C = 1Ã¨P | D = 2Ã¨P | E = MAX EX | F = PTS OBT EX
 *   G = MAX TRIM | H = PTS OBT TRIM | I = 3Ã¨P | J = 4Ã¨P | K = MAX EX | L = PTS OBT EX
 *   M = MAX TRIM | N = PTS OBT TRIM | O = 5Ã¨P | P = 6Ã¨P | Q = MAX EX | R = PTS OBT EX
 *   S = MAX TRIM | T = PTS OBT TRIM | U = MAX ANNUEL | V = PTS OBT ANNUEL
 *
 * La sÃ©lection dÃ©termine quelles colonnes sont remplies :
 *   "all" â†’ toutes les colonnes
 *   "1er" â†’ T1 seulement (C, D, F, H)
 *   "2eme" â†’ T2 seulement (I, J, L, N)
 *   "3eme" â†’ T3 seulement (O, P, R, T)
 *   "p1".."p6" â†’ une seule pÃ©riode
 *   "examen" â†’ examens seulement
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

  // Mapping des types DB â†’ colonnes BULLETIN (1-based)
  // T1: C=1Ã¨P(3), D=2Ã¨P(4), F=EX(6), H=TRIM(8)
  // T2: I=3Ã¨P(9), J=4Ã¨P(10), L=EX(12), N=TRIM(14)
  // T3: O=5Ã¨P(15), P=6Ã¨P(16), R=EX(18), T=TRIM(20)
  // Annuel: V=PTS(22)
  const gradeColMap: { type: string; trimester: string; col: number; isExam: boolean }[] = [
    { type: '1Ã¨re pÃ©riode', trimester: '1er', col: 3, isExam: false },   // C
    { type: '2Ã¨me pÃ©riode', trimester: '1er', col: 4, isExam: false },   // D
    { type: 'examen', trimester: '1er', col: 6, isExam: true },          // F
    { type: '3Ã¨me pÃ©riode', trimester: '2eme', col: 9, isExam: false },  // I
    { type: '4Ã¨me pÃ©riode', trimester: '2eme', col: 10, isExam: false }, // J
    { type: 'examen', trimester: '2eme', col: 12, isExam: true },        // L
    { type: '5Ã¨me pÃ©riode', trimester: '3eme', col: 15, isExam: false }, // O
    { type: '6Ã¨me pÃ©riode', trimester: '3eme', col: 16, isExam: false }, // P
    { type: 'examen', trimester: '3eme', col: 18, isExam: true },        // R
  ]

  // DÃ©terminer quelles colonnes remplir selon la sÃ©lection
  const shouldFill = (entry: { type: string; trimester: string; isExam: boolean }): boolean => {
    if (selection === 'all') return true
    if (selection === '1er' && entry.trimester === '1er') return true
    if (selection === '2eme' && entry.trimester === '2eme') return true
    if (selection === '3eme' && entry.trimester === '3eme') return true
    if (selection === 'examen' && entry.isExam) return true
    if (selection === 'p1' && entry.type === '1Ã¨re pÃ©riode') return true
    if (selection === 'p2' && entry.type === '2Ã¨me pÃ©riode') return true
    if (selection === 'p3' && entry.type === '3Ã¨me pÃ©riode') return true
    if (selection === 'p4' && entry.type === '4Ã¨me pÃ©riode') return true
    if (selection === 'p5' && entry.type === '5Ã¨me pÃ©riode') return true
    if (selection === 'p6' && entry.type === '6Ã¨me pÃ©riode') return true
    return false
  }

  // Colonnes PTS OBT TRIM Ã  calculer selon la sÃ©lection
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
    if (selection.startsWith('p') || selection === 'examen') return false // Single period/exam â†’ no trim calc
    return false
  }

  // PrÃ©parer le cache des matiÃ¨res DB pour le matching
  const normalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').replace(/[.'',]/g, '').trim()
  const allDbSubjects = await db.subject.findMany({
    where: { OR: [{ level: 'primaire' }, { level: null }] },
    select: { id: true, name: true, title: true, subtitle: true, maxTJ: true, maxEX: true, maxTRIM: true, maxAnnuel: true },
  })

  // Tracker les matiÃ¨res dÃ©jÃ  utilisÃ©es (Ã©vite duplication)
  const usedSubjectIds = new Set<string>()
  // Tracker les noms de matiÃ¨res dÃ©jÃ  vus (Ã©vite les doublons de VLOOKUP cachÃ©s)
  const seenCourseNames = new Set<string>()
  // Stocker les valeurs calculÃ©es (H, N, T, V) pour application diffÃ©rÃ©e
  const cellOverrides: { rowNum: number; col: number; value: number }[] = []
  // Stocker les sous-totaux pour recalcul aprÃ¨s application diffÃ©rÃ©e
  const sousTotalsToRecalc: { rowNum: number; courseRows: number[] }[] = []
  // Stocker les cours isolÃ©s (sans Sous-Total) pour le calcul MAXIMA
  const isolatedCourseRows: number[] = []
  // Flag : la ligne prÃ©cÃ©dente Ã©tait un sous-titre LECT â†’ le cours qui suit
  // est un cours ISOLÃ‰ (pas de Sous-Total propre)
  let isAfterLECTSubTitle = false

  // Parcourir les lignes du BULLETIN Ã  partir de row 11
  let currentDomain = ''
  let sousTotalStartRow = -1 // premiÃ¨re ligne cours du sous-total en cours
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

    // NOTE : On NE skip PAS les lignes vides ici â€” la dÃ©tection de
    // continuation ci-dessous peut rÃ©cupÃ©rer le nom de la matiÃ¨re depuis
    // la row prÃ©cÃ©dente. Le skip se fait aprÃ¨s la dÃ©tection de continuation.

    // DÃ©tecter "Sous-Total"
    if (colAStr.toLowerCase().includes('sous-total') || colAStr.toLowerCase().includes('sous total')) {
      // Stocker pour recalcul APRÃˆS l'application diffÃ©rÃ©e des H, N, T, V
      // (sinon on lirait les anciennes valeurs de H avant qu'elles soient mises Ã  jour)
      if (courseRowsForSousTotal.length > 0) {
        sousTotalsToRecalc.push({ rowNum, courseRows: [...courseRowsForSousTotal] })
      }
      courseRowsForSousTotal.length = 0
      continue
    }

    // DÃ©tecter "MAXIMA" ou "TOTAL GENERAL"
    if (colAStr.toUpperCase().includes('MAXIMA') || colAStr.toUpperCase().includes('TOTAL')) {
      // Avant le MAXIMA, vÃ©rifier s'il reste des cours sans Sous-Total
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

    // DÃ©tecter les en-tÃªtes de domaine (DOMAINE DES LANGUES, MATHEMATIQUES, etc.)
    // âš  IMPORTANT : Ne PAS clear courseRowsForSousTotal sur les sous-domaines
    // (MATHEMATIQUES, SCIENCES, TECHNOLOGIE, FRANCAIS, LANGUES CONGOLAISES)
    // car plusieurs sous-domaines peuvent partager un mÃªme Sous-Total.
    // On clear SEULEMENT sur "DOMAINE" (changement de domaine principal).
    // âš  CORRECTION TYPO : Le template contient "DOMIANE" (typo) au lieu de
    // "DOMAINE" pour la section "DEVELOPPEMENT PERSONNEL". On accepte les deux.
    const upperColA = colAStr.toUpperCase()
    if (upperColA.includes('DOMAINE') || upperColA.includes('DOMIANE')) {
      // Changement de domaine principal â€” avant de clear, vÃ©rifier s'il reste
      // des cours sans Sous-Total (cours isolÃ©s)
      if (courseRowsForSousTotal.length > 0) {
        isolatedCourseRows.push(...courseRowsForSousTotal)
        console.log(`[BULLETIN_FILL] ${courseRowsForSousTotal.length} isolated courses before DOMAINE: rows ${courseRowsForSousTotal.join(',')}`)
      }
      courseRowsForSousTotal.length = 0
      currentDomain = colAStr
      continue
    }
    // Sous-domaines (FRANCAIS, LANGUES CONGOLAISES, MATHEMATIQUES, etc.)
    // â†’ on ne clear PAS, on continue juste
    // âš  IMPORTANT : Les sous-domaines sont en MAJUSCULES dans le template
    // (ex: "TECHNOLOGIE" Ã  la row 30), tandis que les cours sont en casse
    // titre (ex: "Technologie" Ã  la row 31). On ne skip QUE si le texte
    // original est en MAJUSCULES â€” sinon on traiterait "Technologie" (cours)
    // comme un sous-domaine, et il serait ignorÃ©.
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
    // âš  Aussi skip "EDUCATION ARTISTIQUE" mÃªme sans all-caps (si le template a des variations)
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

    // âš  "LECT. - ECRITURE..." est un SOUS-TITRE (comme "FRANCAIS"), pas un
    // cours. Les donnÃ©es du cours sont sur la ligne EN-DESSOUS (Row 21).
    // Ce cours n'a pas de Sous-Total propre â€” il doit Ãªtre traitÃ© comme
    // un cours ISOLÃ‰ pour le calcul du MAXIMA GENERAUX.
    // âš  MAIS : dans le template 3Ã¨me, "LECT-ECRIT EN LANGUES CONGOLAISES" est
    // un VRAI cours (B=30, numÃ©rique). On ne le traite comme sous-titre QUE
    // si la colonne B n'est PAS numÃ©rique (texte ou vide = sous-titre).
    const bValForLECT = row.getCell(2).value
    let bIsNumeric = false
    if (bValForLECT !== null && bValForLECT !== undefined) {
      if (typeof bValForLECT === 'number') bIsNumeric = true
      else if (typeof bValForLECT === 'object' && 'result' in bValForLECT) {
        bIsNumeric = !isNaN(Number((bValForLECT as { result?: unknown }).result))
      }
    }
    if (!isAfterLECTSubTitle && !bIsNumeric && upperColA.includes('LECT') && upperColA.includes('ECRIT') && upperColA.includes('CONGOLAISE')) {
      isAfterLECTSubTitle = true
      continue
    }

    // âš  Si col A est vide, vÃ©rifier si la ligne prÃ©cÃ©dente Ã©tait un sous-titre
    // (comme "LECT. - ECRITURE EN LANGUES CONGOLAISES"). Si oui, cette ligne
    // contient les donnÃ©es du cours â€” on utilise le nom de la ligne prÃ©cÃ©dente.
    if (!colAStr) {
      // Si on Ã©tait aprÃ¨s un sous-titre LECT, utiliser directement "LECT..."
      // comme nom de matiÃ¨re (sans vÃ©rifier la row prÃ©cÃ©dente)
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
            !prevName.toUpperCase().includes('MAXIMA') &&
            !prevName.toUpperCase().includes('TOTAUX') &&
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

    // C'est une ligne de matiÃ¨re (course row)
    const normColA = normalize(colAStr)
    // âš  Skip si le nom de matiÃ¨re + subtitle a dÃ©jÃ  Ã©tÃ© traitÃ© (doublon).
    // On utilise normColA + currentSubtitle comme clÃ© pour permettre
    // "Exp. Orale et Vocab." sous LANGUES CONGOLAISES ET sous FRANCAIS
    // (ces deux cours ont le mÃªme nom mais sont des matiÃ¨res diffÃ©rentes).
    const dedupKey = normColA + '|' + (currentDomain || '')
    if (seenCourseNames.has(dedupKey)) {
      // âš  VIDER les colonnes B-V de cette ligne en doublon
      for (let c = 2; c <= 22; c++) {
        row.getCell(c).value = null
      }
      row.commit()
      continue
    }
    seenCourseNames.add(dedupKey)
    // Essayer de matcher avec une matiÃ¨re DB
    // âš  IMPORTANT : L'ordre des fallbacks est crucial pour Ã©viter qu'une matiÃ¨re
    // non-matchÃ©e (ex: "Ed. phys. & sportive") vole la place d'une autre (ex: "Religion").
    // Ordre:
    //   1. Match exact par nom + notes + maxTJ non-null
    //   2. Match exact par nom + notes (sans condition maxTJ)
    //   3. Match exact par nom SANS notes (garantit que "Religion" â†’ "Religion")
    //   4. Fuzzy match + notes + maxTJ non-null
    //   5. Fuzzy match + notes
    //   6. Dernier fallback: premiÃ¨re matiÃ¨re avec notes non utilisÃ©e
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
      // âš  Third try : exact match par nom SANS exiger de notes.
      // Ceci garantit que "Religion" â†’ "Religion" mÃªme si les notes ne sont pas
      // liÃ©es Ã  ce subjectId prÃ©cis. EmpÃªche "Ed. phys." de voler "Religion".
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
      // Fuzzy match : prÃ©fixe ou inclusion â€” prÃ©fÃ©rer maxTJ non-null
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
    // âš  SUPPRIMÃ‰ : le "dernier fallback" (any subject with grades) causait des
    // matchs incorrects. Ex: "Art plastique" (sans notes) matchait Ã  "Art dramatique"
    // (avec notes), puis "Art dramatique" matchait Ã  "Religion", laissant Religion
    // sans match â†’ notes de Religion absentes du bulletin.
    // Maintenant, si aucune matiÃ¨re avec un nom similaire n'est trouvÃ©e, la ligne
    // reste sans match mais est quand mÃªme ajoutÃ©e au sous-total pour le maxTJ.

    if (bestSubj) {
      usedSubjectIds.add(bestSubj.id)
      const subjGrades = gradesBySubject.get(bestSubj.id)

      // âš  CRITIQUE : Lire les valeurs MAX depuis le TEMPLATE (colonnes B, E, G, U)
      // au lieu de la DB. Le template contient les vraies valeurs maxTJ/maxEX/maxTRIM
      // pour chaque cours, qui peuvent diffÃ©rer entre degrÃ©s (Ã©lÃ©mentaire vs moyen).
      // Si le template a une valeur numÃ©rique, on l'utilise. Sinon, fallback DB.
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

      // Utiliser le template en prioritÃ©, fallback DB
      const maxTJ = templateMaxTJ ?? bestSubj.maxTJ ?? 20
      const maxEX = templateMaxEX ?? bestSubj.maxEX ?? 40
      const maxTRIM = templateMaxTRIM ?? bestSubj.maxTRIM ?? (maxTJ * 2 + maxEX)
      const maxAnnuel = templateMaxAnnuel ?? bestSubj.maxAnnuel ?? (maxTRIM * 3)

      // Remplir les colonnes MAX selon la sÃ©lection
      // B (MAX per) = toujours (c'est le max par pÃ©riode)
      row.getCell(2).value = maxTJ
      // T1 MAX (E, G) â€” seulement si T1 est sÃ©lectionnÃ©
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
      // U (MAX ANNUEL) â€” seulement si all
      if (selection === 'all') {
        row.getCell(21).value = maxAnnuel
      } else {
        row.getCell(21).value = null
      }

      // Remplir les notes selon la sÃ©lection
      const trimValues: { [key: string]: number } = { '1er': 0, '2eme': 0, '3eme': 0 }
      for (const entry of gradeColMap) {
        const key = `${entry.trimester}|${entry.type}`.normalize('NFC').trim()
        if (shouldFill(entry)) {
          // Remplir la cellule sÃ©lectionnÃ©e
          const cellValues = subjGrades?.get(key)
          if (cellValues && cellValues.length > 0) {
            const val = cellValues[cellValues.length - 1]
            row.getCell(entry.col).value = val
            trimValues[entry.trimester] += val
          }
        } else {
          // âš  VIDER la cellule non-sÃ©lectionnÃ©e (sinon elle garde la
          // valeur du template original)
          row.getCell(entry.col).value = null
        }
      }

      // Calculer PTS OBT TRIM (H, N, T) selon la sÃ©lection
      // âš  IMPORTANT : On utilise trimValues (dÃ©jÃ  calculÃ© ci-dessus).
      // On stocke les valeurs dans cellOverrides pour les appliquer aprÃ¨s
      // avoir nettoyÃ© les sharedFormula (qui empÃªchent la modification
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
          // Vider le PTS OBT TRIM non-sÃ©lectionnÃ©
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
        // SÃ©lection d'une seule pÃ©riode ou examen â†’ vider V
        row.getCell(22).value = null
      }

      row.commit()
      // Si ce cours vient aprÃ¨s un sous-titre LECT, c'est un cours isolÃ©
      // (pas de Sous-Total propre) â†’ ajouter Ã  isolatedCourseRows
      if (isAfterLECTSubTitle) {
        isolatedCourseRows.push(rowNum)
        isAfterLECTSubTitle = false
        console.log(`[BULLETIN_FILL] LECT isolated course: row ${rowNum}`)
      } else {
        courseRowsForSousTotal.push(rowNum)
      }
      console.log(`[BULLETIN_FILL] Row ${rowNum}: "${colAStr}" â†’ matched "${bestSubj.name}"`)
    } else {
      // âš  MÃªme si la matiÃ¨re n'est pas matchÃ©e dans la DB, on l'ajoute quand mÃªme
      // au sous-total / cours isolÃ©s pour que le maxTJ (col B) soit comptÃ© dans
      // le sous-total et le MAXIMA GENERAUX. Sans Ã§a, le sous-total et le MAXIMA
      // seraient incorrects (ex: Religion manquant â†’ sous-total=20 au lieu de 30).
      if (isAfterLECTSubTitle) {
        isolatedCourseRows.push(rowNum)
        isAfterLECTSubTitle = false
      } else {
        courseRowsForSousTotal.push(rowNum)
      }
      console.log(`[BULLETIN_FILL] Row ${rowNum}: "${colAStr}" â†’ NO MATCH (added to sous-total for maxTJ)`)
    }
  }

  // âš  CRITIQUE â€” Appliquer les valeurs diffÃ©rÃ©es (H, N, T, V) aprÃ¨s avoir
  // nettoyÃ© les sharedFormula. Les cellules avec sharedFormula rÃ©sistent Ã 
  // la modification directe â€” on doit d'abord remplacer TOUTES les formules
  // par leurs valeurs, PUIS Ã©crire nos valeurs calculÃ©es.
  console.log(`[BULLETIN_FILL] Applying ${cellOverrides.length} deferred cell values...`)

  // 1. D'abord, remplacer toutes les formules par leurs valeurs cachÃ©es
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

  // 2. PUIS Ã©crire nos valeurs calculÃ©es (maintenant que les sharedFormula
  //    sont nettoyÃ©es, les cellules acceptent les nouvelles valeurs)
  for (const override of cellOverrides) {
    const row = bulletinWs.getRow(override.rowNum)
    row.getCell(override.col).value = override.value
  }
  console.log('[BULLETIN_FILL] Deferred values applied')

  // 3. PUIS recalculer les sous-totaux (maintenant que les H, N, T, V des
  //    lignes cours ont leurs valeurs finales)
  // âš  IMPORTANT : Si aucune ligne cours n'a de valeur NUMÃ‰RIQUE pour une
  //    colonne, on VIDE la cellule sous-total (null) â€” pas 0.
  for (const st of sousTotalsToRecalc) {
    const row = bulletinWs.getRow(st.rowNum)
    for (let col = 2; col <= 22; col++) {
      let sum = 0
      let hasValue = false // true si au moins une cellule a une valeur numÃ©rique
      for (const courseRowNum of st.courseRows) {
        const cell = bulletinWs.getRow(courseRowNum).getCell(col)
        const cellVal = cell.value
        let numVal = 0
        if (typeof cellVal === 'number') {
          numVal = cellVal
          hasValue = true // Une vraie valeur numÃ©rique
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
      // Si au moins une valeur numÃ©rique â†’ Ã©crire la somme (arrondie Ã  2 dÃ©cimales)
      // Sinon â†’ null (cellule vide, pas 0)
      row.getCell(col).value = hasValue ? Math.round(sum * 100) / 100 : null
    }
    row.commit()
    console.log(`[BULLETIN_FILL] Sous-Total row ${st.rowNum}: recalculated with ${st.courseRows.length} course rows`)
  }

  // âš  CRITIQUE â€” Recalculer la ligne MAXIMA GENERAUX.
  //   Cette ligne doit Ãªtre la SOMME de toutes les lignes Sous-Total + les
  //   cours qui n'ont pas de Sous-Total (comme LECT-ECRITURE).
  //   On parcourt TOUTES les lignes entre 11 et MAXIMA, et on somme les
  //   Sous-Total + les cours isolÃ©s.
  let maximaRowNum = -1
  let totauxRowNum = -1
  for (let r = 11; r <= bulletinWs.rowCount; r++) {
    const aVal = bulletinWs.getRow(r).getCell(1).value
    let aStr = ''
    if (aVal !== null && aVal !== undefined) {
      if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
      else aStr = String(aVal)
    }
    if (aStr.toUpperCase().includes('MAXIMA') && (aStr.toUpperCase().includes('GENERAL') || aStr.toUpperCase().includes('GENERAUX'))) maximaRowNum = r
    if (aStr.toUpperCase() === 'TOTAUX' || (aStr.toUpperCase().includes('TOTAUX') && !aStr.toUpperCase().includes('MAXIMA'))) totauxRowNum = r
  }

  if (maximaRowNum > 0) {
    // âš  CRITIQUE â€” MAXIMA GENERAUX = somme des MAX (pas des notes rÃ©elles).
    //
    // Pour chaque cours, on a 4 types de MAX :
    //   maxTJ    â†’ max par pÃ©riode (1Ã¨P, 2Ã¨P, 3Ã¨P, 4Ã¨P, 5Ã¨P, 6Ã¨P)
    //   maxEX    â†’ max par examen (EX T1, EX T2, EX T3)
    //   maxTRIM  â†’ max par trimestre (PTS OBT TRIM T1, T2, T3)
    //   maxAnnuelâ†’ max annuel (PTS OBT ANNUEL)
    //
    // Donc MAXIMA GENERAUX doit avoir :
    //   - Col B (MAX per), C/D (pÃ©riodes T1), I/J (pÃ©riodes T2), O/P (pÃ©riodes T3)
    //     â†’ tous Ã©gaux Ã  SOMME des maxTJ de tous les cours
    //   - Col E (MAX EX T1), F (Examen T1), K/L (T2), Q/R (T3)
    //     â†’ tous Ã©gaux Ã  SOMME des maxEX
    //   - Col G (MAX TRIM T1), H (PTS TRIM T1), M/N (T2), S/T (T3)
    //     â†’ tous Ã©gaux Ã  SOMME des maxTRIM
    //   - Col U (MAX ANNUEL), V (PTS ANNUEL)
    //     â†’ tous Ã©gaux Ã  SOMME des maxAnnuel
    //
    // On calcule ces 4 sommes DEPUIS LES CELLULES du BULLETIN (col B/E/G/U),
    // qui contiennent les valeurs du TEMPLATE (pas de la DB).
    // âš  CRITIQUE : On ne peut PAS utiliser subj.maxTJ de la DB car les valeurs
    // du template peuvent Ãªtre diffÃ©rentes (ex: 3Ã¨me a maxTJ=5 pour Orth.
    // RÃ©daction, mais la DB a maxTJ=10).

    // Collecter toutes les lignes cours (depuis sous-totaux + isolÃ©s)
    const allCourseRowsForMaxima = new Set<number>()
    for (const st of sousTotalsToRecalc) {
      for (const cr of st.courseRows) allCourseRowsForMaxima.add(cr)
    }
    for (const ir of isolatedCourseRows) allCourseRowsForMaxima.add(ir)

    // Fonction pour lire une valeur numÃ©rique depuis une cellule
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

    // â ‚ Calculer MAXIMA depuis les cellules du BULLETIN
    // âš  IMPORTANT : maxEX et maxTRIM sont calculÃ©s DIRECTEMENT depuis maxTJ
    // car la relation est constante dans tous les templates :
    //   maxEX = maxTJ Ã— 2 (ex: maxTJ=10 â†’ maxEX=20)
    //   maxTRIM = maxTJ Ã— 4 (ex: maxTJ=10 â†’ maxTRIM=40 = 10Ã—2 + 10Ã—2)
    //   maxAnnuel = maxTJ Ã— 12 (ex: maxTJ=10 â†’ maxAnnuel=120 = 40Ã—3)
    // Cela Ã©vite les problÃ¨mes de lecture des colonnes E/G/K/M/Q/S qui peuvent
    // Ãªtre NULL selon la sÃ©lection de pÃ©riode.
    for (const rowNum of allCourseRowsForMaxima) {
      const maxTJ = readCellNum(rowNum, 2)   // B = maxTJ (toujours prÃ©sent)
      totalMaxTJ += maxTJ
      totalMaxEX += maxTJ * 2               // maxEX = maxTJ Ã— 2
      totalMaxTRIM += maxTJ * 4             // maxTRIM = maxTJ Ã— 4
      totalMaxAnnuel += maxTJ * 12          // maxAnnuel = maxTJ Ã— 12
    }
    console.log(`[BULLETIN_FILL] MAXIMA from cells: maxTJ=${totalMaxTJ}, maxEX=${totalMaxEX}, maxTRIM=${totalMaxTRIM}, maxAnnuel=${totalMaxAnnuel} (from ${allCourseRowsForMaxima.size} course rows)`)

    // Si aucun sujet matchÃ©, fallback : sommer depuis les sous-totaux + isolÃ©s
    if (!hasAnyMatchedSubject) {
      const rowsToSum = [...sousTotalsToRecalc.map(st => st.rowNum), ...isolatedCourseRows]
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

    const maximaRow = bulletinWs.getRow(maximaRowNum)

    // Map : chaque colonne â†’ quelle somme MAX utiliser
    // PÃ©riodes (max = maxTJ) : B, C, D, I, J, O, P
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
      // âš  RÃ©duire la police pour MAXIMA (les valeurs sont grandes)
      cell.font = { name: 'Times New Roman', size: 10, bold: true, color: { argb: 'FF000000' } }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFFFF' } }
      cell.alignment = { horizontal: 'center', vertical: 'middle' }
    }
    maximaRow.commit()
    console.log(`[BULLETIN_FILL] MAXIMA GENERAUX row ${maximaRowNum}: maxTJ=${totalMaxTJ} â†’ B,C,D,I,J,O,P; maxEX=${totalMaxEX} â†’ E,F,K,L,Q,R; maxTRIM=${totalMaxTRIM} â†’ G,H,M,N,S,T; maxAnnuel=${totalMaxAnnuel} â†’ U,V`)

    // âš  TOTAUX = somme des NOTES RÃ‰ELLES (pas des MAX).
    // Pour chaque colonne de notes (C, D, F, H, I, J, L, N, O, P, R, T, V),
    // on somme les valeurs des lignes cours.
    // Les colonnes MAX (B, E, G, K, M, Q, S, U) restent vides pour TOTAUX.
    if (totauxRowNum > 0 && totauxRowNum !== maximaRowNum) {
      const totauxRow = bulletinWs.getRow(totauxRowNum)
      
      // âš  TOTAUX = somme des SOUS-TOTAUX + cours isolÃ©s (pas des cours individuels)
      // Les sous-totaux ont dÃ©jÃ  Ã©tÃ© recalculÃ©s (ils contiennent les sommes correctes
      // des cours de leur section). Les cours isolÃ©s (comme LECT-ECRIT) sont ajoutÃ©s
      // directement. Cela correspond Ã  la structure du template.
      const rowsToSumForTotaux: number[] = []
      for (const st of sousTotalsToRecalc) {
        rowsToSumForTotaux.push(st.rowNum)  // sous-total row
      }
      for (const ir of isolatedCourseRows) {
        rowsToSumForTotaux.push(ir)  // isolated course row
      }
      
      // Colonnes de notes Ã  sommer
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
        // âš  RÃ©duire la police pour TOTAUX (les valeurs sont grandes)
        tCell.font = { size: 7, bold: true }
        tCell.alignment = { horizontal: 'center', vertical: 'middle' }
      }
      
      // Vider les colonnes MAX (B, E, G, K, M, Q, S, U) pour TOTAUX
      for (const col of [2, 5, 7, 11, 13, 17, 19, 21]) {
        totauxRow.getCell(col).value = null
      }
      
      totauxRow.commit()
      console.log(`[BULLETIN_FILL] TOTAUX row ${totauxRowNum}: summed ${rowsToSumForTotaux.length} rows (${sousTotalsToRecalc.length} sous-totaux + ${isolatedCourseRows.length} isolÃ©s)`)

      // âš  SPÃ‰CIAL PRIMAIRE (niveaux 3-6) : TOTAUX et MAXIMA GENERAUX doivent
      // Ãªtre IDENTIQUES. Pour chaque type de colonne :
      //   - MAX cols (B, E, G, K, M, Q, S, U) = valeurs CALCULÃ‰ES depuis les
      //     maxTJ du template (totalMaxTJ, totalMaxEX, totalMaxTRIM, totalMaxAnnuel)
      //   - NOTES cols (C, D, F, H, I, J, L, N, O, P, R, T, V) = COPIÃ‰ES de TOTAUX
      // On Ã‰CRIT ces valeurs dans MAXIMA GENERAUX ET TOTAUX (les deux lignes
      // correspondent exactement).
      //
      // Valeurs calculÃ©es (diffÃ©rentes selon le niveau) :
      //   3Ã¨me/4Ã¨me : maxTJ=300, maxEX=600, maxTRIM=1200, maxAnnuel=3600
      //   5Ã¨me      : maxTJ=310, maxEX=620, maxTRIM=1240, maxAnnuel=3720
      //   6Ã¨me      : maxTJ=calculÃ©, etc.
      if ((level === 1 || level === 2 || level === 3 || level === 4 || level === 5 || level === 6) && maximaRowNum > 0) {
        // Map : chaque MAX col â†’ sa valeur calculÃ©e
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
        // NOTES cols Ã  recopier de TOTAUX â†’ MAXIMA GENERAL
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

        // 2) NOTES cols = COPIÃ‰ES de TOTAUX â†’ MAXIMA GENERAL
        //    (rÃ©copie PTS OBT : 1Ã¨P, 2Ã¨P, EX, TRIM, ..., ANNUEL)
        for (const col of notesColsToCopy) {
          const srcVal = totauxRowFix.getCell(col).value
          const dstCell = maximaRowFix.getCell(col)
          // Copier la valeur telle quelle (number, null, ou rÃ©sultat de formule)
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
        console.log(`[BULLETIN_FILL] [3Ã¨me] MAXIMA GENERAUX = TOTAUX (identiques): MAX fixes (B=300, E/K/Q=600, G/M/S=1200, U=3600) + NOTES cols copiÃ©es depuis TOTAUX`)
      }
    }
  }
  try {
    // âš  IMPORTANT : Le rang et le pourcentage sont calculÃ©s sur la PÃ‰RIODE
    // SÃ‰LECTIONNÃ‰E, pas sur toutes les notes.
    const gradeFilter: { trimester?: string; type?: string } = {}
    if (selection === '1er') gradeFilter.trimester = '1er'
    else if (selection === '2eme') gradeFilter.trimester = '2eme'
    else if (selection === '3eme') gradeFilter.trimester = '3eme'
    else if (selection === 'p1') { gradeFilter.trimester = '1er'; gradeFilter.type = '1Ã¨re pÃ©riode' }
    else if (selection === 'p2') { gradeFilter.trimester = '1er'; gradeFilter.type = '2Ã¨me pÃ©riode' }
    else if (selection === 'p3') { gradeFilter.trimester = '2eme'; gradeFilter.type = '3Ã¨me pÃ©riode' }
    else if (selection === 'p4') { gradeFilter.trimester = '2eme'; gradeFilter.type = '4Ã¨me pÃ©riode' }
    else if (selection === 'p5') { gradeFilter.trimester = '3eme'; gradeFilter.type = '5Ã¨me pÃ©riode' }
    else if (selection === 'p6') { gradeFilter.trimester = '3eme'; gradeFilter.type = '6Ã¨me pÃ©riode' }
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

    // Pourcentage = total Ã©lÃ¨ve / max possible pour la pÃ©riode sÃ©lectionnÃ©e
    const maxWhere: Record<string, unknown> = { studentId: student.id, schoolYear }
    if (gradeFilter.trimester) maxWhere.trimester = gradeFilter.trimester
    if (gradeFilter.type) maxWhere.type = gradeFilter.type
    const maxGrades = await db.grade.findMany({ where: maxWhere, select: { maxValue: true } })
    const maxTotal = maxGrades.reduce((sum, g) => sum + g.maxValue, 0)
    const pourcentage = maxTotal > 0 ? Math.round((studentTotal / maxTotal) * 1000) / 10 : 0

    console.log(`[BULLETIN_FILL] Rank: ${rank}/${totals.length} | total: ${studentTotal}/${maxTotal} | ${pourcentage}% | sel: ${selection}`)

    // Trouver et remplir RANG et POURCENTAGE dans le BULLETIN
    // âš  IMPORTANT : Le rang et le pourcentage vont dans les colonnes de NOTES
    // (C, D, F, H, I, J, L, N, O, P, R, T, V) â€” PAS dans la colonne B (MAX per).
    // La colonne B reste vide pour les lignes POURCETAGE et PLACE.
    // âš  Pour TOUTES les sÃ©lections (all, 1er, 2eme, p1, etc.), on calcule
    // le rang/pourcentage pour chaque colonne via fillRankPerColumn /
    // fillPourcentagePerColumn, puis on vide les colonnes non-sÃ©lectionnÃ©es.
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
          // âš  NE PAS mettre le rang dans la colonne B (MAX per).
          // La colonne B doit rester vide pour PLACE.
          prow.getCell(colNum + 1).value = null  // Vider B
          
          // Calculer le rang pour chaque colonne de notes (C-V)
          // fillRankPerColumn remplit C(3) Ã  V(22) en sautant B
          await fillRankPerColumn(bulletinWs, rowNum, colNum + 1, student, classmates, schoolYear, db, gradeColMap)
          
          // Vider les colonnes non-sÃ©lectionnÃ©es
          for (const entry of gradeColMap) {
            if (!shouldFill(entry)) {
              prow.getCell(entry.col).value = null
            }
          }
          // Vider les colonnes TRIM non-calculÃ©es
          for (const tc of trimColMap) {
            if (!shouldCalcTrim(tc.trim)) {
              prow.getCell(tc.ptsCol).value = null
            }
          }
          // Vider V (annuel) si pas all
          if (selection !== 'all') {
            prow.getCell(22).value = null
          }
          // Vider les colonnes MAX (B dÃ©jÃ  vidÃ©, E, G, K, M, Q, S, U)
          for (const c of [5, 7, 11, 13, 17, 19, 21]) {
            prow.getCell(c).value = null
          }
          console.log(`[BULLETIN_FILL] Rang at row ${rowNum}: filled per-column (B empty)`)
        }
        if (valStr.toUpperCase().includes('POURC') || valStr === '%') {
          // âš  NE PAS mettre le pourcentage dans la colonne B (MAX per).
          prow.getCell(colNum + 1).value = null  // Vider B
          
          // Calculer le pourcentage pour chaque colonne de notes (C-V)
          await fillPourcentagePerColumn(bulletinWs, rowNum, colNum + 1, student, schoolYear, db)
          
          // Vider les colonnes non-sÃ©lectionnÃ©es
          for (const entry of gradeColMap) {
            if (!shouldFill(entry)) {
              prow.getCell(entry.col).value = null
            }
          }
          // Vider les colonnes TRIM non-calculÃ©es
          for (const tc of trimColMap) {
            if (!shouldCalcTrim(tc.trim)) {
              prow.getCell(tc.ptsCol).value = null
            }
          }
          // Vider V (annuel) si pas all
          if (selection !== 'all') {
            prow.getCell(22).value = null
          }
          // Vider les colonnes MAX (B dÃ©jÃ  vidÃ©, E, G, K, M, Q, S, U)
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

  // Remplacer TOUTES les formules restantes par leurs valeurs (dÃ©jÃ  fait
  // dans l'Ã©tape 12e2, mais on le refait ici pour Ãªtre sÃ»r)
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

  // âš  CRITIQUE â€” Nettoyage final : vider TOUTES les colonnes non-sÃ©lectionnÃ©es
  // dans TOUTES les lignes du BULLETIN (pas seulement les lignes cours).
  // Sans cette Ã©tape, les lignes MAXIMA GENERAUX, POURCETAGE, PLACE,
  // les lignes sans nom (Row 21), et les matiÃ¨res non-matchÃ©es gardent
  // les anciennes valeurs du template pour les pÃ©riodes non-sÃ©lectionnÃ©es.
  //
  // Colonnes Ã  vider selon la sÃ©lection :
  //   C(3)=1Ã¨P, D(4)=2Ã¨P, F(6)=EX T1, H(8)=TRIM T1
  //   I(9)=3Ã¨P, J(10)=4Ã¨P, L(12)=EX T2, N(14)=TRIM T2
  //   O(15)=5Ã¨P, P(16)=6Ã¨P, R(18)=EX T3, T(20)=TRIM T3
  //   V(22)=ANNUEL
  // Et les MAX: E(5)=MAX EX T1, G(7)=MAX TRIM T1, K(11), M(13), Q(17), S(19), U(21)
  const colsToClear = new Set<number>()
  for (const entry of gradeColMap) {
    if (!shouldFill(entry)) {
      colsToClear.add(entry.col) // Vider la colonne grade
    }
  }
  // Vider les colonnes TRIM non-calculÃ©es
  for (const tc of trimColMap) {
    if (!shouldCalcTrim(tc.trim)) {
      colsToClear.add(tc.ptsCol) // H, N, ou T
    }
  }
  // Vider les colonnes MAX pour les trimestres non-sÃ©lectionnÃ©s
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

  // âš  Remplir le petit tableau "RESULTAT FINAL" en dessous de SIGNATURE.
  // Ce tableau contient:
  //   - Moyenne Ã‰cole (sur 50) = pourcentage annuel Ã— 50 / 100
  //   - Moyenne TENAFEP (sur 50) = 0 (pas de donnÃ©es TENAFEP)
  //   - Total (sur 100) = Moyenne Ã‰cole + Moyenne TENAFEP
  // Le tableau se trouve dans les lignes aprÃ¨s SIGNATURE (rows 66-69 selon le template).
  let resultFinalRow = -1
  let moyEcoleRow = -1
  let moyTenafepRow = -1
  let totalRow = -1
  // âš  Boucle top-down pour trouver RESULTAT en premier, puis les lignes suivantes.
  // La boucle bottom-up prÃ©cÃ©dente Ã©chouait car TOTAL (ligne 69) Ã©tait rencontrÃ©
  // avant RESULTAT (ligne 66), et la condition `moyEcoleRow > 0` Ã©tait fausse.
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
    // Une fois qu'on a trouvÃ© RESULTAT, on cherche les lignes du petit tableau
    // qui se trouvent EN DESSOUS (MOYENNE ECOLE, MOYENNE TENAFEP, TOTAL).
    if (resultFinalRow > 0 && r > resultFinalRow) {
      if (upper.includes('MOYENNE') && upper.includes('ECOLE') && moyEcoleRow < 0) moyEcoleRow = r
      if (upper.includes('MOYENNE') && (upper.includes('TENAFEP') || upper.includes('EXAMEN')) && moyTenafepRow < 0) moyTenafepRow = r
      if (upper === 'TOTAL' && totalRow < 0) totalRow = r
    }
  }
  console.log(`[BULLETIN_FILL] Petit tableau: RESULTAT=${resultFinalRow}, MOY_ECOLE=${moyEcoleRow}, MOY_TENAFEP=${moyTenafepRow}, TOTAL=${totalRow}`)
  if (moyEcoleRow > 0) {
    // Calculer la moyenne Ã©cole = (total obtenu / max total) Ã— 50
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
    // Moyenne Ã‰cole (col B-D merged) = moyEcole
    const moyCell = bulletinWs.getRow(moyEcoleRow).getCell(2)
    moyCell.value = moyEcole
    moyCell.font = { size: 10, bold: true }
    moyCell.alignment = { horizontal: 'center', vertical: 'middle' }
    console.log(`[BULLETIN_FILL] Petit tableau: Moyenne Ã‰cole = ${moyEcole}/50 (row ${moyEcoleRow})`)
  }
  if (moyTenafepRow > 0) {
    // Moyenne TENAFEP = 0 (pas de donnÃ©es TENAFEP pour l'instant)
    const tenCell = bulletinWs.getRow(moyTenafepRow).getCell(2)
    tenCell.value = 0
    tenCell.font = { size: 9, bold: true }
    tenCell.alignment = { horizontal: 'center', vertical: 'middle' }
    console.log(`[BULLETIN_FILL] Petit tableau: Moyenne TENAFEP = 0/50 (row ${moyTenafepRow})`)
  }
  if (totalRow > 0 && moyEcoleRow > 0) {
    // Total = Moyenne Ã‰cole + Moyenne TENAFEP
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

  // âš  NE PAS fusionner G{resultFinalRow}:V{totalRow}.
  // L'utilisateur veut que G-V reste comme cellules sÃ©parÃ©es avec AUCUNE bordure,
  // pas une cellule fusionnÃ©e. Le code de bordures dans renderBulletinFromTemplate
  // appliquera cell.border = {} sur chaque cellule G-V individuellement.
  if (resultFinalRow > 0 && totalRow > 0 && resultFinalRow <= totalRow) {
    // Vider les valeurs des cellules G-V du petit tableau (mais ne pas fusionner)
    for (let r = resultFinalRow; r <= totalRow; r++) {
      for (let c = 7; c <= 22; c++) { // G=7 Ã  V=22
        const cell = bulletinWs.getRow(r).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }
    console.log(`[BULLETIN_FILL] VidÃ© G${resultFinalRow}:V${totalRow} (sans fusion, bordures gÃ©rÃ©es plus tard)`)
  }

  // Track les cellules dÃ©jÃ  dÃ©finies par cellOverrides (ne pas les vider)
  const overrideKeys = new Set(cellOverrides.map(o => `${o.rowNum}_${o.col}`))

  console.log(`[BULLETIN_FILL] Final cleanup: clearing ${colsToClear.size} columns in all rows`)
  bulletinWs.eachRow({ includeEmpty: true }, (row, rowNum) => {
    if (rowNum < 11) return // Skip headers (rows 1-10)
    for (const col of colsToClear) {
      // Ne pas vider les cellules qui ont Ã©tÃ© explicitement dÃ©finies
      if (overrideKeys.has(`${rowNum}_${col}`)) continue
      const cell = row.getCell(col)
      if (cell.value !== null && cell.value !== undefined) {
        cell.value = null
      }
    }
    // âš  Fix: aligner les titres de domaine Ã  GAUCHE (col A)
    // Les titres comme "DOMAINE DES LANGUES" s'affichaient Ã  droite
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

  // âš  Arrondir TOUTES les valeurs numÃ©riques Ã  2 dÃ©cimales pour Ã©viter
  // le dÃ©passement de caractÃ¨res dans les cellules (ex: 15.700000000000001)
  bulletinWs.eachRow({ includeEmpty: true }, (row, rowNum) => {
    if (rowNum < 11) return // Skip headers (rows 1-10)
    for (let col = 2; col <= 22; col++) {
      const cell = row.getCell(col)
      const v = cell.value
      if (v === null || v === undefined) continue
      // Valeur numÃ©rique simple
      if (typeof v === 'number') {
        cell.value = Math.round(v * 100) / 100
        continue
      }
      // Objet avec formule et rÃ©sultat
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
 * Rend un bulletin rempli pour un Ã©lÃ¨ve Ã  partir du template Excel
 * de sa promotion. Retourne le buffer xlsx modifiÃ© + mÃ©tadonnÃ©es.
 */
export async function renderBulletinFromTemplate(params: {
  studentId: string
  classId?: string
  schoolYear: string
  selection?: string // 'all' | '1er' | '2eme' | '3eme' | 'p1'..'p6' | 'examen'
}): Promise<RenderResult | RenderError> {
  const { studentId, schoolYear } = params
  const selection = params.selection || 'all'
  console.log('[BULLETIN_RENDER] starting for student', studentId, '| year', schoolYear, '| selection:', selection)

  // 1. Charger l'Ã©lÃ¨ve + classe
  const student = await db.student.findUnique({
    where: { id: studentId },
    include: {
      user: { select: { userCode: true } },
      class: { select: { id: true, name: true, level: true, promotion: true, institutionId: true } },
    },
  })
  if (!student) return { error: 'Ã‰lÃ¨ve introuvable', code: 'NO_STUDENT' }
  if (!student.class) return { error: "L'Ã©lÃ¨ve n'a pas de classe assignÃ©e", code: 'NO_CLASS' }

  const institutionId = student.class.institutionId
  if (!institutionId) return { error: "La classe n'a pas d'institution", code: 'NO_CLASS' }

  // 2. DÃ©tecter le niveau (1-12)
  const level = detectClassLevel(student.class.name, student.class.level)
  if (level === 0) {
    return {
      error: `Impossible de dÃ©tecter le niveau Ã  partir du nom de classe "${student.class.name}"`,
      code: 'NO_LEVEL',
    }
  }

  // 3. Trouver le template + son MediaFile (pas de relation directe dans
  //    le schÃ©ma Prisma, on charge en deux Ã©tapes)
  const template = await db.bulletinTemplate.findFirst({
    where: { institutionId, level },
  })
  if (!template) {
    return {
      error: `Aucun template bulletin uploadÃ© pour le niveau ${levelLabel(level)} (${level}). Uploadez-le dans ParamÃ¨tres â†’ Institution â†’ ModÃ¨les de bulletins.`,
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

  // 4. DÃ©coder le xlsx
  //    cellFormula: true â€” PRÃ‰SERVER les formules (VLOOKUP etc.) lors de la lecture.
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

  // 6. Parser les en-tÃªtes (rows 1-2)
  const data: unknown[][] = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null })
  const headerRow1 = data[0] || []
  // row 2 = labels pÃ©riode/examen (pas besoin de parser en dÃ©tail, on connaÃ®t le pattern)

  // 7. Identifier les colonnes de matiÃ¨res
  const subjectColumns = identifySubjectColumns(headerRow1)
  if (subjectColumns.length === 0) {
    return { error: "Aucune matiÃ¨re dÃ©tectÃ©e dans la feuille LISTE du template", code: 'NO_LISTE_SHEET' }
  }

  // 8. Construire un cache des matiÃ¨res DB pour cette institution
  const subjectCache = new Map<string, { id: string; name: string; title: string | null; subtitle: string | null }[]>()

  // 9. Pour chaque matiÃ¨re du template, trouver les matiÃ¨res DB correspondantes
  //    (un header composÃ© comme "Exp. Orale & Vocabulaire" peut matcher
  //    plusieurs matiÃ¨res DB â€” on somme leurs notes).
  const matchedSubjects = await Promise.all(
    subjectColumns.map(async (sc) => {
      const dbSubjects = await matchSubjectsToDb(sc.subjectName, sc.rawHeader, institutionId, subjectCache)
      // DEBUG: log matching results for the first 10 subjects
      console.log('[BULLETIN_MATCH] col', sc.startCol + 1, '| rawHeader:', JSON.stringify(sc.rawHeader).substring(0, 60), '| subjectName:', JSON.stringify(sc.subjectName).substring(0, 40), '| matches:', dbSubjects.length, dbSubjects.map(s => s.name).slice(0, 3).join(','))
      return { column: sc, dbSubjects }
    })
  )

  // 10. Charger toutes les notes de l'Ã©lÃ¨ve pour l'annÃ©e scolaire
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
  // Index : subjectId â†’ Map<key=`${trimester}|${type}`, number[]>
  // âš  IMPORTANT : On normalise les clÃ©s en NFC (composed Unicode form) pour
  // Ã©viter les problÃ¨mes de matching entre '3Ã¨me pÃ©riode' (composed) et
  // '3Ã¨me pÃ©riode' (decomposed). Sans cette normalisation, les notes de
  // T2 et T3 peuvent ne pas Ãªtre trouvÃ©es si la DB stocke les types avec
  // une forme Unicode diffÃ©rente du cellTypeMap.
  const gradesBySubject = new Map<string, Map<string, number[]>>()
  for (const g of grades) {
    if (!gradesBySubject.has(g.subjectId)) gradesBySubject.set(g.subjectId, new Map())
    const key = `${g.trimester}|${g.type}`.normalize('NFC').trim()
    if (!gradesBySubject.get(g.subjectId)!.has(key)) {
      gradesBySubject.get(g.subjectId)!.set(key, [])
    }
    gradesBySubject.get(g.subjectId)!.get(key)!.push(g.value)
  }

  // 11. PrÃ©parer la ligne de l'Ã©lÃ¨ve
  // Mapping des 9 colonnes par matiÃ¨re â†’ (trimester, type)
  const cellTypeMap: Array<{ trimester: string; type: string }> = [
    { trimester: '1er', type: '1Ã¨re pÃ©riode' },
    { trimester: '1er', type: '2Ã¨me pÃ©riode' },
    { trimester: '1er', type: 'examen' },
    { trimester: '2eme', type: '3Ã¨me pÃ©riode' },
    { trimester: '2eme', type: '4Ã¨me pÃ©riode' },
    { trimester: '2eme', type: 'examen' },
    { trimester: '3eme', type: '5Ã¨me pÃ©riode' },
    { trimester: '3eme', type: '6Ã¨me pÃ©riode' },
    { trimester: '3eme', type: 'examen' },
  ]

  // Ligne Ã©lÃ¨ve : 11 colonnes identitÃ© + NÃ—9 colonnes notes
  const studentRow: unknown[] = new Array(headerRow1.length).fill(null)
  // IdentitÃ©
  studentRow[0] = `${student.lastName || ''} ${student.firstName || ''}`.trim() // NOMS
  studentRow[1] = student.user.userCode || '' // NÂ° ID
  studentRow[2] = student.gender || '' // SEXE
  studentRow[3] = student.dateOfBirth || '' // DATE DE NAISS
  studentRow[4] = student.class.name // CLASSE
  // Cols 5-10 (NÂ° PERM, PROVINCE, VILLE, COMMUNE, ECOLE, CODE) : laisser vide

  // Notes : pour chaque matiÃ¨re du template, placer les 9 valeurs
  // âš  IMPORTANT : On suit les matiÃ¨res dÃ©jÃ  utilisÃ©es pour Ã©viter que
  // deux colonnes "Exp. Orale" (une pour FranÃ§ais, une pour Langues
  // congolaises) ne pointent vers la MÃŠME matiÃ¨re DB. Chaque colonne
  // doit utiliser une matiÃ¨re DIFFÃ‰RENTE.
  let gradesInserted = 0
  const usedSubjectIds = new Set<string>() // Track les matiÃ¨res dÃ©jÃ  assignÃ©es
  for (const { column, dbSubjects } of matchedSubjects) {
    if (dbSubjects.length === 0) continue

    // âš  Trouver la premiÃ¨re matiÃ¨re NON ENCORE UTILISÃ‰E qui A DES NOTES.
    // On ne prend pas juste la premiÃ¨re non-utilisÃ©e â€” on veut celle qui
    // a des grades pour cet Ã©lÃ¨ve, sinon la colonne sera vide.
    let bestDbSub = dbSubjects.find(s =>
      !usedSubjectIds.has(s.id) && gradesBySubject.has(s.id)
    )
    // Si aucune non-utilisÃ©e avec notes, fallback : premiÃ¨re avec notes
    if (!bestDbSub) {
      bestDbSub = dbSubjects.find(s => gradesBySubject.has(s.id)) || dbSubjects[0]
    }
    // Marquer cette matiÃ¨re comme utilisÃ©e
    usedSubjectIds.add(bestDbSub.id)

    for (let i = 0; i < 9; i++) {
      const { trimester, type } = cellTypeMap[i]
      const key = `${trimester}|${type}`.normalize('NFC').trim()
      // âš  IMPORTANT : On utilise UNIQUEMENT la matiÃ¨re choisie (bestDbSub).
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

  // âš  Calculer le total annuel DIRECTEMENT depuis les notes placÃ©es dans la
  // LISTE (les mÃªmes notes que le bulletin visualisÃ© utilise via VLOOKUP).
  // On ne PAS se base sur fillBulletinSheetDirectly (qui fait son propre
  // matching et peut donner des rÃ©sultats diffÃ©rents).
  // Pour chaque matiÃ¨re matched, on somme les 9 notes (6 pÃ©riodes + 3 examens).
  let computedAnnualTotal = 0
  const usedSubjectIdsForTotal = new Set<string>()
  for (const { column, dbSubjects } of matchedSubjects) {
    if (dbSubjects.length === 0) continue
    // Choisir la mÃªme matiÃ¨re DB que le remplissage LISTE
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
        const key = `${trimester}|${type}`.normalize('NFC').trim()
        const cellValues = subjGrades.get(key)
        if (cellValues && cellValues.length > 0) {
          computedAnnualTotal += cellValues[cellValues.length - 1]
        }
      }
    }
  }
  computedAnnualTotal = Math.round(computedAnnualTotal * 100) / 100
  console.log(`[BULLETIN_RENDER] Computed annual total from matched subjects: ${computedAnnualTotal} (gradesInserted=${gradesInserted})`)

  // 12. âš  CRITIQUE â€” Utiliser ExcelJS pour modifier le template (pas SheetJS).
  //     SheetJS community perd 89% du formatage (styles, bordures, fusions,
  //     largeurs de colonnes) pendant le round-trip lectureâ†’Ã©criture.
  //     ExcelJS prÃ©serve ces Ã©lÃ©ments car il modifie le XML existant au lieu
  //     de le reconstruire from scratch.
  //
  //     Approche :
  //       a. Charger le template original avec ExcelJS (prÃ©serve tout le formatage)
  //       b. Effacer les donnÃ©es des rows 3+ dans la feuille LISTE
  //       c. InsÃ©rer la ligne de l'Ã©lÃ¨ve Ã  row 3
  //       d. Mettre Ã  jour BULLETIN!I3 avec le nom de l'Ã©lÃ¨ve
  //       e. Ã‰crire le buffer (le formatage original est prÃ©servÃ©)
  //       f. Post-traiter avec JSZip pour ajouter fullCalcOnLoad
  console.log('[BULLETIN_RENDER] Loading template with ExcelJS for style-preserving modification...')

  const exceljsWb = new ExcelJS.Workbook()
  await exceljsWb.xlsx.load(xlsxBuffer as unknown as ArrayBuffer)

  // 12a. Trouver la feuille LISTE dans ExcelJS (par nom)
  const listeWs = exceljsWb.getWorksheet(sheetName)
  if (!listeWs) {
    return { error: `Feuille "${sheetName}" introuvable aprÃ¨s chargement ExcelJS`, code: 'NO_LISTE_SHEET' }
  }

  // 12b. Effacer toutes les lignes Ã  partir de row 3 (row 1 et 2 = headers).
  //      On parcourt chaque ligne de row 3 jusqu'Ã  la derniÃ¨re, et on met
  //      chaque cellule Ã  null. On prÃ©serve les styles de la ligne (pour
  //      que la ligne Ã©lÃ¨ve hÃ©rite du bon formatage).
  const lastRow = listeWs.rowCount
  console.log(`[BULLETIN_RENDER] Clearing LISTE rows 3 to ${lastRow}...`)
  for (let rowNum = 3; rowNum <= lastRow; rowNum++) {
    const row = listeWs.getRow(rowNum)
    // Mettre chaque cellule Ã  null tout en prÃ©servant le style
    const lastCol = (headerRow1 as unknown[]).length || listeWs.columnCount
    for (let colNum = 1; colNum <= lastCol; colNum++) {
      const cell = row.getCell(colNum)
      // On efface la valeur mais on garde le style (cell.style reste intact)
      cell.value = null
    }
    // Marquer la ligne comme modifiÃ©e pour qu'ExcelJS la rÃ©Ã©crive
    row.commit()
  }

  // 12c. InsÃ©rer la ligne Ã©lÃ¨ve Ã  row 3.
  //      ExcelJS utilise 1-based indexing pour les rows ET les columns.
  //      studentRow est 0-based (index 0 = colonne A), donc on dÃ©cale de +1.
  console.log(`[BULLETIN_RENDER] Inserting student data at LISTE row 3...`)
  const studentRowData = listeWs.getRow(3)
  // IdentitÃ© (colonnes A Ã  E = 1 Ã  5)
  // A3 = NOMS, B3 = NÂ° ID, C3 = SEXE, D3 = DATE DE NAISS, E3 = CLASSE
  studentRowData.getCell(1).value = `${student.lastName || ''} ${student.firstName || ''}`.trim() // NOMS
  studentRowData.getCell(2).value = student.user.userCode || '' // NÂ° ID
  studentRowData.getCell(3).value = student.gender || '' // SEXE
  // dateOfBirth : ExcelJS gÃ¨re les dates comme objets Date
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

  // âš  NOUVEAU â€” InsÃ©rer ville, commune, NÂ° Ã©lÃ¨ve, NÂ° PERM dans LISTE
  // LISTE headers: F=NÂ° PERM, G=PROVINCE, H=VILLE, I=COMMUNE, J=ECOLE, K=CODE
  // On utilise K (CODE) pour le NÂ° Ã©lÃ¨ve (9 chiffres) et F pour NÂ° PERM (13 chiffres)
  const studentAny = student as unknown as Record<string, unknown>
  studentRowData.getCell(6).value = (studentAny.numeroPerm as string) || ''  // F = NÂ° PERM
  studentRowData.getCell(8).value = (studentAny.ville as string) || ''       // H = VILLE
  studentRowData.getCell(9).value = (studentAny.commune as string) || ''     // I = COMMUNE
  studentRowData.getCell(11).value = (studentAny.numeroEleve as string) || '' // K = CODE (NÂ° Ã©lÃ¨ve)

  // Notes : pour chaque matiÃ¨re, placer les 9 valeurs dans les colonnes correspondantes
  // studentRow Ã©tait prÃ©parÃ© avec les valeurs aux bons index (0-based)
  // On rÃ©utilise les valeurs dÃ©jÃ  calculÃ©es dans studentRow[]
  for (let colIdx = 0; colIdx < studentRow.length; colIdx++) {
    const val = studentRow[colIdx]
    if (val === null || val === undefined) continue
    // Sauter les 5 premiÃ¨res colonnes (identitÃ©, dÃ©jÃ  remplies ci-dessus)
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

  // 12d. âš  CRITIQUE â€” Mettre Ã  jour BULLETIN!I3 avec le nom de l'Ã©lÃ¨ve.
  //      La feuille BULLETIN contient 247 formules VLOOKUP qui utilisent
  //      la cellule I3 comme clÃ© de recherche pour puller les donnÃ©es de
  //      l'Ã©lÃ¨ve depuis LISTE.
  const bulletinWsExceljs = exceljsWb.getWorksheet('BULLETIN')
  if (bulletinWsExceljs) {
    // âš  Nom de l'Ã©lÃ¨ve en MAJUSCULES
    const studentName = `${student.lastName || ''} ${student.firstName || ''}`.trim().toUpperCase()
    // I3 = colonne I (9Ã¨me colonne, 1-based), row 3
    const i3Cell = bulletinWsExceljs.getCell('I3')
    i3Cell.value = studentName
    console.log('[BULLETIN_RENDER] BULLETIN!I3 mis Ã  jour avec le nom Ã©lÃ¨ve (MAJ):', studentName)

    // âš  InsÃ©rer l'annÃ©e scolaire selon l'annÃ©e sÃ©lectionnÃ©e dans le tableau de bord
    // Le schoolYear passÃ© en paramÃ¨tre est comme "2024-2025"
    // Le template contient "ANNEE SCOLAIRE 20â€¦.. - 20â€¦.." â†’ remplacer par l'annÃ©e rÃ©elle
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
    // Utiliser le schoolYear passÃ© en paramÃ¨tre (ex: "2024-2025")
    // Si schoolYear contient un "-", on l'utilise directement
    // Sinon, on calcule Ã  partir de l'annÃ©e courante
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
    // Remplacer "20â€¦.. - 20â€¦.." par l'annÃ©e scolaire
    const updatedR7 = r7val.replace(/20[â€¦.]+\s*-\s*20[â€¦.]+/g, schoolYearStr)
      .replace(/20\.{2,}\s*-\s*20\.{2,}/g, schoolYearStr)
      .replace(/ANNEE SCOLAIRE\s*20[^\d]*-\s*20[^\d]*/g, `ANNEE SCOLAIRE ${schoolYearStr}`)
    if (updatedR7 !== r7val) {
      bulletinWsExceljs.getRow(7).getCell(1).value = updatedR7
      console.log('[BULLETIN_RENDER] AnnÃ©e scolaire insÃ©rÃ©e (selon sÃ©lection):', schoolYearStr)
    }

    // âš  NOUVEAU â€” Ã‰crire directement ville, commune, NÂ° Ã©lÃ¨ve, NÂ° PERM
    // dans l'en-tÃªte du BULLETIN (rows 3-6) AVEC LES Ã‰TIQUETTES.
    // On prÃ©serve le formatage du template (font, fill, border) et on
    // ajuste l'alignment pour que le texte avec Ã©tiquette tienne dans la cellule.
    const sAny = student as unknown as Record<string, unknown>
    const ville = (sAny.ville as string) || ''
    const commune = (sAny.commune as string) || ''
    const numeroEleve = (sAny.numeroEleve as string) || ''
    const numeroPerm = (sAny.numeroPerm as string) || ''

    // Helper : Ã©crire une valeur avec Ã©tiquette en prÃ©servant le format du template
    const writeWithLabel = (rowNum: number, col: number, label: string, value: string) => {
      if (!value) return
      const cell = bulletinWsExceljs.getRow(rowNum).getCell(col)
      // PrÃ©server le font existant (size, bold, color) du template
      const existingFont = cell.font
      cell.value = `${label} ${value}`
      // Ajuster l'alignment : rÃ©duire l'indent pour que le texte avec Ã©tiquette tienne
      cell.alignment = {
        horizontal: 'left',
        vertical: 'middle',
        indent: 1,  // indent rÃ©duit (le template utilise 13, trop grand avec Ã©tiquette)
        wrapText: false,
      }
      // PrÃ©server le font du template
      if (existingFont) {
        cell.font = existingFont
      }
    }

    // Helper : Ã©crire avec Ã©tiquette en alignment center (pour col I)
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

    // Col A (rows 3-5) â€” Ã©tiquettes gauche EN MAJUSCULES
    writeWithLabel(3, 1, 'VILLE :', ville)
    writeWithLabel(4, 1, 'COMMUNE :', commune)
    // Row 5 col A = Ã‰cole â€” utiliser le nom de l'institution depuis la DB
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
      writeWithLabel(5, 1, 'Ã‰COLE :', institutionName)
    } else {
      // Fallback : utiliser la valeur du template
      const ecoleVal = bulletinWsExceljs.getRow(5).getCell(1).value
      let ecoleStr = ''
      if (ecoleVal) {
        if (typeof ecoleVal === 'object' && 'result' in ecoleVal) ecoleStr = String((ecoleVal as { result?: unknown }).result ?? '')
        else if (typeof ecoleVal === 'string') ecoleStr = ecoleVal
        else ecoleStr = String(ecoleVal)
      }
      if (ecoleStr && !ecoleStr.toLowerCase().startsWith('Ã©cole') && !ecoleStr.toLowerCase().startsWith('ecole')) {
        writeWithLabel(5, 1, 'Ã‰COLE :', ecoleStr)
      }
    }

    // âš  Code et NÂ° PERM Ã©crits en TEXTE SIMPLE (sans cases quadrillÃ©es) pour Ã©viter le dÃ©bordement.
    // âš  Code commence au mÃªme endroit que Ã‰cole (A6:H6 merged, mÃªme indent que writeWithLabel)
    // âš  NÂ° PERM commence au mÃªme endroit que Classe (I6:V6 merged, mÃªme indent que writeWithLabel)
    // Toutes les Ã©tiquettes en MAJUSCULES.

    if (numeroEleve) {
      // Utiliser writeWithLabel pour avoir le MÃŠME indent que Ã‰cole (indent: 1)
      writeWithLabel(6, 1, 'CODE :', numeroEleve)
      console.log('[BULLETIN_RENDER] CODE Ã©crit en texte simple:', numeroEleve)
    }

    if (numeroPerm) {
      // Utiliser writeWithLabel pour avoir le MÃŠME indent que Classe (indent: 1)
      writeWithLabel(6, 9, 'NÂ° PERM :', numeroPerm)
      console.log('[BULLETIN_RENDER] NÂ° PERM Ã©crit en texte simple:', numeroPerm)
    }

    // Col I (rows 3-5) â€” Ã©tiquettes droite EN MAJUSCULES
    // âš  Nom (row 3) et Date de naissance (row 4) doivent avoir le MÃŠME alignment
    // pour Ãªtre au mÃªme niveau visuel
    writeWithLabel(3, 9, 'NOM :', studentName)
    // Row 4 col I = Date de naissance â€” mÃªme alignment que Nom (left, indent 1)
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
    // âš  SEXE : afficher "SEXE : M" ou "SEXE : F" dans Q5 (zone rÃ©servÃ©e Q5:V5)
    // Le template a Q5:V5 merged contenant "M" â€” c'est le champ SEXE
    const gender = student.gender || ''
    if (gender) {
      const sexCell = bulletinWsExceljs.getRow(5).getCell(17)  // Q = col 17
      const sexLabel = gender.toUpperCase().startsWith('M') ? 'M' : gender.toUpperCase().startsWith('F') ? 'F' : gender
      sexCell.value = `SEXE : ${sexLabel}`
      sexCell.alignment = { horizontal: 'center', vertical: 'middle' }
      const sexFont = sexCell.font || {}
      sexCell.font = { ...sexFont, size: 11, bold: true }
      console.log('[BULLETIN_RENDER] SEXE Ã©crit dans Q5:', sexLabel)
    }

    // âš  NÂ° PERM est dÃ©jÃ  Ã©crit dans la section combinÃ©e ci-dessus (Code + NÂ° PERM)

    // âš  Configurer la mise en page pour impression Excel
    // Le bulletin doit REMPLIR toute la page A4 portrait sans Ãªtre coupÃ©.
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
    // Pour REMPLIR la page, on augmente lÃ©gÃ¨rement et laisse fitToHeight=1
    // faire l'ajustement exact.
    // âš  Les hauteurs de lignes sont dÃ©finies APRÃˆS fillBulletinSheetDirectly
    // (plus bas dans le code) pour ne pas Ãªtre Ã©crasÃ©es.

    // 2. Augmenter la taille de police pour les donnÃ©es (rows 11-46)
    for (let r = 11; r <= 46; r++) {
      const row = bulletinWsExceljs.getRow(r)
      for (let c = 1; c <= 22; c++) {
        const cell = row.getCell(c)
        if (cell.value !== null && cell.value !== undefined) {
          const existingFont = cell.font || {}
          // Garder la taille existante si >= 9, sinon mettre Ã  9
          if (!existingFont.size || existingFont.size < 9) {
            cell.font = {
              ...existingFont,
              size: 9,
            }
          }
        }
      }
    }
    
    // 3. âš  PRÃ‰SERVER la mise en page du template (ne pas override pageSetup/marges/printArea).
    // Le template a dÃ©jÃ : scale=69, fitToPage=true, marges ajustÃ©es, printArea=A1:V70.
    // Le post-traitement XML (plus bas) se chargera d'ajuster scale et marges pour
    // remplir toute la page A4.
    console.log('[BULLETIN_RENDER] Mise en page du template prÃ©servÃ©e (post-traitement XML ajustera scale+marges)')
  } else {
    console.log('[BULLETIN_RENDER] Pas de feuille BULLETIN dans le template â€” skip I3 update')
  }

  // 12e. âš  CRITIQUE â€” Recalculer les formules VLOOKUP de la feuille BULLETIN
  //      en JavaScript (sans LibreOffice).
  //
  //      Ni ExcelJS ni SheetJS ne calculent les formules â€” ils gardent les
  //      valeurs cachÃ©es (.result) telles quelles. AprÃ¨s modification de
  //      LISTE + BULLETIN!I3, les 247 formules VLOOKUP ont des valeurs
  //      cachÃ©es STALE (de l'ancien Ã©lÃ¨ve du template original).
  //
  //      Sur Vercel, LibreOffice (soffice) n'est PAS disponible â€” on ne peut
  //      pas convertir le xlsx en HTML via soffice. Il faut donc recalculer
  //      les VLOOKUP nous-mÃªmes pour que l'aperÃ§u ExcelJS affiche les bonnes
  //      valeurs.
  //
  //      Le pattern de formule est :
  //        =IF(I3<>"",VLOOKUP(I3,LISTE!A3:HP72,N,FALSE),"")
  //      On parse N (l'index de colonne Ã  retourner), on cherche le nom de
  //      l'Ã©lÃ¨ve dans LISTE colonne A (rows 3+), et on rÃ©cupÃ¨re la valeur Ã 
  //      la colonne N (offset depuis A).
  console.log('[BULLETIN_RENDER] Recalculating VLOOKUP formulas in BULLETIN sheet (no LibreOffice needed)...')
  if (bulletinWsExceljs) {
    recalculateBulletinFormulas(exceljsWb, sheetName, 'BULLETIN')

    // 12e2. âš  CRITIQUE â€” Remplacer TOUTES les formules restantes par leurs
    //       valeurs calculÃ©es (pas seulement VLOOKUP).
    //
    //       Sur Windows, Excel propose un bouton "Activer le contenu" qui
    //       recalcule les formules Ã  l'ouverture. Mais sur Android, iOS,
    //       macOS et Ubuntu, ce bouton n'existe pas â€” les formules affichent
    //       leurs valeurs CACHÃ‰ES STALE (du template original).
    //
    //       En remplaÃ§ant TOUTES les cellules formule par leur valeur
    //       calculÃ©e (ou vide si pas de valeur), on garantit que le fichier
    //       Excel affiche les bonnes donnÃ©es sur TOUS les navigateurs
    //       (Windows, Mac, Linux, Android, iOS) â€” sans besoin de recalc.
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
          // GÃ©rer les cellules avec formule propre ET les cellules avec
          // formule partagÃ©e (sharedFormula). Les deux causent l'erreur
          // "Shared Formula master must exist" si on remplace le master
          // sans aussi remplacer les cells qui le rÃ©fÃ©rencent.
          if ('formula' in cellVal || 'sharedFormula' in cellVal) {
            const result = cellVal.result
            // Si le rÃ©sultat est null/undefined, on met une chaÃ®ne vide
            cell.value = (result === null || result === undefined ? '' : result) as string | number | boolean | null
            replacedCount++
          }
        }
      })
    })
    console.log(`[BULLETIN_RENDER] Replaced ${replacedCount} remaining formula cells (including shared formulas) with their values`)
  }

  // 12e3. âš  CRITIQUE â€” Remplir DIRECTEMENT la feuille BULLETIN avec les notes
  //       de l'Ã©lÃ¨ve, les PTS OBT calculÃ©s, les sous-totaux et le rang.
  //       On ne depend plus des VLOOKUP â€” on remplit chaque ligne du BULLETIN
  //       ligne par ligne, en respectant la sÃ©lection (trimestre/pÃ©riode).
  if (bulletinWsExceljs) {
    // Agrandir la colonne A pour que le bulletin remplisse TOUTE la largeur
    // de la page A4 portrait, tout en restant sur UNE SEULE page.
    //
    // Pourquoi dynamique et pas un +22 fixe :
    // avec fitToWidth=1 + fitToHeight=1, Excel choisit l'echelle la plus
    // petite des deux. Si le bulletin est proportionnellement plus haut que
    // large (cas de la 6e, allongee par le petit tableau RESULTAT/TENAFEP),
    // c'est la hauteur qui limite et il reste des marges blanches a gauche
    // et a droite. On elargit donc la colonne A jusqu'a ce que le ratio
    // largeur/hauteur du bulletin egale celui du A4 portrait (210/297).
    //
    // Conversions (calibrees sur le template) :
    //   1 unite de largeur de colonne ~= 0.0729 pouce
    //   hauteur de ligne ExcelJS = points (72 points = 1 pouce)
    const currentColA = bulletinWsExceljs.getColumn(1).width || 32.71
    let totalWidthUnits = 0
    for (let c = 1; c <= 22; c++) {
      totalWidthUnits += bulletinWsExceljs.getColumn(c).width || 8.43
    }
    // Derniere ligne reellement remplie (ignore les lignes vides du template)
    let lastFilledRow = bulletinWsExceljs.rowCount
    for (let r = bulletinWsExceljs.rowCount; r >= 1; r--) {
      let hasValue = false
      for (let c = 1; c <= 22; c++) {
        const v = bulletinWsExceljs.getRow(r).getCell(c).value
        if (v !== null && v !== undefined && String(typeof v === 'object' && 'result' in v ? (v as { result?: unknown }).result ?? '' : v).trim()) { hasValue = true; break }
      }
      if (hasValue) { lastFilledRow = r; break }
    }
    let totalHeightPt = 0
    for (let r = 1; r <= lastFilledRow; r++) {
      totalHeightPt += bulletinWsExceljs.getRow(r).height || 15
    }
    const targetWidthUnits = ((totalHeightPt / 72) * (210 / 297)) / 0.0729
    // Au minimum l'ancien +22, au maximum +55 pour ne pas ecraser le reste
    const extraColA = Math.min(55, Math.max(22, targetWidthUnits - totalWidthUnits))
    bulletinWsExceljs.getColumn(1).width = currentColA + extraColA
    console.log(`[BULLETIN_RENDER] Colonne A elargie: ${currentColA} -> ${currentColA + extraColA} (+${extraColA.toFixed(1)}, niveau=${level}, largeur totale=${totalWidthUnits.toFixed(1)} unites, hauteur=${totalHeightPt.toFixed(0)}pt, derniere ligne=${lastFilledRow})`)

    // Largeurs explicites B-V : dans le template ces colonnes n'ont pas de
    // largeur custom, Excel les affiche trop etroites et les en-tetes
    // "1e P" / "2e P" (colonnes C et D) sont ecrases/illisibles.
    // Periodes (C,D,I,J,O,P) un peu plus larges, PTS OBT aussi.
    const colWidths: Record<number, number> = {
      2: 4.6, 3: 4.9, 4: 4.9, 5: 4.9, 6: 5.2, 7: 5.2, 8: 5.2,
      9: 4.9, 10: 4.9, 11: 4.9, 12: 5.2, 13: 5.2, 14: 5.2,
      15: 4.9, 16: 4.9, 17: 4.9, 18: 5.2, 19: 5.2, 20: 5.2,
      21: 5.0, 22: 5.4,
    }
    for (let c = 2; c <= 22; c++) {
      bulletinWsExceljs.getColumn(c).width = colWidths[c]
    }
    // En-tetes ligne 9 lisibles : police 9, retour a la ligne, centre
    for (let c = 2; c <= 22; c++) {
      const hCell = bulletinWsExceljs.getRow(9).getCell(c)
      if (hCell.value) {
        hCell.font = { ...(hCell.font || {}), size: 9, bold: true }
        hCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false, shrinkToFit: true }
      }
    }
    const headerLabels = ['MAX','1è P','2è P','MAX EX','PTS OBT','MAX','PTS OBT','3è P','4è P','MAX EX','PTS OBT','MAX','PTS OBT','5è P','6è P','MAX EX','PTS OBT','MAX','PTS OBT','MAX','PTS OBT']
    headerLabels.forEach((label, i) => { bulletinWsExceljs.getRow(9).getCell(i + 2).value = label })
    bulletinWsExceljs.getRow(9).height = 18
    bulletinWsExceljs.getRow(10).height = 12
    // Marges : le haut descend un peu (0.35") pour aerer l'en-tete,
    // cotes et bas a 0.15" pour remplir la page en largeur.
    bulletinWsExceljs.pageSetup.margins = {
      left: 0.15, right: 0.15, top: 0.35, bottom: 0.15, header: 0, footer: 0,
    }
    bulletinWsExceljs.pageSetup.fitToPage = true
    bulletinWsExceljs.pageSetup.fitToWidth = 1
    bulletinWsExceljs.pageSetup.fitToHeight = 1
    bulletinWsExceljs.pageSetup.paperSize = 9
    bulletinWsExceljs.pageSetup.orientation = 'portrait'

    // âš  Fixer la hauteur de la ligne 65 (vide entre SIGNATURE et RESULTAT FINAL).
    // Dans le template, row 65 a height=5.25 (trop petit). On la met Ã  15.95 (mÃªme que row 64).
    const row64Height = bulletinWsExceljs.getRow(64).height || 15.95
    bulletinWsExceljs.getRow(65).height = row64Height
    console.log(`[BULLETIN_RENDER] Row 65 height fixÃ©e Ã  ${row64Height} (mÃªme que row 64)`)

    // âš  Augmenter lÃ©gÃ¨rement la hauteur du footer (row 70) pour Ã©quilibrer les proportions.
    const currentFooterHeight = bulletinWsExceljs.getRow(70).height || 90
    bulletinWsExceljs.getRow(70).height = currentFooterHeight + 20
    console.log(`[BULLETIN_RENDER] Row 70 (footer) height: ${currentFooterHeight} â†’ ${currentFooterHeight + 20}`)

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

    // âš  DÃ©finir les hauteurs de lignes APRÃˆS fillBulletinSheetDirectly
    // pour qu'elles ne soient pas Ã©crasÃ©es par le traitement.
    // APPLICATION, CONDUITE, SIGNATURE doivent avoir la MÃŠME hauteur que MAXIMA GENERAUX.
    
    // Trouver dynamiquement les rows MAXIMA, TOTAUX, POURCETAGE, PLACE, APPLICATION, CONDUITE, SIGNATURE, FOOTER
    // âš  IMPORTANT : footerRow = -1 par dÃ©faut (pas de footer si non trouvÃ©)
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
      const upper = aStr.toUpperCase().trim()
      if (upper.includes('MAXIMA')) maximaRow = r
      if (upper === 'TOTAUX') totauxRow = r
      if (upper.includes('POURC')) pourcetageRow = r
      if (upper.includes('PLACE') || upper.includes('RANG')) placeRow = r
      if (upper === 'APPLICATION') applicationRow = r
      if (upper === 'CONDUITE') conduiteRow = r
      if (upper === 'SIGNATURE') signatureRow = r
      if (
        upper.includes('Ã‰LÃˆVE PASSE') ||
        upper.includes('ELEVE PASSE') ||
        upper.includes('CLASSE SUPÃ‰RIEURE') ||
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

    console.log(`[BULLETIN_RENDER] Rows trouvÃ©s: MAXIMA=${maximaRow}, TOTAUX=${totauxRow}, POURC=${pourcetageRow}, PLACE=${placeRow}, APP=${applicationRow}, COND=${conduiteRow}, SIGN=${signatureRow}, FOOTER=${footerRow}`)

    // Hauteur des lignes de donnÃ©es (11 Ã  MAXIMA) â€” 16
    for (let r = 11; r <= maximaRow; r++) {
      bulletinWsExceljs.getRow(r).height = 16
    }
    for (let r = maximaRow + 1; r < applicationRow; r++) {
      bulletinWsExceljs.getRow(r).height = 16
    }
    bulletinWsExceljs.getRow(applicationRow).height = 16
    for (let c = 2; c <= 22; c++) {
      const cell = bulletinWsExceljs.getRow(applicationRow).getCell(c)
      if (cell.value !== null && cell.value !== undefined) cell.value = null
    }
    if (conduiteRow > 0) {
      bulletinWsExceljs.getRow(conduiteRow).height = 16
      for (let c = 2; c <= 22; c++) {
        const cell = bulletinWsExceljs.getRow(conduiteRow).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }
    if (signatureRow > 0) {
      bulletinWsExceljs.getRow(signatureRow).height = 16
      for (let c = 2; c <= 22; c++) {
        const cell = bulletinWsExceljs.getRow(signatureRow).getCell(c)
        if (cell.value !== null && cell.value !== undefined) cell.value = null
      }
    }

    // âš  DÃ©tecter la ligne du pied de page (footer).
    // On cherche d'abord une ligne avec du texte long ("L'Ã©lÃ¨ve", "passe", etc.)
    // APRÃˆS SIGNATURE. Si on la trouve, on l'utilise comme actualFooterRow.
    // Sinon, fallback sur signatureRow + 1.
    let actualFooterRow = -1
    if (signatureRow > 0) {
      // Chercher la ligne du footer (texte long contenant "Ã©lÃ¨ve", "passe", "classe")
      for (let r = signatureRow + 1; r <= Math.min(signatureRow + 10, bulletinWsExceljs.rowCount); r++) {
        const val = bulletinWsExceljs.getRow(r).getCell(1).value
        if (val) {
          let s = ''
          if (typeof val === 'object' && 'result' in val) s = String((val as { result?: unknown }).result ?? '')
          else s = String(val)
          if (s.length > 20 && (s.toLowerCase().includes('Ã©lÃ¨ve') || s.toLowerCase().includes('eleve') ||
              s.toLowerCase().includes('passe') || s.toLowerCase().includes('classe') ||
              s.toLowerCase().includes('bulletin'))) {
            actualFooterRow = r
            break
          }
        }
      }
    }
    // Fallback: si pas trouvÃ©, utiliser signatureRow + 1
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
        "\n- L'Ã©lÃ¨ve passe dans la classe supÃ©rieure (1)\n" +
        "- L'Ã©lÃ¨ve double la classe (1)                                                                                                                                       Fait Ã ...................................., le......./........20......\n\n" +
        "                                                                                                                                                                                                     LE CHEF D'ETABLISSEMENT                                                                                                                                     \n" +
        "                                                                    \n" +
        "                                                                                                                                                                                                           NOM & SIGNATURE\n" +
        "                                                                                                                        SCEAU DE L'ECOLE\n\n" +
        "(1) Biffer la mention inutile\n" +
        "NOTE IMPORTANTE : Le bulletin est sans valeur s'il est raturÃ© ou surchargÃ©"

      const currentValStr =
        typeof footerCell.value === 'string'
          ? footerCell.value
          : footerCell.value && typeof footerCell.value === 'object' && 'richText' in footerCell.value
            ? (footerCell.value as { richText: { text: string }[] }).richText.map((rt) => rt.text).join('')
            : ''

      const isAlreadyValidFooter =
        currentValStr.includes('classe supÃ©rieure') ||
        currentValStr.includes('CHEF D') ||
        currentValStr.includes('NOTE IMPORTANTE')

      if (!isAlreadyValidFooter) {
        footerCell.value = defaultFooterText
      }

      const mergeRange = `A${actualFooterRow}:V${actualFooterRow}`
      try {
        bulletinWsExceljs.unMergeCells(mergeRange)
      } catch {
        // Ignorer si non fusionnÃ©e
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
      // âš  RÃ©duire la hauteur du footer pour aider Ã  tenir sur une seule page.
      // Avant : 150 pts minimum. Maintenant : 90 pts (suffit pour 3 lignes wrappÃ©es).
      targetRow.height = origHeight && origHeight >= 80 ? Math.min(origHeight, 110) : 90

      // Appliquer le quadrillage complet (haut, bas, gauche, droite) sur la zone du bas
      // (de APPLICATION/CONDUITE/SIGNATURE jusqu'Ã  actualFooterRow, colonnes A Ã  V)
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
      // Garantir explicitement la bordure droite sur la derniÃ¨re colonne V (col 22) et la bordure basse sur tout A:V de la ligne du pied de page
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

      // Vider toute ligne rÃ©siduelle situÃ©e APRÃˆS le pied de page (ex: row 60)
      // âš  SAUF le petit tableau RESULTAT FINAL (MOYENNE ECOLE, TENAFEP, TOTAL)
      // qui se trouve aprÃ¨s le pied de page et ne doit pas Ãªtre effacÃ©.
      for (let r = actualFooterRow + 1; r <= bulletinWsExceljs.rowCount; r++) {
        // VÃ©rifier si cette ligne fait partie du petit tableau
        const aVal = bulletinWsExceljs.getRow(r).getCell(1).value
        let aStr = ''
        if (aVal) {
          if (typeof aVal === 'object' && 'result' in aVal) aStr = String((aVal as { result?: unknown }).result ?? '')
          else aStr = String(aVal)
        }
        const upper = aStr.toUpperCase().trim()
        const isPetitTableau = upper.includes('RESULTAT') || upper.includes('MOYENNE') || upper === 'TOTAL' || upper.includes('POINT OBT')
        if (isPetitTableau) {
          console.log(`[BULLETIN_RENDER] PrÃ©servÃ© petit tableau row ${r}: ${aStr.substring(0, 30)}`)
          continue // Ne pas effacer cette ligne
        }
        for (let c = 1; c <= 22; c++) {
          const cell = bulletinWsExceljs.getRow(r).getCell(c)
          if (cell.value !== null && cell.value !== undefined) cell.value = null
        }
        bulletinWsExceljs.getRow(r).height = 16
      }

      // âš  Ã‰tendre la zone d'impression pour inclure le petit tableau s'il existe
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

      console.log(`[BULLETIN_RENDER] Pied de page et bordures appliquÃ©s Ã  row ${actualFooterRow} (plage A${actualFooterRow}:V${actualFooterRow})`)
    }

    console.log(`[BULLETIN_RENDER] Hauteurs dÃ©finies: APPLICATION=${16}, CONDUITE=${16}, SIGNATURE=${16}`)

    // âš  RÃ‰Ã‰CRIRE l'en-tÃªte APRÃˆS fillBulletinSheetDirectly pour garantir
    // que VILLE, COMMUNE, Ã‰COLE, CODE, NOM, DATE DE NAISSANCE, CLASSE, SEXE, NÂ° PERM
    // ne soient pas Ã©crasÃ©s par le nettoyage ou le recalcul des formules.
    // Toutes les Ã©tiquettes en MAJUSCULES.
    // âš  IMPORTANT : RedÃ©finir les variables ici car elles Ã©taient dans un bloc prÃ©cÃ©dent.
    const sAny2 = student as unknown as Record<string, unknown>
    const ville2 = (sAny2.ville as string) || ''
    const commune2 = (sAny2.commune as string) || ''
    const numeroEleve2 = (sAny2.numeroEleve as string) || ''
    const numeroPerm2 = (sAny2.numeroPerm as string) || ''
    const studentNameUpper = `${student.lastName || ''} ${student.firstName || ''}`.trim().toUpperCase()
    
    // I3 = NOM de l'Ã©lÃ¨ve (MAJUSCULES)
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

    // Row 5: Ã‰COLE (gauche) | CLASSE (droite) | SEXE (Q5)
    // âš  Utiliser le nom de l'institution depuis la DB (pas "C.S EXCEL" du template)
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
      eCell.value = `Ã‰COLE : ${institutionName2}`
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
      if (ecoleStr2 && !ecoleStr2.toUpperCase().startsWith('Ã‰COLE') && !ecoleStr2.toUpperCase().startsWith('ECOLE')) {
        const eCell = bulletinWsExceljs.getRow(5).getCell(1)
        eCell.value = `Ã‰COLE : ${ecoleStr2}`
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

    // AnnÃ©e scolaire dans row 7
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
    const updatedR7b = r7val2.replace(/20[â€¦.]+\s*-\s*20[â€¦.]+/g, schoolYearStr2)
      .replace(/20\.{2,}\s*-\s*20\.{2,}/g, schoolYearStr2)
      .replace(/ANNEE SCOLAIRE\s*20[^\d]*-\s*20[^\d]*/g, `ANNEE SCOLAIRE ${schoolYearStr2}`)
    if (updatedR7b !== r7val2) {
      bulletinWsExceljs.getRow(7).getCell(1).value = updatedR7b
    }

    console.log('[BULLETIN_RENDER] En-tÃªte rÃ©Ã©crit APRÃˆS fillBulletinSheetDirectly (VILLE, NOM, etc.)')
  }

  // 12f. Ã‰crire le workbook modifiÃ© en buffer avec ExcelJS.
  //      ExcelJS prÃ©serve les styles, bordures, fusions, largeurs de colonnes
  //      du template original â€” contrairement Ã  SheetJS qui les perd.
  // âš  Fix FINAL: aligner tous les titres de domaine Ã  GAUCHE.
  // Les titres "DOMAINE DES LANGUES", "DOMAINE DES MATHS", etc. sont dans
  // des cellules fusionnÃ©es (A:V) avec alignement CENTER par dÃ©faut du template.
  // On les passe Ã  LEFT pour qu'ils s'affichent au dÃ©but de la ligne.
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

  // âš  Style du petit tableau (RESULTAT FINAL) JUSTE AVANT d'Ã©crire le buffer.
  // - G{resultRow}:V{totalRow}: AUCUNE bordure (cellules vides sans cadre)
  // - E{resultRow}:E{totalRow}: BORDURE EXTÃ‰RIEURE (rectangle thin, noir)
  // âš  La dÃ©tection utilise une boucle TOP-DOWN pour trouver RESULTAT en premier,
  // puis TOTAL en dessous. La boucle bottom-up prÃ©cÃ©dente Ã©chouait car TOTAL
  // (ligne 69) Ã©tait rencontrÃ© avant RESULTAT (ligne 66).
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
      // Une fois RESULTAT trouvÃ©, chercher TOTAL EN DESSOUS
      if (ptResultRow > 0 && r > ptResultRow && upper === 'TOTAL' && ptTotalRow < 0) {
        ptTotalRow = r
      }
    }
    console.log(`[BULLETIN_RENDER] DÃ©tection petit tableau: RESULTAT=${ptResultRow}, TOTAL=${ptTotalRow}`)
    if (ptResultRow > 0 && ptTotalRow > 0 && ptResultRow <= ptTotalRow) {
      const thinBorder = { style: 'thin' as const, color: { argb: 'FF000000' } }

      // âš  ExcelJS bug workaround: les cellules adjacentes (ex: U et V) peuvent
      // partager le mÃªme objet style. Modifier cell.border d'une cellule modifie
      // aussi l'autre. Solution: cloner le style avant de set la border.
      // cell.style = { ...cell.style } crÃ©e une copie superficielle qui casse le sharing.
      const cloneStyle = (cell: ExcelJS.Cell) => {
        if (cell.style) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          cell.style = { ...cell.style } as any
        }
      }

      // âš  DÃ©-fusionner E-F n'est plus nÃ©cessaire. Au contraire, on MERGE E-F.
      // (L'utilisateur veut E66:F66, E67:F67, E68:F68, E69:F69 mergÃ©s et quadrillÃ©s.)

      // Ã‰tape 1: Cloner le style de chaque cellule qu'on va modifier (E, F, G-U, V)
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(5))   // E
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(6))   // F
        for (let c = 7; c <= 21; c++) {                       // G-U
          cloneStyle(bulletinWsExceljs.getRow(r).getCell(c))
        }
        cloneStyle(bulletinWsExceljs.getRow(r).getCell(22))  // V
      }

      // Ã‰tape 2: G-U (cols 7-21): AUCUNE bordure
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
      // Ã‰tape 3: V (col 22): seulement la bordure droite (thin)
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
      // Ã‰tape 4: âš  MERGER E:F pour chaque ligne du petit tableau et appliquer QUADRILLE.
      // L'utilisateur veut: E66:F66, E67:F67, E68:F68, E69:F69 mergÃ©s avec toutes les bordures.
      // Chaque cellule mergÃ©e a: top=thin, bottom=thin, left=thin, right=thin (quadrille).
      for (let r = ptResultRow; r <= ptTotalRow; r++) {
        // Merger E:F
        try {
          bulletinWsExceljs.mergeCells(`E${r}:F${r}`)
        } catch { /* dÃ©jÃ  mergÃ© */ }
        // Appliquer quadrille sur E (master cell du merge)
        const eCell = bulletinWsExceljs.getRow(r).getCell(5)
        eCell.border = {
          top: thinBorder,
          bottom: thinBorder,
          left: thinBorder,
          right: thinBorder,
        }
        // Appliquer quadrille sur F aussi (pour que la bordure droite du rectangle soit tracÃ©e)
        const fCell = bulletinWsExceljs.getRow(r).getCell(6)
        fCell.border = {
          top: thinBorder,
          bottom: thinBorder,
          left: thinBorder,
          right: thinBorder,
        }
      }
      console.log(`[BULLETIN_RENDER] Petit tableau: E${ptResultRow}:F${ptTotalRow} mergÃ©+quadrillÃ© (toutes bordures), G${ptResultRow}:U${ptTotalRow} aucune bordure, V${ptResultRow}:V${ptTotalRow} bordure droite seulement`)
    } else {
      console.log(`[BULLETIN_RENDER] Petit tableau NON dÃ©tectÃ© (RESULTAT=${ptResultRow}, TOTAL=${ptTotalRow}) â€” bordures non appliquÃ©es`)
    }
  }

  console.log('[BULLETIN_RENDER] Writing modified workbook with ExcelJS (preserves styles)...')
  const exceljsBuffer = await exceljsWb.xlsx.writeBuffer({
    filename: 'bulletin.xlsx',
  })

  // âš  Post-traitement du buffer xlsx pour ajouter <pageMargins> et printArea
  // car ExcelJS ne les Ã©crit pas correctement dans le XML (bug connu).
  // On utilise JSZip (dÃ©jÃ  dependency d'ExcelJS) pour modifier le XML directement.
  let postProcessedBuffer = Buffer.from(exceljsBuffer as ArrayBuffer)
  try {
    const JSZip = (await import('jszip')).default
    const zip = await JSZip.loadAsync(postProcessedBuffer)
    // Trouver la feuille BULLETIN (gÃ©nÃ©ralement sheet1.xml)
    let bulletinSheetPath = 'xl/worksheets/sheet1.xml'
    // VÃ©rifier si sheet1.xml existe, sinon chercher le bon
    const sheetFiles = Object.keys(zip.files).filter(p => p.match(/^xl\/worksheets\/sheet\d+\.xml$/))
    if (sheetFiles.length > 0) {
      // Chercher la feuille qui contient "BULLETIN" ou prendre la premiÃ¨re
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
    // 1. âš  Remplacer/Ajouter <pageMargins> avec marges nulles + scale=69 pour remplir A4.
    // Le template a dÃ©jÃ  des marges (left=0.34, top=0.33) et scale=69.
    // On remplace par marges nulles (pour remplir toute la page) et on garde scale=69.
    const sheetFileObj = zip.file(bulletinSheetPath)
    if (!sheetFileObj) throw new Error(`Feuille ${bulletinSheetPath} introuvable dans le xlsx`)
    let sheetXml = await sheetFileObj.async('string')
    let modified = false
    // Remplacer <pageMargins> par marges nulles
    if (sheetXml.includes('<pageMargins')) {
      const newXml = sheetXml.replace(
        /<pageMargins[^/]*\/>/,
        '<pageMargins left="0.15" right="0.15" top="0.35" bottom="0.15" header="0" footer="0"/>'
      )
      if (newXml !== sheetXml) { sheetXml = newXml; modified = true }
    } else {
      // Ajouter <pageMargins> avant <pageSetup>
      sheetXml = sheetXml.replace(
        /<pageSetup/,
        '<pageMargins left="0.15" right="0.15" top="0.35" bottom="0.15" header="0" footer="0"/><pageSetup'
      )
      modified = true
    }
    // ⚠ Ajuster à UNE seule page A4 (largeur ET hauteur).
    // Ne pas combiner scale + fitToPage : Excel ignore l'ajustement si scale reste.
    // Indispensable en 6e, où le petit tableau RESULTAT/TENAFEP allonge la feuille.
    const beforeFit = sheetXml
    // 1) Activer fitToPage dans <sheetPr>
    if (/<pageSetUpPr[^>]*fitToPage=/.test(sheetXml)) {
      sheetXml = sheetXml.replace(/(<pageSetUpPr[^>]*fitToPage=")[^"]*(")/, '$11$2')
    } else if (sheetXml.includes('<pageSetUpPr')) {
      sheetXml = sheetXml.replace(/<pageSetUpPr/, '<pageSetUpPr fitToPage="1"')
    } else if (sheetXml.includes('<sheetPr')) {
      sheetXml = sheetXml.replace(/(<sheetPr[^>]*>)/, '$1<pageSetUpPr fitToPage="1"/>')
    } else {
      sheetXml = sheetXml.replace(/(<worksheet[^>]*>)/, '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>')
    }
    // 2) pageSetup : A4 portrait, 1 page de large x 1 page de haut, sans scale
    sheetXml = sheetXml.replace(/<pageSetup[^>]*\/>/, (tag) => {
      let t = tag.replace(/\s(scale|fitToWidth|fitToHeight|paperSize|orientation)="[^"]*"/g, '')
      return t.replace(/\/>$/, ' paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="1"/>')
    })
    if (sheetXml !== beforeFit) modified = true
    if (modified) {
      zip.file(bulletinSheetPath, sheetXml)
      console.log(`[BULLETIN_RENDER] Post-traitement: marges nulles + fitToPage 1x1 A4 appliqués à ${bulletinSheetPath}`)
    }
    // 2. Ajouter printArea comme definedName dans workbook.xml
    const wbFileObj = zip.file('xl/workbook.xml')
    if (!wbFileObj) throw new Error('xl/workbook.xml introuvable dans le xlsx')
    const wbXml = await wbFileObj.async('string')
    if (!wbXml.includes('_xlnm.Print_Area')) {
      // Dernière ligne réellement remplie (rowCount inclut les lignes vides
      // du template après le pied de page, ce qui déborde sur une 2e page)
      let lastPrintRowForArea = 70
      if (bulletinWsExceljs) {
        lastPrintRowForArea = 1
        for (let r = bulletinWsExceljs.rowCount; r >= 1; r--) {
          let hasValue = false
          for (let c = 1; c <= 22; c++) {
            const v = bulletinWsExceljs.getRow(r).getCell(c).value
            if (v !== null && v !== undefined && String(typeof v === 'object' && 'result' in v ? (v as { result?: unknown }).result ?? '' : v).trim()) { hasValue = true; break }
          }
          if (hasValue) { lastPrintRowForArea = r; break }
        }
      }
      // âš  Utiliser $A$1 (littÃ©ral) â€” ne pas utiliser $1 qui est le groupe capturÃ© par regex
      const printAreaValue = `'BULLETIN'!$A$1:$V$${lastPrintRowForArea}`
      const definedNamesXml = `<definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">${printAreaValue}</definedName></definedNames>`
      // âš  Utiliser une fonction de remplacement au lieu d'une string pour Ã©viter
      // que $1 dans printAreaValue soit interprÃ©tÃ© comme le groupe capturÃ©.
      const newWbXml = wbXml.replace(/(<\/sheets>)/, (match) => match + definedNamesXml)
      if (newWbXml !== wbXml) {
        zip.file('xl/workbook.xml', newWbXml)
        console.log(`[BULLETIN_RENDER] Post-traitement: printArea '${printAreaValue}' ajoutÃ© Ã  workbook.xml`)
      }
    }
    postProcessedBuffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    console.log('[BULLETIN_RENDER] Post-traitement XML terminÃ© (pageMargins + printArea)')
  } catch (e) {
    console.log('[BULLETIN_RENDER] Post-traitement XML Ã©chouÃ©:', e instanceof Error ? e.message : e)
  }

  const outBuffer = await addFullCalcOnLoad(postProcessedBuffer)
  console.log('[BULLETIN_RENDER] addFullCalcOnLoad appliquÃ© au buffer de sortie')
  console.log('[BULLETIN_RENDER] Taille du buffer final:', outBuffer.length, 'octets (template original:', xlsxBuffer.length, 'octets)')

  // âš  Extraire TOTAUX et MAXIMA directement depuis la feuille BULLETIN rendue.
  // On lit le TOTAUX col V (22) et le MAXIMA col U (21) APRÃˆS que
  // fillBulletinSheetDirectly a calculÃ© les totaux â€” ce sont les MÃŠMES valeurs
  // que celles affichÃ©es dans le bulletin visualisÃ©/exportÃ©.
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
      const upper = aStr.toUpperCase().trim()
      if (upper === 'TOTAUX' || (upper.includes('TOTAUX') && !upper.includes('MAXIMA'))) {
        totauxRowNum = r
      }
      if (upper.includes('MAXIMA') && (upper.includes('GENERAL') || upper.includes('GENERAUX'))) {
        maximaRowNum = r
        break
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

