import cors from 'cors'
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import { randomUUID } from 'node:crypto'
import { z, ZodError } from 'zod'
import { AuthError, cancelRoleSelection, changeAccountPasswordWithCode, changeActiveRole, changeLockedOutPassword, currentUserFromToken, login, requestAccountPasswordCode, requestPasswordChange, revokeSession, selectRole, verifyAccountPasswordCode, verifyLockoutPasswordCode } from './auth.js'
import { checkDatabaseConnection, initializeDatabase } from './db.js'
import { config } from './config.js'
import { DataError, cancelTutorRecovery, completeTutorRecovery, createMonitorAvailability, createRequest, createTutorAvailability, createTutorRecovery, dashboard, deleteMonitorAvailability, deleteTutorAvailability, deleteTutorReport, getTutorReport, getTutorReportAttachment, listAvailableScheduleSpaces, listPeriods, listPortalAvailability, listPortalSessions, listRequests, listStudentStaffSchedules, listSubjects, listTutorAssignments, listTutorRecoverableSessions, listTutorRecoveries, listTutorReportableSessions, saveTutorReport, submitTutorReport, tutorDashboard, updateMonitorAvailability, updateTutorAvailability, updateTutorReport } from './data.js'
import { adminCatalogs, adminDashboard, adminDbStatus, adminReport, assignAdminRequest, assignStudentRequest, changePassword, createAdminFaculty, createAdminPeriod, createAdminProgram, createAdminRequest, createAdminSpace, createAdminSubject, createAdminUser, decideTutorRequest, deleteAdminFaculty, deleteAdminPeriod, deleteAdminProgram, deleteAdminRequest, deleteAdminSpace, deleteAdminSubject, deleteAdminUser, exportTemporaryCredentials, listAdminFaculties, listAdminPeriods, listAdminPrograms, listAdminRequestSlots, listAdminRequestStaff, listAdminRequests, listAdminSpaces, listAdminSubjects, listAdminUsers, listCredentials, listPasswordChangeRequests, listSettings, listStudentRequestStaff, listSuspendedAccounts, resetCredential, unlockSuspendedAccount, updateAdminFaculty, updateAdminPeriod, updateAdminProgram, updateAdminRequest, updateAssignedRequestStatus, updateAdminSpace, updateAdminSubject, updateAdminUser, updateSettings } from './admin.js'
import { getMonthlyTutorReport, listNotifications, markAllNotificationsRead, markNotificationRead, saveMonthlyTutorDraft } from './notifications.js'
import { createActivity, getActivityFile, listActivities, listActivitySessions, listActivityStudents, submitActivity } from './activities.js'

const app = express()
app.disable('x-powered-by')
const allowedOrigins = new Set(config.corsOrigin.split(',').map((origin) => origin.trim()).filter(Boolean))

app.use((_req, res, next) => {
  res.vary('Origin')
  next()
})
app.use(cors({ origin: (origin, callback) => callback(null, origin !== undefined && allowedOrigins.has(origin)) }))
app.use((req, _res, next) => {
  req.requestId = randomUUID()
  next()
})
app.use(express.json({ limit: '14mb' }))

function requestPath(req: Request) {
  return req.originalUrl.split('?')[0] || req.path
}

function apiError(res: Response, req: Request, status: number, code: string, message: string, details?: unknown[]) {
  return res.status(status).json({ status, code, message, path: requestPath(req), timestamp: new Date().toISOString(), requestId: req.requestId, ...(details ? { details } : {}) })
}

async function requireSession(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.header('authorization')
    if (!header?.startsWith('Bearer ')) return apiError(res, req, 401, 'MISSING_TOKEN', 'Se requiere un token Bearer.')
    req.session = await currentUserFromToken(header.slice(7).trim())
    const passwordChangeAllowedRoutes = new Set(['/admin/configuration/password', '/auth/logout'])
    if (req.session.user.mustChangePassword && !passwordChangeAllowedRoutes.has(req.path)) {
      return apiError(res, req, 403, 'PASSWORD_CHANGE_REQUIRED', 'Debes cambiar tu contraseña temporal antes de continuar.')
    }
    next()
  } catch (error) {
    next(error)
  }
}

function requireRole(...allowedRoles: string[]): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!allowedRoles.includes(req.session?.activeRole)) return apiError(res, req, 403, 'FORBIDDEN', 'El rol activo no tiene permisos para esta operación.')
    next()
  }
}

