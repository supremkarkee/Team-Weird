// T-71.4: W-41 Logs (US-STF-05, ERD §7, EC-50). The tech admin reads security and audit events,
// filtered by type, user and date, newest first, 50 to a page. Read-only: this file only
// reads (US-STF-05 AC2). ERD §7 Readers: the tech admin reads all logs; the super admin will,
// during break-glass use, once US-SA is built. Nobody else may.
import * as garage from '../garage/index.js';
import { ForbiddenError, ValidationError } from '../../shared/errors.js';
import { validate } from '../../shared/validate.js';
import { AUDIT_ACTIONS } from '../../shared/audit.js';
import { SECURITY_EVENT_TYPES } from '../../shared/securityLog.js';
import { findAccountIdByEmail, findAuditEvents, findSecurityEvents } from './repository.js';
import { LOG_FILTER_KEYS, auditLogSchema, securityLogSchema } from './validation.js';

/** EC-50: newest first, 50 events to a page. */
export const PAGE_SIZE = 50;

const NONE = '—';
const PORTALS = Object.freeze({ APP: 'Customer', STAFF: 'Staff' });

const TABS = Object.freeze({
  security: { schema: securityLogSchema, types: SECURITY_EVENT_TYPES, find: findSecurityEvents },
  audit: { schema: auditLogSchema, types: AUDIT_ACTIONS, find: findAuditEvents },
});

const toSecurityRow = (event) => ({
  occurred: event.occurred,
  type: event.eventType,
  // No account is linked when the email typed at sign-in matched nobody (ERD §7)
  user: event.email ?? 'Unknown account',
  portal: PORTALS[event.portal] ?? event.portal,
  ipAddress: event.ipAddress ?? NONE,
  userAgent: event.userAgent ?? NONE,
});

const toAuditRow = (event) => ({
  occurred: event.occurred,
  type: event.action,
  actor:
    event.actorType === 'SYSTEM'
      ? 'System'
      : [event.actorEmail ?? 'Unknown account', event.actorRole].filter(Boolean).join(' · '),
  entity: [event.entityType, event.entityId].filter(Boolean).join(' '),
  change:
    event.fromState || event.toState
      ? `${event.fromState ?? NONE} → ${event.toState ?? NONE}`
      : NONE,
  reason: event.reason ?? NONE,
  // Non-secret fields only (ERD §7, shared/audit.js). Shown as text: autoescaped in the view.
  details: event.details ? JSON.stringify(event.details) : NONE,
});

/** The W-41 address for this tab, these filters and that page. */
function logsLink(tab, filters, page) {
  const query = new URLSearchParams({ tab });
  for (const key of ['type', 'user', 'fromDay', 'toDay']) {
    if (filters[key]) query.set(key, filters[key]);
  }
  if (page > 1) query.set('page', String(page));
  return `/logs?${query}`;
}

/**
 * US-STF-05: the W-41 page for one tab.
 *
 * @param {Record<string, unknown>} query req.query
 * @param {{ id: string, role: string }} actor req.user
 * @param {{ db?: Pick<import('pg').PoolClient, 'query'> }} [options]
 */
export async function viewLogs(query, actor, { db } = {}) {
  // NFR-SEC-01: app.js guards the route too; this is the second check
  if (!actor?.id || actor.role !== 'TECH_ADMIN') throw new ForbiddenError('wrong_role');

  const tab = query.tab === 'audit' ? 'audit' : 'security';
  const { schema, types, find } = TABS[tab];
  const base = {
    tab,
    types,
    tabLinks: { security: '/logs', audit: '/logs?tab=audit' },
  };

  let filters;
  try {
    filters = validate(schema, query);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    const values = Object.fromEntries(
      LOG_FILTER_KEYS.filter((key) => typeof query[key] === 'string').map((key) => [
        key,
        query[key],
      ]),
    );
    return { ...base, values, errors: error.fields };
  }

  const { timeZone } = await garage.getSettings({ db }); // CFG-01, never hard-coded
  const page = filters.page ?? 1;

  // EC-50: an email that matches no account is said so, with no results. The filter is never
  // dropped, so it can never fall back to showing everything.
  const userId = filters.user ? await findAccountIdByEmail(filters.user, db) : null;
  if (filters.user && !userId) {
    return { ...base, timeZone, values: filters, rows: [], page, noAccount: true };
  }

  const found = await find(
    {
      timeZone,
      type: filters.type ?? null,
      userId,
      fromDay: filters.fromDay ?? null,
      toDay: filters.toDay ?? null,
      limit: PAGE_SIZE + 1, // one more, to know whether an older page exists
      offset: (page - 1) * PAGE_SIZE,
    },
    db,
  );

  return {
    ...base,
    timeZone,
    values: filters,
    rows: found.slice(0, PAGE_SIZE).map(tab === 'audit' ? toAuditRow : toSecurityRow),
    page,
    newerLink: page > 1 ? logsLink(tab, filters, page - 1) : null,
    olderLink: found.length > PAGE_SIZE ? logsLink(tab, filters, page + 1) : null,
  };
}
