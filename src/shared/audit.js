import { z } from 'zod';
import { pool } from './db.js';

// Permitted audit actions from ERD Section 7.
export const AUDIT_ACTIONS = Object.freeze([
  // Booking status
  'BOOKING_HELD',
  'BOOKING_CONFIRMED',
  'BOOKING_EXPIRED',
  'BOOKING_FLAGGED',
  'BOOKING_RESOLVED',
  'BOOKING_COMPLETED',
  'BOOKING_NO_SHOW',
  'BOOKING_CANCELLED_BY_CUSTOMER',
  'BOOKING_CANCELLED_BY_ADMIN',
  'BOOKING_UNRESOLVED',

  // Booking changes
  'BOOKING_TECHNICIAN_MOVED',
  'BOOKING_REASSIGNED',
  'BOOKING_RESCHEDULED',
  'BOOKING_REALLOCATED',
  'TRANSITION_CONFLICT',

  // Payments and invoices
  'TRANSACTION_STARTED',
  'TRANSACTION_SUCCEEDED',
  'TRANSACTION_FAILED',
  'MANUAL_SETTLEMENT_RECORDED',
  'EXTERNAL_REFUND_RECORDED',
  'BALANCE_OUTSTANDING',
  'INVOICE_ISSUED',

  // Garage settings
  'CONFIG_CHANGED',
  'SERVICE_CREATED',
  'SERVICE_CHANGED',
  'BAY_RETIRED',
  'BAY_REACTIVATED',
  'DAY_CLOSED',
  'DAY_REOPENED',
  'UNAVAILABILITY_RECORDED',
  'UNAVAILABILITY_REMOVED',

  // Staff accounts
  'STAFF_CREATED',
  'STAFF_DISABLED',
  'STAFF_ENABLED',
  'STAFF_ROLE_CHANGED',
  'PASSWORD_RESET_SENT',
]);

// Permitted entity types from ERD Section 7.
export const AUDIT_ENTITY_TYPES = Object.freeze([
  'BOOKING',
  'PAYMENT_TRANSACTION',
  'INVOICE',
  'USER',
  'BAY',
  'CALENDAR_DAY',
  'SERVICE_TYPE',
  'GARAGE_CONFIG',
  'TECHNICIAN_UNAVAILABILITY',
]);

// Largest details value we store, in bytes of JSON.
export const MAX_DETAILS_BYTES = 2048;

// ERD Section 7: details holds "non-secret changed fields only".
// Each field is a plain value or { from, to }. Nested objects and lists are refused.
const plainValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const detailsSchema = z
  .record(z.string(), z.union([plainValue, z.strictObject({ from: plainValue, to: plainValue })]))
  .refine((details) => Buffer.byteLength(JSON.stringify(details)) <= MAX_DETAILS_BYTES, {
    message: `details must be at most ${MAX_DETAILS_BYTES} bytes`,
  });

// Validate audit events before writing to the database.
const auditSchema = z.object({
  actorType: z.enum(['USER', 'SYSTEM']),
  actorUserId: z.string().uuid().nullish(),
  actorRoleSnapshot: z.string().nullish(),
  action: z.enum(AUDIT_ACTIONS),
  entityType: z.enum(AUDIT_ENTITY_TYPES),
  entityId: z.string().uuid().nullish(),
  fromState: z.string().nullish(),
  toState: z.string().nullish(),
  reason: z.string().nullish(),
  requestId: z.string().uuid().nullish(),
  details: detailsSchema.nullish(),
});

/**
 * Record an audit event in the append-only audit_event table.
 * Supply only non-sensitive audit information.
 * A transaction client can be supplied by the calling service.
 * Changed fields go in the optional details, e.g. { pricePence: { from: 5000, to: 6000 } }.
 * The caller must never put passwords, tokens, codes or card data in it.
 *
 * @param {object} event - Audit event information.
 * @param {object} [db=pool] - Database pool or transaction client.
 * @returns {Promise<void>}
 */
export async function record(event, db = pool) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('Audit logger requires a database query interface');
  }

  const data = auditSchema.parse(event);

  await db.query(
    `INSERT INTO audit_event
      (actor_type, actor_user_id, actor_role_snapshot,
       action, entity_type, entity_id, from_state,
       to_state, reason, request_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      data.actorType,
      data.actorUserId ?? null,
      data.actorRoleSnapshot ?? null,
      data.action,
      data.entityType,
      data.entityId ?? null,
      data.fromState ?? null,
      data.toState ?? null,
      data.reason ?? null,
      data.requestId ?? null,
      data.details ? JSON.stringify(data.details) : null,
    ],
  );
}