const idParamSchema = z.coerce.number().int().positive()
const requestQuerySchema = z.object({ search: z.string().trim().max(120).optional(), status: z.enum(['Pendiente','Aprobada','Asignada','Rechazada','Cancelada','Atendida','Finalizada']).optional(), page: z.coerce.number().int().positive().optional(), pageSize: z.coerce.number().int().positive().max(100).optional() }).strict()
const userQuerySchema = z.object({ search: z.string().trim().max(120).optional(), role: z.enum(['Administrador','Tutor','Monitor','Estudiante']).optional(), page: z.coerce.number().int().positive().optional(), pageSize: z.coerce.number().int().positive().max(100).optional() }).strict()
const spaceQuerySchema = z.object({ search: z.string().trim().max(120).optional(), status: z.enum(['Activo','Inactivo']).optional(), type: z.enum(['Aula','Laboratorio','Sala','Sala de informática','Biblioteca','Salón de reuniones','Otro','Virtual']).optional(), building: z.string().max(80).optional(), minCapacity: z.coerce.number().int().positive().max(1000).optional() }).strict()
const requestSlotQuerySchema = z.object({ userId: z.coerce.number().int().positive(), role: z.enum(['Tutor','Monitor']), subjectId: z.coerce.number().int().positive(), periodId: z.coerce.number().int().positive() }).strict()
const isoDateQuerySchema = z.string().refine((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value, 'La fecha debe tener formato AAAA-MM-DD y ser válida.')
const reportQuerySchema = z.object({ subjectId: z.coerce.number().int().positive().optional(), from: isoDateQuerySchema.optional(), to: isoDateQuerySchema.optional() }).strict().refine((value) => !value.from || !value.to || value.from <= value.to, { path: ['to'], message: 'La fecha hasta debe ser igual o posterior a la fecha desde.' })

app.get('/health', async (_req, res, next) => {
  try {
    await checkDatabaseConnection()
    res.json({ status: 'ok', database: 'connected' })
  } catch (error) {
    next(error)
  }
})

const router = express.Router()

router.get('/tutor/activity-sessions', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listActivitySessions(req.session.user.id)) } catch (error) { next(error) }
})
router.get('/tutor/activity-sessions/:id/attendees', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listActivityStudents(req.session.user.id, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.get('/monitor/activity-sessions', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await listActivitySessions(req.session.user.id, 'Monitor')) } catch (error) { next(error) }
})
router.get('/monitor/activity-sessions/:id/attendees', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await listActivityStudents(req.session.user.id, idParamSchema.parse(req.params.id), 'Monitor')) } catch (error) { next(error) }
})
router.get('/activities', requireSession, requireRole('Tutor', 'Monitor', 'Estudiante'), async (req, res, next) => {
  try { res.json(await listActivities(req.session)) } catch (error) { next(error) }
})
router.post('/activities', requireSession, requireRole('Tutor', 'Monitor'), async (req, res, next) => {
  try { res.status(201).json(await createActivity(req.session.user.id, req.body, req.session.activeRole as 'Tutor'|'Monitor')) } catch (error) { next(error) }
})
router.post('/activities/:id/submission', requireSession, requireRole('Estudiante'), async (req, res, next) => {
  try {
    await submitActivity(req.session.user.id, idParamSchema.parse(req.params.id), req.body)
    res.status(204).send()
  } catch (error) { next(error) }
})
router.get('/activities/:id/files/:kind', requireSession, requireRole('Tutor', 'Monitor', 'Estudiante'), async (req, res, next) => {
  try {
    const kind = z.enum(['adjunto', 'entrega']).parse(req.params.kind)
    const file = await getActivityFile(req.session, idParamSchema.parse(req.params.id), kind)
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.attachment(file.name).type('application/octet-stream').send(file.data)
  } catch (error) { next(error) }
})

router.get('/notifications', requireSession, async (req, res, next) => {
  try { res.json(await listNotifications(req.session)) } catch (error) { next(error) }
})
router.patch('/notifications/:id/read', requireSession, async (req, res, next) => {
  try { res.json(await markNotificationRead(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.post('/notifications/read-all', requireSession, async (req, res, next) => {
  try { res.json(await markAllNotificationsRead(req.session)) } catch (error) { next(error) }
})
router.get('/tutor/monthly-report', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await getMonthlyTutorReport(req.session, z.object({ month: z.string() }).strict().parse(req.query).month)) } catch (error) { next(error) }
})
router.put('/tutor/monthly-report', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await saveMonthlyTutorDraft(req.session, req.body)) } catch (error) { next(error) }
})

