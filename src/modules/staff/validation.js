// T-51.3: the staff-account forms (W-39, W-40). The schemas are the allowlist: any other
// field (status, id, password, createdBy...) is dropped by validate() (NFR-SEC-02).
// SUPER_ADMIN and SUPPORT get through here on purpose: accounts-service.js refuses them
// with a 403, which is logged (US-STF-01 AC2, US-STF-03 AC3). Any other role is a 400.
import { z } from 'zod';
import { EMAIL_PATTERN, optional } from '../../shared/validate.js';
import { AUDIT_ACTIONS } from '../../shared/audit.js';
import { SECURITY_EVENT_TYPES } from '../../shared/securityLog.js';
import { MANAGED_ROLES } from './repository.js';

// An enum, not a refine, so the role error shows alongside the name and email errors
const role = z.enum([...MANAGED_ROLES, 'SUPER_ADMIN', 'SUPPORT'], {
  message: 'Choose Technician, Garage admin or Tech admin',
});

// W-40 Create staff account (US-STF-01)
export const createStaffSchema = z.object({
  fullName: z
    .string({ message: 'Enter their full name' })
    .trim()
    .min(2, 'Enter their full name (2 to 100 characters)')
    .max(100, 'Enter their full name (2 to 100 characters)'),
  // Stored in lower case, so one address is one account (as for customers)
  email: z
    .string({ message: 'Enter their work email address' })
    .trim()
    .toLowerCase()
    .pipe(
      z
        .string()
        .max(254, 'Enter a valid email address')
        .regex(EMAIL_PATTERN, 'Enter a valid email address'),
    ),
  role,
});

// W-39 Change role (US-STF-03)
export const changeRoleSchema = z.object({ role });

/** The account ID in the URL: anything else is a 404, before any SQL. */
export const accountIdSchema = z.uuid();

// ---------------------------------------------------------------------------
// T-71.4: W-41 Logs filters (US-STF-05 AC1, EC-50). GET query only. strictObject, as on W-30:
// an unknown or repeated key is an error, not silently ignored.

/** The query keys W-41 understands, so a refused search can show back what was typed. */
export const LOG_FILTER_KEYS = Object.freeze(['tab', 'type', 'user', 'fromDay', 'toDay', 'page']);

const logDay = optional(
  z.iso
    .date('Enter a valid date')
    .refine((value) => !value.startsWith('0000'), 'Enter a valid date'),
);

// The account is found by its email; stored in lower case (see createStaffSchema)
const logUser = optional(
  z
    .string({ message: 'Enter a valid email address' })
    .trim()
    .toLowerCase()
    .pipe(
      z
        .string()
        .max(254, 'Enter a valid email address')
        .regex(EMAIL_PATTERN, 'Enter a valid email address'),
    ),
);

// Page 1 is the newest 50. Capped at 9999 so the offset stays small.
const logPage = optional(
  z
    .string({ message: 'Choose a page' })
    .regex(/^[1-9]\d{0,3}$/, 'Choose a page')
    .transform(Number),
);

const TAB_MESSAGE = 'Choose Security events or Audit events';

function logFiltersSchema(tab, types, typeMessage) {
  return z
    .strictObject(
      {
        // The default tab may be left out; the audit tab must be named
        tab:
          tab === 'security'
            ? optional(z.literal('security', TAB_MESSAGE))
            : z.literal(tab, TAB_MESSAGE),
        type: optional(z.enum(types, typeMessage)),
        user: logUser,
        fromDay: logDay,
        toDay: logDay,
        page: logPage,
      },
      'Use only the log filters',
    )
    .refine((f) => !f.fromDay || !f.toDay || f.fromDay <= f.toDay, {
      path: ['toDay'],
      message: 'End date must not be before start date.',
    });
}

/** W-41 Security events tab, the default. */
export const securityLogSchema = logFiltersSchema(
  'security',
  SECURITY_EVENT_TYPES,
  'Choose a security event type',
);

/** W-41 Audit events tab. */
export const auditLogSchema = logFiltersSchema('audit', AUDIT_ACTIONS, 'Choose an audit action');
