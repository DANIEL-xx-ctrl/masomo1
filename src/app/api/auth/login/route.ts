import { db } from '@/lib/db'
import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import crypto from 'crypto'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const SESSION_COOKIE_NAME = 'masomo_session'
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7 // 7 jours

function getSessionSecret(): string {
  return (
    process.env.SESSION_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    process.env.DATABASE_URL ||
    'masomo-session-secret-fallback'
  )
}

function createSignedSessionCookieValue(payload: {
  id: string
  role: string
  institutionId?: string | null
  exp: number
}): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url')
  return `${payloadB64}.${sig}`
}

/**
 * Detect whether the database is PostgreSQL (production on Neon/Vercel)
 * or SQLite (local sandbox).
 */
function isPostgreSQL(): boolean {
  const url = process.env.DATABASE_URL || ''
  return url.startsWith('postgresql://') || url.startsWith('postgres://')
}

/** Build the Prisma filter object for a case-insensitive `contains`. */
function ciContains(value: string): Record<string, unknown> {
  return isPostgreSQL()
    ? { contains: value, mode: 'insensitive' as const }
    : { contains: value } // SQLite is already case-insensitive for ASCII
}

function isDatabaseConnectionError(error: unknown): boolean {
  const err = error as { code?: string; message?: string }
  const code = String(err?.code || '')
  const msg = String(err?.message || '').toLowerCase()
  return (
    ['P1000', 'P1001', 'P1002', 'P1017', '28P01', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT'].includes(code) ||
    msg.includes('password authentication failed') ||
    msg.includes('authentication failed') ||
    msg.includes("can't reach database server") ||
    msg.includes('connect econnrefused') ||
    msg.includes('ssl')
  )
}

function attachSessionCookieAndHeaders(
  response: NextResponse,
  sessionUser: { id: string; role?: string | null; institutionId?: string | null }
): NextResponse {
  const role = String(sessionUser.role || 'user')
  const institutionId = sessionUser.institutionId ?? null
  const tokenValue = createSignedSessionCookieValue({
    id: String(sessionUser.id),
    role,
    institutionId,
    exp: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
  })

  response.cookies.set(SESSION_COOKIE_NAME, tokenValue, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
  })

  response.headers.set('x-user-role', role)
  if (institutionId) {
    response.headers.set('x-institution-id', String(institutionId))
  }

  return response
}