router.get('/health', async (_req, res, next) => {
  try {
    await checkDatabaseConnection()
    res.json({ status: 'ok', database: 'connected' })
  } catch (error) {
    next(error)
  }
})

router.post('/auth/login', async (req, res, next) => {
  try {
    res.status(200).json(await login(req.body))
  } catch (error) {
    next(error)
  }
})

router.post('/auth/request-password-change', async (req, res, next) => {
  try { res.status(202).json(await requestPasswordChange(req.body)) } catch (error) { next(error) }
})

router.post('/auth/verify-lockout-password-code', async (req, res, next) => {
  try { res.status(200).json(await verifyLockoutPasswordCode(req.body)) } catch (error) { next(error) }
})

router.post('/auth/change-locked-out-password', async (req, res, next) => {
  try { res.status(200).json(await changeLockedOutPassword(req.body)) } catch (error) { next(error) }
})

router.post('/auth/account/password-code/request', requireSession, async (req, res, next) => {
  try { res.status(202).json(await requestAccountPasswordCode(req.session.user.id)) } catch (error) { next(error) }
})

router.post('/auth/account/password-code/verify', requireSession, async (req, res, next) => {
  try { res.json(await verifyAccountPasswordCode(req.session.user.id, req.body)) } catch (error) { next(error) }
})

router.post('/auth/account/password-code/change', requireSession, async (req, res, next) => {
  try { res.json(await changeAccountPasswordWithCode(req.session.user.id, req.body, req.session.sessionId)) } catch (error) { next(error) }
})

router.post('/auth/select-role', async (req, res, next) => {
  try {
    res.status(200).json(await selectRole(req.body))
  } catch (error) {
    next(error)
  }
})

