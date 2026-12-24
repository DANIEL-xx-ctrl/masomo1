'use client'

/**
 * BulletinTemplatesSection — Gestion des modèles de bulletins
 *
 * PERMISSIONS :
 *   - Super Admin (super_admin) : upload, modification, suppression,
 *     export et prévisualisation des modèles (1ère à 6ème primaire, etc.)
 *   - Admin d'établissement (admin) : visualisation et export uniquement
 *     (bandeau « Mode visualisation », aucun bouton d'upload/modification).
 *
 * Affichée à DEUX endroits :
 *   1. Super Admin > onglet Institutions > institution ouverte > sous-onglet
 *      « Bulletins » — gestion complète par le Super Administrateur
 *      (prop `institutionId` = institution ouverte).
 *   2. Paramètres > onglet Institution (après InstitutionTypeSection) —
 *      lecture seule pour les admins d'établissement.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import {
  FileSpreadsheet,
  Upload,
  Eye,
  Pencil,
  Trash2,
  Download,
  FileText,
  FileType2,
  Loader2,
  AlertCircle,
  Plus,
  X,
  Save,
  GraduationCap,
  Layers,
  Calendar,
  Hash,
  School,
  BookOpen,
  ShieldCheck,
  History,
} from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useAppStore } from '@/lib/store'
import { canManageBulletinTemplates } from '@/lib/bulletin-permissions'
import { toast } from 'sonner'

// ---- Types (mirroir du parser backend) ----
interface BulletinHeader {
  pays: string
  ville: string
  commune: string
  ecole: string
  code: string
  eleveNom: string
  eleveId: string
  eleveDateNaiss: string
  eleveClasse: string
  elevePerm: string
  titre: string
}

interface BulletinCourse {
  nom: string
  maxPer: number | string
  p1: number | string
  p2: number | string
  maxEX1: number | string
  ptsObt1: number | string
  maxTrim1: number | string
  trim1Pts: number | string
  p3?: number | string
  p4?: number | string
  maxEX2?: number | string
  ptsObt2?: number | string
  maxTrim2?: number | string
  trim2Pts?: number | string
  p5?: number | string
  p6?: number | string
  maxEX3?: number | string
  ptsObt3?: number | string
  maxTrim3?: number | string
  trim3Pts?: number | string
}

interface BulletinDomain {
  nom: string
  sousDomaines: {
    nom: string
    courses: BulletinCourse[]
    sousTotal?: BulletinCourse | null
  }[]
  sousTotal?: BulletinCourse | null
}

interface BulletinStructure {
  header: BulletinHeader
  trimestres: string[]
  domaines: BulletinDomain[]
  maxima: { row: BulletinCourse } | null
  meta: {
    fileName: string
    level: number
    levelLabel: string
    detectedAt: string
    trimesterCount: 2 | 3
  }
}

interface BulletinTemplate {
  id: string
  name: string
  level: number
  fileName?: string | null
  mediaFileId?: string | null
  structure?: BulletinStructure | null
  /** "original" = modèle officiel restauré · "upload" = uploadé par le Super Admin */
  source?: string | null
  createdAt: string
  updatedAt: string
}

interface BulletinTemplatesSectionProps {
  currentUser: ReturnType<typeof useAppStore.getState>['currentUser']
  /** Institution cible (Super Admin : institution ouverte). Si omis → institution
   *  active du store (super_admin) ou institution de l'utilisateur (admin). */
  institutionId?: string
}

