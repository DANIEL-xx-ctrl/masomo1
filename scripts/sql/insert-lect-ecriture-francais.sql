-- ============================================================================
-- Insertion de la matière « LECT. - ECRITURE EN LANGUES FRANCAIS » (primaire)
-- ----------------------------------------------------------------------------
-- Contexte : dans les templates de bulletin 5e/6e primaire, ce cours existe
-- mais sa ligne est VIDE (aucun maxima) alors que sa bannière contient une
-- valeur parasite (ex: 164.2). Résultat : le MAXIMA GENERAL s'affichait
-- 454.2 au lieu de 310.
--
-- Ce script insère la matière avec son barème :
--   maxTJ = 20 (max par période)   →  MAXIMA GENERAL (col B) = 310
--   maxEX = 40 (max par examen)
--   maxTRIM = 80 (max par trimestre)
--   maxAnnuel = 240 (max annuel)
--
-- Idempotent : peut être exécuté plusieurs fois sans risque.
-- ============================================================================

-- 1. Si la matière existe déjà (par le nom), mettre à jour son barème
UPDATE "Subject"
SET "maxTJ" = 20,
    "maxEX" = 40,
    "maxTRIM" = 80,
    "maxAnnuel" = 240,
    "level" = 'primaire',
    "updatedAt" = NOW()
WHERE "name" = 'LECT. - ECRITURE EN LANGUES FRANCAIS';

-- 2. Sinon, l'insérer
INSERT INTO "Subject" (
  "id", "name", "code", "coefficient",
  "maxTJ", "maxEX", "maxTRIM", "maxAnnuel",
  "title", "subtitle", "domain", "degree", "level",
  "createdAt", "updatedAt"
)
SELECT
  'subj_lect_ecrit_fr_primaire',
  'LECT. - ECRITURE EN LANGUES FRANCAIS',
  'LECT-ECRIT-FR',
  1,
  20, 40, 80, 240,
  'DOMAINE DES LANGUES', 'FRANCAIS', 'DOMAINE DES LANGUES', 'terminal', 'primaire',
  NOW(), NOW()
WHERE NOT EXISTS (
  SELECT 1 FROM "Subject" WHERE "name" = 'LECT. - ECRITURE EN LANGUES FRANCAIS'
);

-- Vérification
SELECT "name", "code", "maxTJ", "maxEX", "maxTRIM", "maxAnnuel", "degree", "level"
FROM "Subject"
WHERE "name" LIKE '%ECRITURE%';