router.post('/auth/cancel-role-selection', async (req, res, next) => {
  try {
    const body = z.object({ preAuthToken: z.string().min(1) }).strict().parse(req.body)
    await cancelRoleSelection(body.preAuthToken)
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

router.post('/auth/change-role', requireSession, async (req, res, next) => {
  try {
    res.status(200).json(await changeActiveRole(req.session, req.body))
  } catch (error) {
    next(error)
  }
})

router.get('/auth/me', async (req, res, next) => {
  try {
    const header = req.header('authorization')
    if (!header?.startsWith('Bearer ')) return apiError(res, req, 401, 'MISSING_TOKEN', 'Se requiere un token Bearer.')
    const session = await currentUserFromToken(header.slice(7).trim())
    res.status(200).json({ ...session.user, activeRole: session.activeRole })
  } catch (error) {
    next(error)
  }
})

router.post('/auth/logout', requireSession, async (req, res, next) => {
  try {
    const header = req.header('authorization')
    if (!header?.startsWith('Bearer ')) return apiError(res, req, 401, 'MISSING_TOKEN', 'Se requiere un token Bearer.')
    await revokeSession(header.slice(7).trim())
    res.status(204).send()
  } catch (error) {
    next(error)
  }
})

router.get('/portal/dashboard', requireSession, async (req, res, next) => {
  try { res.json(req.session.activeRole === 'Administrador' ? await adminDashboard() : await dashboard(req.session)) } catch (error) { next(error) }
})

router.get('/availability', requireSession, async (req, res, next) => {
  try { res.json(await listPortalAvailability(req.session)) } catch (error) { next(error) }
})

router.get('/schedule-spaces', requireSession, async (req, res, next) => {
  try { res.json(await listAvailableScheduleSpaces(req.session, req.query)) } catch (error) { next(error) }
})

router.get('/student/staff-schedules', requireSession, requireRole('Estudiante'), async (req, res, next) => {
  try { res.json(await listStudentStaffSchedules(req.session)) } catch (error) { next(error) }
})

router.get('/tutor/dashboard', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await tutorDashboard(req.session)) } catch (error) { next(error) }
})
router.get('/monitor/dashboard', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await tutorDashboard(req.session)) } catch (error) { next(error) }
})
router.get('/tutor/assignments', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listTutorAssignments(req.session)) } catch (error) { next(error) }
})
router.post('/tutor/availability', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.status(201).json(await createTutorAvailability(req.session, req.body)) } catch (error) { next(error) }
})
router.patch('/tutor/availability/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await updateTutorAvailability(req.session, idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/tutor/availability/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { await deleteTutorAvailability(req.session, idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.post('/monitor/availability', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.status(201).json(await createMonitorAvailability(req.session, req.body)) } catch (error) { next(error) }
})
router.patch('/monitor/availability/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await updateMonitorAvailability(req.session, idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/monitor/availability/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { await deleteMonitorAvailability(req.session, idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.get('/monitor/recoveries', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await listTutorRecoveries(req.session, 'Monitor')) } catch (error) { next(error) }
})
router.get('/monitor/recoverable-sessions', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await listTutorRecoverableSessions(req.session, 'Monitor')) } catch (error) { next(error) }
})
router.post('/monitor/recoveries', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.status(201).json(await createTutorRecovery(req.session, req.body, 'Monitor')) } catch (error) { next(error) }
})
router.delete('/monitor/recoveries/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { await cancelTutorRecovery(req.session, idParamSchema.parse(req.params.id), 'Monitor'); res.status(204).send() } catch (error) { next(error) }
})
router.post('/monitor/recoveries/:id/complete', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { await completeTutorRecovery(req.session, idParamSchema.parse(req.params.id), 'Monitor'); res.status(204).send() } catch (error) { next(error) }
})
router.get('/tutor/recoveries', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listTutorRecoveries(req.session)) } catch (error) { next(error) }
})
router.get('/tutor/recoverable-sessions', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listTutorRecoverableSessions(req.session)) } catch (error) { next(error) }
})
router.post('/tutor/recoveries', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.status(201).json(await createTutorRecovery(req.session, req.body)) } catch (error) { next(error) }
})
router.delete('/tutor/recoveries/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { await cancelTutorRecovery(req.session, idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.post('/tutor/recoveries/:id/complete', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { await completeTutorRecovery(req.session, idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.get('/tutor/reportable-sessions', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await listTutorReportableSessions(req.session)) } catch (error) { next(error) }
})
router.post('/tutor/reports', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.status(201).json(await saveTutorReport(req.session, req.body)) } catch (error) { next(error) }
})
router.get('/tutor/reports/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await getTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.get('/tutor/reports/:id/attachments/:attachmentId', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { const file=await getTutorReportAttachment(req.session,idParamSchema.parse(req.params.id),idParamSchema.parse(req.params.attachmentId));res.download(file.path,file.name,error=>{if(error)next(error)}) } catch (error) { next(error) }
})
router.patch('/tutor/reports/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await updateTutorReport(req.session, idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/tutor/reports/:id', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await deleteTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.post('/tutor/reports/:id/submit', requireSession, requireRole('Tutor'), async (req, res, next) => {
  try { res.json(await submitTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})

router.get('/monitor/reportable-sessions', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await listTutorReportableSessions(req.session)) } catch (error) { next(error) }
})
router.post('/monitor/reports', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.status(201).json(await saveTutorReport(req.session, req.body)) } catch (error) { next(error) }
})
router.get('/monitor/reports/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await getTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.get('/monitor/reports/:id/attachments/:attachmentId', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { const file=await getTutorReportAttachment(req.session,idParamSchema.parse(req.params.id),idParamSchema.parse(req.params.attachmentId));res.download(file.path,file.name,error=>{if(error)next(error)}) } catch (error) { next(error) }
})
router.patch('/monitor/reports/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await updateTutorReport(req.session, idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/monitor/reports/:id', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await deleteTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.post('/monitor/reports/:id/submit', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await submitTutorReport(req.session, idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})
router.get('/monitor/monthly-report', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await getMonthlyTutorReport(req.session, z.string().parse(req.query.month))) } catch (error) { next(error) }
})
router.put('/monitor/monthly-report', requireSession, requireRole('Monitor'), async (req, res, next) => {
  try { res.json(await saveMonthlyTutorDraft(req.session, req.body)) } catch (error) { next(error) }
})

router.get('/sessions', requireSession, async (req, res, next) => {
  try { res.json(await listPortalSessions(req.session)) } catch (error) { next(error) }
})

router.get('/admin/dashboard', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await adminDashboard()) } catch (error) { next(error) }
})

router.get('/admin/reports', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await adminReport(reportQuerySchema.parse(req.query))) } catch (error) { next(error) }
})

router.get('/admin/catalogs', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await adminCatalogs()) } catch (error) { next(error) }
})