// ---- Composant principal ----
export function BulletinTemplatesSection({ currentUser, institutionId }: BulletinTemplatesSectionProps) {
  const addToast = useAppStore((s) => s.addToast)
  const activeInstitutionId = useAppStore((s) => s.activeInstitutionId)
  const [templates, setTemplates] = useState<BulletinTemplate[]>([])
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [previewTemplate, setPreviewTemplate] = useState<BulletinTemplate | null>(null)
  const [editTemplate, setEditTemplate] = useState<BulletinTemplate | null>(null)
  const [deleteTemplate, setDeleteTemplate] = useState<BulletinTemplate | null>(null)
  const [exporting, setExporting] = useState<string | null>(null)
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const isAdmin = currentUser?.role === 'admin' || currentUser?.role === 'super_admin'

  // ──────────────────────────────────────────────────────────
  // PERMISSION : seul le Super Administrateur peut uploader, modifier
  // ou supprimer un modèle de bulletin. Les administrateurs
  // d'établissement (admin) peuvent uniquement visualiser et exporter.
  // ──────────────────────────────────────────────────────────
  const canManage = canManageBulletinTemplates(currentUser?.role)

  // Effective institution: priorité à la prop institutionId (Super Admin :
  // institution ouverte) ; sinon pour super_admin, activeInstitutionId du store ;
  // pour admin, son propre institutionId.
  const effectiveInstitutionId =
    institutionId ||
    (currentUser?.role === 'super_admin'
      ? activeInstitutionId
      : currentUser?.institutionId || '')

  const buildHeaders = () => ({
    'x-user-role': currentUser?.role || '',
    'x-user-id': currentUser?.id || '',
    'x-institution-id': effectiveInstitutionId || '',
  })

  const fetchTemplates = useCallback(async () => {
    try {
      setLoading(true)
      const res = await fetch('/api/settings/bulletin-templates', {
        headers: buildHeaders(),
      })
      if (res.ok) {
        const data = await res.json()
        setTemplates(data.templates || [])
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false)
    }
  }, [currentUser, effectiveInstitutionId])

  useEffect(() => {
    fetchTemplates()
  }, [fetchTemplates])

  const handleUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    setUploading(true)
    let successCount = 0
    let errorCount = 0

    for (const file of Array.from(files)) {
      try {
        const formData = new FormData()
        formData.append('file', file)
        const res = await fetch('/api/settings/bulletin-templates', {
          method: 'POST',
          body: formData,
          headers: buildHeaders(),
        })
        if (res.ok) {
          const data = await res.json()
          toast.success('Modèle uploadé', { description: data.message || `${file.name} ajouté` })
          successCount++
        } else {
          const err = await res.json()
          toast.error('Échec upload', { description: err.error || file.name })
          errorCount++
        }
      } catch (e) {
        toast.error('Échec upload', { description: file.name })
        errorCount++
      }
    }

    if (successCount > 0) {
      await fetchTemplates()
    }
    setUploading(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  const handleDelete = async (t: BulletinTemplate) => {
    try {
      const res = await fetch(`/api/settings/bulletin-templates/${t.id}`, {
        method: 'DELETE',
        headers: buildHeaders(),
      })
      if (res.ok) {
        toast.success('Modèle supprimé', { description: t.name })
        setTemplates((prev) => prev.filter((x) => x.id !== t.id))
        setDeleteTemplate(null)
      } else {
        const err = await res.json()
        toast.error('Erreur', { description: err.error || 'Suppression impossible' })
      }
    } catch {
      toast.error('Erreur', { description: 'Suppression impossible' })
    }
  }

  const handleExport = async (t: BulletinTemplate, format: 'xlsx' | 'pdf' | 'word') => {
    setExporting(`${t.id}-${format}`)
    try {
      const res = await fetch(
        `/api/settings/bulletin-templates/${t.id}/export?format=${format}`,
        {
          headers: buildHeaders(),
        }
      )
      if (!res.ok) {
        const err = await res.json()
        toast.error('Export échoué', { description: err.error || 'Erreur' })
        return
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const ext = format === 'xlsx' ? 'xlsx' : format === 'pdf' ? 'pdf' : 'docx'
      a.download = `${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.${ext}`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success('Export réussi', { description: `${t.name}.${ext}` })
    } catch (e) {
      toast.error('Export échoué', { description: 'Erreur réseau' })
    } finally {
      setExporting(null)
    }
  }

  const handleRestoreOriginals = async () => {
    setRestoring(true)
    try {
      const res = await fetch('/api/settings/bulletin-templates/restore-originals', {
        method: 'POST',
        headers: { ...buildHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(effectiveInstitutionId ? { institutionId: effectiveInstitutionId } : {}),
      })
      if (res.ok) {
        const data = await res.json()
        toast.success('Modèles originaux restaurés', {
          description: data.message || '1ère à 6ème primaire disponibles à côté des modèles uploadés.',
        })
        setRestoreDialogOpen(false)
        await fetchTemplates()
      } else {
        const err = await res.json()
        toast.error('Restauration impossible', { description: err.error || 'Erreur' })
      }
    } catch {
      toast.error('Restauration impossible', { description: 'Erreur réseau' })
    } finally {
      setRestoring(false)
    }
  }

  if (!isAdmin) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">
          <AlertCircle className="w-10 h-10 mx-auto mb-3 opacity-50" />
          Seul un administrateur peut gérer les modèles de bulletins.
        </CardContent>
      </Card>
    )
  }

  return (
    <>
      <Card className="border-amber-300 dark:border-amber-700 shadow-lg shadow-amber-500/5">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-base">
                <div className="p-2 rounded-lg bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                  <FileSpreadsheet className="w-4 h-4" />
                </div>
                Modèles de Bulletins
              </CardTitle>
              <CardDescription>
                {canManage
                  ? 'Uploadez vos fichiers .xlsx (ex: BULLETINSENTETES.xlsx), modifiez et exportez les modèles. Vous pouvez aussi restaurer à tout moment les 6 modèles originaux (1ère à 6ème primaire) : ils coexistent avec vos uploadés et sont utilisés en priorité pour le rendu des bulletins.'
                  : 'Visualisez et exportez les modèles de bulletins (originaux et uploadés par le Super Administrateur). L\'upload, la modification et la suppression sont réservés au Super Administrateur.'}
              </CardDescription>
            </div>
            {canManage && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRestoreDialogOpen(true)}
                disabled={restoring}
                className="shrink-0 border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                title="Rétablir les 6 modèles officiels (1ère à 6ème primaire) sans supprimer les modèles uploadés"
              >
                {restoring ? (
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                ) : (
                  <History className="w-4 h-4 mr-1.5" />
                )}
                Restaurer les modèles originaux
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Bandeau d'information pour les admins (lecture seule) */}
          {!canManage && (
            <div className="rounded-md bg-blue-50 dark:bg-blue-950 border border-blue-200 dark:border-blue-900 p-3 text-sm text-blue-800 dark:text-blue-200 flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <div>
                <p className="font-semibold">Mode visualisation</p>
                <p className="text-xs mt-0.5">
                  Vous pouvez consulter et exporter les modèles de bulletins. L'upload, la modification et la suppression sont réservés au Super Administrateur.
                </p>
              </div>
            </div>
          )}

          {/* Upload zone — super_admin uniquement */}
          {canManage && (
            <div
              className="border-2 border-dashed border-amber-300 dark:border-amber-700 rounded-lg p-6 text-center hover:bg-amber-50 dark:hover:bg-amber-900/10 transition cursor-pointer"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onDrop={(e) => {
                e.preventDefault()
                e.stopPropagation()
                handleUpload(e.dataTransfer.files)
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx"
                multiple
                className="hidden"
                onChange={(e) => handleUpload(e.target.files)}
              />
              {uploading ? (
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="w-8 h-8 animate-spin text-amber-600" />
                  <p className="text-sm font-medium text-amber-700 dark:text-amber-300">
                    Upload en cours…
                  </p>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <div className="p-3 rounded-full bg-amber-100 dark:bg-amber-900/40">
                    <Upload className="w-6 h-6 text-amber-700 dark:text-amber-300" />
                  </div>
                  <p className="text-sm font-medium">
                    Glissez-déposez vos fichiers Excel ici, ou cliquez pour parcourir
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Formats acceptés: <code>.xlsx</code> · Multiple files autorisé · Max 4 Mo/fichier
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Templates list */}
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-6 h-6 animate-spin text-amber-600" />
            </div>
          ) : templates.length === 0 ? (
            <div className="text-center py-8 text-sm text-muted-foreground">
              <Layers className="w-10 h-10 mx-auto mb-2 opacity-40" />
              Aucun modèle de bulletin pour le moment.
              <br />
              {canManage
                ? 'Uploadez vos fichiers Excel ci-dessus, ou restaurez les modèles originaux (1ère à 6ème primaire).'
                : 'Aucun modèle n\'a encore été publié par le Super Administrateur.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {templates.map((t) => (
                <BulletinTemplateCard
                  key={t.id}
                  template={t}
                  canManage={canManage}
                  onView={() => setPreviewTemplate(t)}
                  onEdit={() => setEditTemplate(t)}
                  onDelete={() => setDeleteTemplate(t)}
                  onExport={(fmt) => handleExport(t, fmt)}
                  exporting={exporting === `${t.id}-xlsx` || exporting === `${t.id}-pdf` || exporting === `${t.id}-word`}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Preview dialog */}
      {previewTemplate && (
        <BulletinPreviewDialog
          template={previewTemplate}
          onClose={() => setPreviewTemplate(null)}
          onExport={(fmt) => handleExport(previewTemplate, fmt)}
        />
      )}

      {/* Edit dialog */}
      {editTemplate && (
        <BulletinEditDialog
          template={editTemplate}
          currentUser={currentUser}
          institutionId={institutionId}
          onClose={() => setEditTemplate(null)}
          onSaved={() => {
            setEditTemplate(null)
            fetchTemplates()
          }}
        />
      )}

      {/* Delete confirm */}
      <AlertDialog open={!!deleteTemplate} onOpenChange={(o) => !o && setDeleteTemplate(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Supprimer ce modèle ?</AlertDialogTitle>
            <AlertDialogDescription>
              Êtes-vous sûr de vouloir supprimer le modèle « {deleteTemplate?.name} »
              {deleteTemplate?.source === 'original' ? ' (modèle original)' : ''} ?
              Cette action est irréversible et supprimera également le fichier Excel associé.
              {deleteTemplate?.source === 'original'
                ? ' Vous pourrez le remettre à tout moment avec le bouton « Restaurer les modèles originaux ».'
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Annuler</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTemplate && handleDelete(deleteTemplate)}
              className="bg-red-600 hover:bg-red-700 text-white"
            >
              Supprimer
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Restore originals confirm */}
      <AlertDialog open={restoreDialogOpen} onOpenChange={setRestoreDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restaurer les modèles originaux ?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="text-sm space-y-2">
                <p>
                  Les 6 modèles officiels de l'école primaire (1ère à 6ème PRIMAIRE — formulaires
                  Degré Élémentaire, Degré Moyen et Degré Terminal) vont être rétablis pour
                  cette institution.
                </p>
                <p className="font-medium text-emerald-700 dark:text-emerald-400">
                  Vos modèles uploadés (ex: BULLETINSENTETES.xlsx) sont conservés intacts :
                  les deux familles coexistent, et les modèles originaux sont utilisés en
                  priorité pour le rendu des bulletins.
                </p>
                <p className="text-muted-foreground">
                  Aucune donnée de classe, d'élève ou de notes n'est modifiée.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>Annuler</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleRestoreOriginals}
              disabled={restoring}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {restoring ? (
                <>
                  <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> Restauration…
                </>
              ) : (
                'Restaurer'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

// ============================================================================
// Carte d'un modèle de bulletin
// ============================================================================

interface BulletinTemplateCardProps {
  template: BulletinTemplate
  canManage: boolean
  onView: () => void
  onEdit: () => void
  onDelete: () => void
  onExport: (format: 'xlsx' | 'pdf' | 'word') => void
  exporting: boolean
}

function BulletinTemplateCard({
  template,
  canManage,
  onView,
  onEdit,
  onDelete,
  onExport,
  exporting,
}: BulletinTemplateCardProps) {
  const struct = template.structure
  const domainCount = struct?.domaines?.length || 0
  const courseCount =
    struct?.domaines?.reduce(
      (acc, d) => acc + d.sousDomaines.reduce((a, sd) => a + sd.courses.length, 0),
      0
    ) || 0
  const trimesterCount = struct?.meta?.trimesterCount || 2

  return (
    <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-white dark:bg-slate-900 overflow-hidden shadow-sm hover:shadow-md transition">
      {/* Header */}
      <div className={`px-4 py-3 text-white ${template.source === 'original' ? 'bg-gradient-to-br from-emerald-500 to-teal-600' : 'bg-gradient-to-br from-amber-500 to-orange-600'}`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded bg-white/20">
              <GraduationCap className="w-4 h-4" />
            </div>
            <div>
              <p className="text-xs opacity-80">Niveau {template.level}</p>
              <p className="font-semibold text-sm">{template.name}</p>
            </div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <Badge className="bg-white/20 text-white border-0 hover:bg-white/30">
              {trimesterCount} trim.
            </Badge>
            <Badge
              className={
                template.source === 'original'
                  ? 'bg-white/90 text-emerald-700 border-0 hover:bg-white'
                  : 'bg-white/20 text-white border-0 hover:bg-white/30'
              }
              title={
                template.source === 'original'
                  ? 'Modèle officiel — utilisé en priorité pour le rendu des bulletins'
                  : 'Modèle uploadé par le Super Administrateur'
              }
            >
              {template.source === 'original' ? 'Original' : 'Uploadé'}
            </Badge>
          </div>
        </div>
        {template.source === 'original' && (
          <p className="text-[10px] leading-tight opacity-90 mt-1">
            Modèle officiel — utilisé pour le rendu des bulletins
          </p>
        )}
      </div>

      {/* Body */}
      <div className="p-4 space-y-3">
        <div className="space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5" /> Domaines
            </span>
            <span className="font-semibold">{domainCount}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5" /> Matières
            </span>
            <span className="font-semibold">{courseCount}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5" /> Trimestres
            </span>
            <span className="font-semibold">{trimesterCount}</span>
          </div>
          {template.fileName && (
            <div className="flex items-center gap-1.5 pt-1 text-muted-foreground truncate">
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span className="truncate text-xs" title={template.fileName}>
                {template.fileName}
              </span>
            </div>
          )}
        </div>

        <Separator />

        {/* Actions */}
        <div className="flex flex-col gap-2">
          <div className={`grid gap-2 ${canManage ? 'grid-cols-2' : 'grid-cols-1'}`}>
            <Button
              size="sm"
              variant="outline"
              onClick={onView}
              className="text-xs h-8"
            >
              <Eye className="w-3.5 h-3.5 mr-1" />
              Voir
            </Button>
            {canManage && (
              <Button
                size="sm"
                variant="outline"
                onClick={onEdit}
                className="text-xs h-8"
              >
                <Pencil className="w-3.5 h-3.5 mr-1" />
                Modifier
              </Button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onExport('xlsx')}
              disabled={exporting}
              className="text-xs h-8 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20"
              title="Exporter en Excel"
            >
              {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileSpreadsheet className="w-3.5 h-3.5" />}
              <span className="ml-1">XLSX</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onExport('pdf')}
              disabled={exporting}
              className="text-xs h-8 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20"
              title="Exporter en PDF"
            >
              {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
              <span className="ml-1">PDF</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onExport('word')}
              disabled={exporting}
              className="text-xs h-8 text-blue-700 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20"
              title="Exporter en Word"
            >
              {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileType2 className="w-3.5 h-3.5" />}
              <span className="ml-1">DOCX</span>
            </Button>
          </div>
          {canManage && (
            <Button
              size="sm"
              variant="ghost"
              onClick={onDelete}
              className="text-xs h-8 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20"
            >
              <Trash2 className="w-3.5 h-3.5 mr-1" />
              Supprimer
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

// ============================================================================
// Dialogue de visualisation du bulletin
// ============================================================================

interface BulletinPreviewDialogProps {
  template: BulletinTemplate
  onClose: () => void
  onExport: (format: 'xlsx' | 'pdf' | 'word') => void
}

function BulletinPreviewDialog({ template, onClose, onExport }: BulletinPreviewDialogProps) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const structure = template.structure

  useEffect(() => {
    let cancelled = false
    let url: string | null = null
    ;(async () => {
      try {
        setLoading(true)
        // Fetch the faithful HTML render of the original Excel file
        const res = await fetch(
          `/api/settings/bulletin-templates/${template.id}/preview?format=full`,
          {
            headers: { 'x-user-role': 'super_admin' },
          }
        )
        if (res.ok) {
          const html = await res.text()
          if (!cancelled) {
            // Create a blob URL for the iframe
            const blob = new Blob([html], { type: 'text/html' })
            url = URL.createObjectURL(blob)
            setPreviewUrl(url)
          }
        }
      } catch {
        /* ignore */
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [template.id])

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-7xl w-[95vw] max-h-[92vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-amber-600" />
            Bulletin — {template.name}
          </DialogTitle>
          <DialogDescription>
            Niveau {template.level} · {structure?.meta?.trimesterCount || 2} trimestres ·
            Aperçu fidèle au fichier Excel original
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto border rounded-md bg-white">
          {loading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 className="w-8 h-8 animate-spin text-amber-600" />
              <span className="ml-3 text-sm text-muted-foreground">
                Génération de l&apos;aperçu fidèle…
              </span>
            </div>
          ) : previewUrl ? (
            <iframe
              src={previewUrl}
              className="w-full h-full min-h-[70vh]"
              title={`Bulletin ${template.name}`}
              style={{ border: 'none' }}
            />
          ) : (
            <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
              Aperçu non disponible
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-3 border-t">
          <Button variant="outline" size="sm" onClick={() => onExport('xlsx')}>
            <FileSpreadsheet className="w-4 h-4 mr-1.5" /> Excel
          </Button>
          <Button variant="outline" size="sm" onClick={() => onExport('pdf')}>
            <FileText className="w-4 h-4 mr-1.5" /> PDF
          </Button>
          <Button variant="outline" size="sm" onClick={() => onExport('word')}>
            <FileType2 className="w-4 h-4 mr-1.5" /> Word
          </Button>
          <Button size="sm" onClick={onClose}>
            Fermer
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ============================================================================
// Aperçu HTML structuré du bulletin
// ============================================================================

function BulletinHTMLPreview({ structure }: { structure: BulletinStructure }) {
  const t = structure.trimestres
  const trimesterCount = structure.meta.trimesterCount

  return (
    <div className="space-y-4">
      {/* En-tête institution */}
      <div className="rounded-lg border-2 border-slate-800 dark:border-slate-200 overflow-hidden">
        <div className="bg-slate-800 dark:bg-slate-900 text-white text-center py-2 text-sm font-bold">
          {structure.header.pays || 'REPUBLIQUE DEMOCRATIQUE DU CONGO'}
        </div>
        <div className="bg-amber-100 dark:bg-amber-900/30 text-center py-1 text-xs font-semibold">
          N° ID
        </div>
        <div className="grid grid-cols-2 gap-2 p-3 text-xs">
          <div className="space-y-1">
            <div><span className="font-semibold">Ville:</span> {structure.header.ville}</div>
            <div><span className="font-semibold">Commune:</span> {structure.header.commune}</div>
            <div><span className="font-semibold">École:</span> {structure.header.ecole}</div>
            <div><span className="font-semibold">Code:</span> {structure.header.code}</div>
          </div>
          <div className="space-y-1">
            <div><span className="font-semibold">Élève:</span> {structure.header.eleveNom}</div>
            <div><span className="font-semibold">N° ID:</span> {structure.header.eleveId}</div>
            <div><span className="font-semibold">Naissance:</span> {structure.header.eleveDateNaiss}</div>
            <div><span className="font-semibold">Classe:</span> {structure.header.eleveClasse} · N° {structure.header.elevePerm}</div>
          </div>
        </div>
      </div>

      {/* Tableau de notes */}
      <div className="overflow-x-auto">
        <table className="w-full text-[10px] border-collapse">
          <thead>
            <tr>
              <th rowSpan={2} className="border border-slate-700 bg-slate-800 text-white px-2 py-1 text-left sticky left-0 z-10">
                BRANCHES
              </th>
              {t.map((trim, idx) => (
                <th
                  key={idx}
                  colSpan={7}
                  className="border border-slate-700 bg-slate-800 text-white px-2 py-1 text-center"
                >
                  {trim}
                </th>
              ))}
            </tr>
            <tr>
              {t.map((_, idx) => (
                <FragmentRow key={idx} />
              ))}
            </tr>
          </thead>
          <tbody>
            {structure.domaines.map((dom, di) => (
              <DomainRow key={di} dom={dom} trimesterCount={trimesterCount} />
            ))}
            {structure.maxima && (
              <tr className="bg-amber-500 text-white font-bold">
                <td className="border border-slate-700 px-2 py-1">MAXIMA GENERAUX</td>
                <CourseCells course={structure.maxima.row} trimesterCount={trimesterCount} />
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function FragmentRow() {
  return (
    <>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">MAX</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">1P</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">2P</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">EX</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">PTS</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">TRIM</th>
      <th className="border border-slate-700 bg-slate-700 text-white px-1 py-1">PTS</th>
    </>
  )
}

function DomainRow({ dom, trimesterCount }: { dom: BulletinDomain; trimesterCount: number }) {
  const colCount = 1 + trimesterCount * 7
  return (
    <>
      <tr>
        <td
          colSpan={colCount}
          className="border border-slate-700 bg-slate-600 text-white px-2 py-1 font-bold text-xs"
        >
          {dom.nom}
        </td>
      </tr>
      {dom.sousDomaines.map((sd, sdi) => (
        <SousDomainRows key={sdi} sd={sd} trimesterCount={trimesterCount} />
      ))}
      {dom.sousTotal && (
        <tr className="bg-slate-200 dark:bg-slate-700 font-semibold">
          <td className="border border-slate-700 px-2 py-1">SOUS-TOTAL — {dom.sousTotal.nom}</td>
          <CourseCells course={dom.sousTotal} trimesterCount={trimesterCount} />
        </tr>
      )}
    </>
  )
}

function SousDomainRows({
  sd,
  trimesterCount,
}: {
  sd: BulletinDomain['sousDomaines'][number]
  trimesterCount: number
}) {
  const colCount = 1 + trimesterCount * 7
  return (
    <>
      {sd.nom && (
        <tr>
          <td
            colSpan={colCount}
            className="border border-slate-700 bg-blue-100 dark:bg-blue-900/40 px-2 py-0.5 font-semibold text-xs"
          >
            {sd.nom}
          </td>
        </tr>
      )}
      {sd.courses.map((c, ci) => (
        <tr key={ci} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
          <td className="border border-slate-700 px-2 py-1">{c.nom}</td>
          <CourseCells course={c} trimesterCount={trimesterCount} />
        </tr>
      ))}
      {sd.sousTotal && (
        <tr className="bg-slate-200 dark:bg-slate-700 font-semibold">
          <td className="border border-slate-700 px-2 py-1">SOUS-TOTAL — {sd.sousTotal.nom}</td>
          <CourseCells course={sd.sousTotal} trimesterCount={trimesterCount} />
        </tr>
      )}
    </>
  )
}

function CourseCells({
  course,
  trimesterCount,
}: {
  course: BulletinCourse
  trimesterCount: number
}) {
  const cell = (v: number | string | undefined) => (
    <td className="border border-slate-700 px-1 py-1 text-center">{v ?? ''}</td>
  )
  return (
    <>
      {cell(course.maxPer)}
      {cell(course.p1)}
      {cell(course.p2)}
      {cell(course.maxEX1)}
      {cell(course.ptsObt1)}
      {cell(course.maxTrim1)}
      {cell(course.trim1Pts)}
      {trimesterCount >= 2 && (
        <>
          {cell(course.p3)}
          {cell(course.p4)}
          {cell(course.maxEX2)}
          {cell(course.ptsObt2)}
          {cell(course.maxTrim2)}
          {cell(course.trim2Pts)}
        </>
      )}
      {trimesterCount >= 3 && (
        <>
          {cell(course.p5)}
          {cell(course.p6)}
          {cell(course.maxEX3)}
          {cell(course.ptsObt3)}
          {cell(course.maxTrim3)}
          {cell(course.trim3Pts)}
        </>
      )}
    </>
  )
}

// ============================================================================
// Dialogue de modification
// ============================================================================

interface BulletinEditDialogProps {
  template: BulletinTemplate
  currentUser: ReturnType<typeof useAppStore.getState>['currentUser']
  institutionId?: string
  onClose: () => void
  onSaved: () => void
}

function BulletinEditDialog({ template, currentUser, institutionId, onClose, onSaved }: BulletinEditDialogProps) {
  const [name, setName] = useState(template.name)
  const [level, setLevel] = useState(String(template.level))
  const [saving, setSaving] = useState(false)

  const activeInstitutionId = useAppStore((s) => s.activeInstitutionId)
  const effectiveInstitutionId =
    institutionId ||
    (currentUser?.role === 'super_admin'
      ? activeInstitutionId
      : currentUser?.institutionId || '')

  const handleSave = async () => {
    setSaving(true)
    try {
      const res = await fetch(`/api/settings/bulletin-templates/${template.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': currentUser?.role || '',
          'x-user-id': currentUser?.id || '',
          'x-institution-id': effectiveInstitutionId || '',
        },
        body: JSON.stringify({
          name: name.trim(),
          level: parseInt(level, 10) || template.level,
        }),
      })
      if (res.ok) {
        toast.success('Modèle modifié', { description: `${name} mis à jour` })
        onSaved()
      } else {
        const err = await res.json()
        toast.error('Erreur', { description: err.error || 'Modification impossible' })
      }
    } catch {
      toast.error('Erreur', { description: 'Réseau' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Modifier le modèle</DialogTitle>
          <DialogDescription>
            Changez le nom et le niveau du modèle de bulletin.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="bulletin-name">Nom du modèle</Label>
            <Input
              id="bulletin-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ex: 1ère PRIMAIRE"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="bulletin-level">Niveau</Label>
            <Input
              id="bulletin-level"
              type="number"
              min="1"
              max="12"
              value={level}
              onChange={(e) => setLevel(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Niveau 1-6 = primaire, 7-12 = secondaire
            </p>
          </div>

          {template.structure && (
            <div className="rounded-md bg-muted/40 p-3 text-xs space-y-1">
              <p className="font-semibold mb-1">Structure détectée:</p>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Domaines:</span>
                <span>{template.structure.domaines?.length || 0}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Matières:</span>
                <span>
                  {template.structure.domaines?.reduce(
                    (a, d) => a + d.sousDomaines.reduce((b, sd) => b + sd.courses.length, 0),
                    0
                  ) || 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Trimestres:</span>
                <span>{template.structure.meta?.trimesterCount || 2}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Fichier source:</span>
                <span className="truncate max-w-[200px]" title={template.fileName || ''}>
                  {template.fileName || '—'}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-2 border-t">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Annuler
          </Button>
          <Button onClick={handleSave} disabled={saving || !name.trim()}>
            {saving ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <Save className="w-4 h-4 mr-1" />}
            Enregistrer
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
