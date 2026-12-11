import { createHash } from 'node:crypto';

export const SECURITY_EVENT_TYPES = Object.freeze([
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOCKOUT',
  'MFA_FAILED',
  'PASSWORD_CHANGED',
  'EMAIL_CHANGED',
  'SESSION_REVOKED',
  'ACCESS_DENIED',
  'RATE_LIMITED',
  'BREAK_GLASS_LOGIN',
  'PASSWORD_RESET_SENT',
  'REAUTH_FAILED',
]);

const PORTALS = Object.freeze(['APP', 'STAFF']);
const eventTypeSet = new Set(SECURITY_EVENT_TYPES);
const portalSet = new Set(PORTALS);

/** Return the stored hash for an attempted identifier, never the raw value. */
export function hashAttemptedIdentifier(identifier) {
  if (typeof identifier !== 'string' || identifier.trim() === '') return null;
  return createHash('sha256').update(identifier.trim().toLowerCase()).digest('hex');
}

function validateEvent(event) {
  if (!event || !eventTypeSet.has(event.eventType)) {
    throw new TypeError('Unknown security event type');
  }
  // portal is NOT NULL in the security_event table (T-7), so it must be
  // APP or STAFF; a missing or unknown portal is refused here with a clear error.
  if (!portalSet.has(event.portal)) {
    throw new TypeError('Unknown security event portal');
  }
}

/**
 * Build a security logger around the shared database interface. The database
 * dependency is injected so this branch remains compatible with issue #33's
 * unmerged db.js and tests never open a PostgreSQL connection.
 */
export function createSecurityLog({ db }) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('securityLog requires a database query interface');
  }

  return {
    /** Append one SECURITY_EVENT row; secrets and raw identifiers are never stored. */
    record(event) {
      return record(event, db);
    },
  };
}

/** Append one SECURITY_EVENT row using an injected database interface. */
export async function record(event, db) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('securityLog requires a database query interface');
  }
  validateEvent(event);
  const attemptedIdentifierHash =
    event.attemptedIdentifierHash ?? hashAttemptedIdentifier(event.attemptedIdentifier);

  await db.query(
    `INSERT INTO security_event
      (event_type, user_id, attempted_identifier_hash, portal, ip_address, user_agent, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      event.eventType,
      event.userId ?? null,
      attemptedIdentifierHash,
      event.portal,
      event.ipAddress ?? null,
      event.userAgent ?? null,
      event.requestId ?? null,
    ],
  );
}