router.get('/admin/subjects', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listAdminSubjects()) } catch (error) { next(error) }
})
router.post('/admin/subjects', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminSubject(req.body)) } catch (error) { next(error) }
})
router.patch('/admin/subjects/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminSubject(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/admin/subjects/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminSubject(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.get('/admin/programs', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listAdminPrograms()) } catch (error) { next(error) }
})
router.get('/admin/faculties', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listAdminFaculties()) } catch (error) { next(error) }
})
router.post('/admin/faculties', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminFaculty(req.body)) } catch (error) { next(error) }
})
router.patch('/admin/faculties/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminFaculty(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/admin/faculties/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminFaculty(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})
router.get('/admin/request-slots', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await listAdminRequestSlots(requestSlotQuerySchema.parse(req.query))) } catch (error) { next(error) }
})
router.get('/admin/request-staff', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try {
    const query = z.object({ subjectId: z.coerce.number().int().positive(), periodId: z.coerce.number().int().positive(), role: z.enum(['Tutor','Monitor']) }).strict().parse(req.query)
    res.json(await listAdminRequestStaff(query))
  } catch (error) { next(error) }
})
router.post('/admin/programs', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminProgram(req.body)) } catch (error) { next(error) }
})
router.patch('/admin/programs/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminProgram(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})
router.delete('/admin/programs/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminProgram(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})

router.get('/admin/configuration/credentials', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { const query=z.object({role:z.enum(['Administrador','Tutor','Monitor','Estudiante']).optional()}).strict().parse(req.query); res.json(await listCredentials(query.role)) } catch (error) { next(error) }
})

router.get('/admin/configuration/suspended-accounts', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listSuspendedAccounts()) } catch (error) { next(error) }
})

router.get('/admin/configuration/password-change-requests', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listPasswordChangeRequests()) } catch (error) { next(error) }
})

router.post('/admin/configuration/suspended-accounts/:id/unlock', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await unlockSuspendedAccount(idParamSchema.parse(req.params.id))) } catch (error) { next(error) }
})

router.post('/admin/configuration/credentials/export', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { const body=z.object({role:z.enum(['Administrador','Tutor','Monitor','Estudiante'])}).strict().parse(req.body); res.json(await exportTemporaryCredentials(body.role,req.session.user.id)) } catch (error) { next(error) }
})

router.post('/admin/configuration/credentials/:id/reset', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await resetCredential(idParamSchema.parse(req.params.id),req.session.user.id)) } catch (error) { next(error) }
})

router.patch('/admin/configuration/password', requireSession, async (req, res, next) => {
  try { res.json(await changePassword(req.session.user.id, req.body, req.session.sessionId)) } catch (error) { next(error) }
})

router.get('/admin/configuration/settings', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listSettings()) } catch (error) { next(error) }
})

router.patch('/admin/configuration/settings', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateSettings(req.body)) } catch (error) { next(error) }
})

router.get('/admin/db-status', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await adminDbStatus()) } catch (error) { next(error) }
})

router.get('/users', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await listAdminUsers(userQuerySchema.parse(req.query))) } catch (error) { next(error) }
})

router.post('/users', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminUser(req.body)) } catch (error) { next(error) }
})

router.patch('/users/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminUser(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})

router.delete('/users/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminUser(idParamSchema.parse(req.params.id), req.session.user.id); res.status(204).send() } catch (error) { next(error) }
})

router.get('/spaces', requireSession, async (req, res, next) => {
  try { res.json(await listAdminSpaces(spaceQuerySchema.parse(req.query))) } catch (error) { next(error) }
})

router.post('/spaces', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminSpace(req.body)) } catch (error) { next(error) }
})

router.patch('/spaces/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminSpace(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})

router.delete('/spaces/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminSpace(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})

router.get('/requests', requireSession, async (req, res, next) => {
  try { const query=requestQuerySchema.parse(req.query); res.json(req.session.activeRole === 'Administrador' ? await listAdminRequests(query) : await listRequests({ session: req.session, ...query })) } catch (error) { next(error) }
})

router.get('/catalogs/subjects', requireSession, async (_req, res, next) => {
  try { res.json(await listSubjects()) } catch (error) { next(error) }
})

router.get('/requests/eligible-staff', requireSession, requireRole('Estudiante'), async (req, res, next) => {
  try {
    const query = z.object({ subjectId: z.coerce.number().int().positive(), periodId: z.coerce.number().int().positive(), role: z.enum(['Tutor','Monitor']) }).strict().parse(req.query)
    res.json(await listStudentRequestStaff(req.session, query))
  } catch (error) { next(error) }
})

router.get('/requests/available-slots', requireSession, requireRole('Estudiante'), async (req, res, next) => {
  try {
    const query = z.object({ userId: z.coerce.number().int().positive(), subjectId: z.coerce.number().int().positive(), periodId: z.coerce.number().int().positive(), role: z.enum(['Tutor','Monitor']) }).strict().parse(req.query)
    const eligible = await listStudentRequestStaff(req.session, { subjectId: query.subjectId, periodId: query.periodId, role: query.role }) as Array<{ userId: number }>
    if (!eligible.some((item) => Number(item.userId) === query.userId)) throw new DataError(403,'STAFF_NOT_ELIGIBLE','El responsable no tiene una asignación activa para esta asignatura y periodo.')
    res.json(await listAdminRequestSlots(query))
  } catch (error) { next(error) }
})

router.get('/catalogs/periods', requireSession, async (_req, res, next) => {
  try { res.json(await listPeriods()) } catch (error) { next(error) }
})

router.get('/periods', requireSession, requireRole('Administrador'), async (_req, res, next) => {
  try { res.json(await listAdminPeriods()) } catch (error) { next(error) }
})

router.post('/periods', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.status(201).json(await createAdminPeriod(req.body)) } catch (error) { next(error) }
})