export async function POST(request: Request) {
  try {
    const body = await request.json()
    // Trim the identifier and password to avoid whitespace-related mismatches
    // (e.g. mobile keyboards sometimes add a trailing space).
    const email = typeof body.email === 'string' ? body.email.trim() : body.email
    const password = typeof body.password === 'string' ? body.password.trim() : body.password
    const { institutionId } = body

    if (!email || !password) {
      return NextResponse.json(
        { error: 'Email et mot de passe requis' },
        { status: 400 }
      )
    }

    // 1. SuperAdmin login (super admins always log in by email)
    const superAdmin = await db.superAdmin.findUnique({ where: { email } })
    if (superAdmin) {
      if (!superAdmin.active) {
        return NextResponse.json(
          { error: 'Compte super admin désactivé' },
          { status: 403 }
        )
      }
      if (superAdmin.password !== password) {
        return NextResponse.json(
          { error: 'Identifiants super admin incorrects' },
          { status: 401 }
        )
      }

      const { password: _, ...saWithoutPassword } = superAdmin
      const response = NextResponse.json({
        user: {
          ...saWithoutPassword,
          role: 'super_admin',
          phone: superAdmin.phone || null,
          avatar: superAdmin.avatar || null,
          userCode: null,
          institutionId: null,
          active: true,
          createdAt: superAdmin.createdAt,
          updatedAt: superAdmin.updatedAt,
          student: null,
          teacher: null,
          parent: null,
          staff: null,
        },
        message: 'Connexion réussie',
      })

      return attachSessionCookieAndHeaders(response, {
        id: String(superAdmin.id),
        role: 'super_admin',
        institutionId: null,
      })
    }

    // 2. Regular User login — email, id, username, userCode, full name
    const userInclude = {
      student: true,
      teacher: true,
      parent: true,
      staff: true,
      institution: {
        select: { id: true, name: true, active: true, currentYear: true, institutionType: true },
      },
    } as const

    let user = await db.user.findUnique({
      where: { email },
      include: userInclude,
    })

    if (!user && String(email).includes('@')) {
      const emailNormalized = String(email).trim().toLowerCase()
      const emailCandidates = await db.user.findMany({
        where: { email: ciContains(emailNormalized) },
        include: userInclude,
      })
      user =
        emailCandidates.find(
          (u: { email: string }) => u.email.toLowerCase() === emailNormalized
        ) || null
    }

    if (!user) {
      const trimmed = String(email).trim()
      if (trimmed) {
        try {
          user = await db.user.findUnique({
            where: { id: trimmed },
            include: userInclude,
          })
        } catch {
          // Invalid id format — ignore and continue to next fallback
        }
      }
    }

    if (!user) {
      const normalized = String(email).trim().toLowerCase()
      if (normalized) {
        const usernameCandidates = await db.user.findMany({
          where: { username: ciContains(normalized) },
          include: userInclude,
        })
        user =
          usernameCandidates.find(
            (u: { username?: string | null }) => (u.username || '').toLowerCase() === normalized
          ) || null
      }
    }

    if (!user) {
      const normalized = String(email).trim().toLowerCase()
      if (normalized) {
        const codeCandidates = await db.user.findMany({
          where: { userCode: ciContains(normalized) },
          include: userInclude,
        })
        user =
          codeCandidates.find(
            (u: { userCode?: string | null }) => (u.userCode || '').toLowerCase() === normalized
          ) || null
      }
    }

    if (!user) {
      const raw = String(email).trim().toLowerCase().replace(/\s+/g, ' ')
      if (raw && !raw.includes('@')) {
        const tokens = raw.split(' ')
        const candidates = await db.user.findMany({
          where: { name: ciContains(tokens[0]) },
          include: userInclude,
        })
        user =
          candidates.find((u: { name: string }) => u.name.toLowerCase() === raw) || null

        if (!user && tokens.length === 1) {
          user =
            candidates.find((u: { name: string }) => {
              const n = u.name.toLowerCase()
              return n.startsWith(raw + ' ') || n.endsWith(' ' + raw)
            }) || null
        }
      }
    }

    if (!user) {
      return NextResponse.json(
        { error: 'Utilisateur non trouvé' },
        { status: 404 }
      )
    }

    if (user.password !== password) {
      return NextResponse.json(
        { error: 'Mot de passe incorrect' },
        { status: 401 }
      )
    }

    if (!user.active) {
      return NextResponse.json(
        { error: 'Compte désactivé' },
        { status: 403 }
      )
    }

    if (user.institution && user.institution.active === false) {
      return NextResponse.json(
        {
          error:
            'Votre établissement a été désactivé par le Super Admin. ' +
            "Contactez l'administrateur général pour plus d'informations.",
        },
        { status: 403 }
      )
    }

    if (institutionId && user.institutionId && user.institutionId !== institutionId) {
      return NextResponse.json(
        { error: "Cet utilisateur n'appartient pas à cette institution" },
        { status: 403 }
      )
    }

    const { password: _, institution: __, ...userWithoutPassword } = user

    const response = NextResponse.json({
      user: {
        ...userWithoutPassword,
        institutionName: user.institution?.name || null,
        institutionType: user.institution?.institutionType || null,
      },
      message: 'Connexion réussie',
    })

    // Assure que le cookie store Next.js est également synchronisé
    await cookies()
    return attachSessionCookieAndHeaders(response, {
      id: String(user.id),
      role: user.role,
      institutionId: user.institutionId ?? null,
    })
  } catch (error) {
    console.error('Login error:', error)

    if (isDatabaseConnectionError(error)) {
      const code = (error as { code?: string })?.code || 'DB_CONNECTION_ERROR'
      return NextResponse.json(
        {
          error:
            'Impossible de se connecter à la base de données PostgreSQL (Neon). Vérifiez DATABASE_URL sur Vercel et relancez un Redeploy.',
          code,
        },
        { status: 503 }
      )
    }

    return NextResponse.json(
      { error: 'Erreur lors de la connexion' },
      { status: 500 }
    )
  }
}
