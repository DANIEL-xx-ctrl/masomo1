// ============================================================================
// Insertion de la matière « LECT. - ECRITURE EN LANGUES FRANCAIS » (primaire)
// dans la base de données (Neon ou autre PostgreSQL).
// ----------------------------------------------------------------------------
// Usage :
//   1. Vérifiez que le fichier .env du projet contient la bonne DATABASE_URL
//      (celle de votre base Neon).
//   2. Lancez :  node scripts/insert-lect-ecriture-francais.mjs
//
// Barème inséré (identique à « LECT. - ECRITURE EN LANGUES CONGOLAISES ») :
//   maxTJ = 20 (max par période)     → MAXIMA GENERAL (col B) = 310
//   maxEX = 40 (max par examen)
//   maxTRIM = 80 (max par trimestre)
//   maxAnnuel = 240 (max annuel)
//
// Idempotent : peut être exécuté plusieurs fois sans risque.
// ============================================================================

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ---- 1. Lire DATABASE_URL depuis le .env du projet ----
const envPath = path.join(__dirname, '..', '.env')
let databaseUrl = process.env.DATABASE_URL
if (!databaseUrl && fs.existsSync(envPath)) {
  const env = fs.readFileSync(envPath, 'utf8')
  const m = env.match(/^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m)
  if (m) databaseUrl = m[1].trim()
}
if (!databaseUrl) {
  console.error('❌ DATABASE_URL introuvable. Définissez-la dans .env ou en variable d\'environnement.')
  process.exit(1)
}

// ---- 2. Charger pg ----
let Client
try {
  ;({ Client } = await import('pg'))
} catch {
  console.error('❌ Module pg introuvable. Lancez d\'abord : npm install')
  process.exit(1)
}

// ---- 3. Le SQL (idempotent) ----
const sql = fs.readFileSync(path.join(__dirname, 'sql', 'insert-lect-ecriture-francais.sql'), 'utf8')

// ---- 4. Exécution ----
const isNeon = /neon\.tech/i.test(databaseUrl)
const client = new Client({
  connectionString: databaseUrl,
  ssl: isNeon ? { rejectUnauthorized: false } : undefined,
})

try {
  await client.connect()
  console.log(`✔ Connecté à la base${isNeon ? ' Neon' : ''}`)

  const results = await client.query(sql)
  const last = results[results.length - 1]
  console.log('\n=== Matières ECRITURE après insertion ===')
  for (const row of last.rows) {
    console.log(
      `  • ${row.name} | code=${row.code} | maxTJ=${row.maxTJ} maxEX=${row.maxEX} maxTRIM=${row.maxTRIM} maxAnnuel=${row.maxAnnuel} | ${row.degree || '-'} / ${row.level || '-'}`
    )
  }

  const check = await client.query('SELECT COUNT(*)::int AS n FROM "Subject" WHERE "name" = $1', [
    'LECT. - ECRITURE EN LANGUES FRANCAIS',
  ])
  if (check.rows[0].n > 0) {
    console.log(`\n✅ La matière « LECT. - ECRITURE EN LANGUES FRANCAIS » existe (maxTJ=20).`)
    console.log('   Les bulletins 5e/6e primaire afficheront MAXIMA GENERAL = 310.')
  } else {
    console.log('\n⚠ La matière est encore absente — vérifiez les erreurs ci-dessus.')
    process.exit(1)
  }
} catch (e) {
  console.error('❌ Erreur :', e.message)
  process.exit(1)
} finally {
  try { await client.end() } catch {}
}