router.patch('/periods/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminPeriod(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})

router.delete('/periods/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminPeriod(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})

router.post('/requests', requireSession, async (req, res, next) => {
  try { res.status(201).json(req.session.activeRole === 'Administrador' ? await createAdminRequest(req.body) : await createRequest(req.session, req.body)) } catch (error) { next(error) }
})

router.patch('/requests/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { res.json(await updateAdminRequest(idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})

router.post('/requests/:id/assign', requireSession, async (req, res, next) => {
  try {
    const id = idParamSchema.parse(req.params.id)
    res.json(req.session.activeRole === 'Administrador'
      ? await assignAdminRequest(id, req.body)
      : await assignStudentRequest(req.session, id, req.body))
  } catch (error) { next(error) }
})

router.patch('/requests/:id/attendance', requireSession, async (req, res, next) => {
  try {
    if (!['Tutor', 'Monitor'].includes(req.session.activeRole)) return apiError(res, req, 403, 'FORBIDDEN', 'Solo el tutor o monitor asignado puede cerrar la atención.')
    res.json(await updateAssignedRequestStatus(req.session, idParamSchema.parse(req.params.id), req.body))
  } catch (error) { next(error) }
})

router.post('/requests/:id/decision', requireSession, requireRole('Tutor','Monitor'), async (req, res, next) => {
  try { res.json(await decideTutorRequest(req.session, idParamSchema.parse(req.params.id), req.body)) } catch (error) { next(error) }
})

router.delete('/requests/:id', requireSession, requireRole('Administrador'), async (req, res, next) => {
  try { await deleteAdminRequest(idParamSchema.parse(req.params.id)); res.status(204).send() } catch (error) { next(error) }
})

router.use((req, res) => {
  return apiError(res, req, 404, 'ROUTE_NOT_FOUND', 'La ruta solicitada no existe.')
})

app.use(config.apiPrefix, router)

app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
    return apiError(res, req, 400, 'INVALID_JSON', 'El cuerpo de la solicitud no contiene JSON válido.')
  }
  if (error instanceof ZodError) {
    return apiError(res, req, 422, 'VALIDATION_ERROR', 'La información enviada no cumple las reglas de validación.', error.issues.map((issue) => ({ path: issue.path, message: issue.message })))
  }
  if (error instanceof AuthError) {
    const retryAfterSeconds = Number(error.metadata?.retryAfterSeconds)
    if (retryAfterSeconds > 0) res.setHeader('Retry-After', String(retryAfterSeconds))
    return res.status(error.status).json({ status: error.status, code: error.code, message: error.message, path: requestPath(req), timestamp: new Date().toISOString(), requestId: req.requestId, ...(error.metadata ?? {}) })
  }
  if (error instanceof DataError) return apiError(res, req, error.status, error.code, error.message)
  console.error(error)
  return apiError(res, req, 500, 'INTERNAL_ERROR', 'Ocurrió un error interno del servidor.')
})

let server: ReturnType<typeof app.listen> | undefined

async function start() {
  try {
    await initializeDatabase()
    server = app.listen(config.port, '0.0.0.0', () => {
      console.log(`API ejecutándose en http://localhost:${config.port}${config.apiPrefix}`)
    })
  } catch (error) {
    console.error('No fue posible preparar la base de datos:', error)
    process.exitCode = 1
  }
}

process.on('SIGTERM', () => server?.close())
process.on('SIGINT', () => server?.close())
void start()
