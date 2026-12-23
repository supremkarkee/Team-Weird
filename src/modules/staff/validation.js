// T-51.3: the staff-account forms (W-39, W-40). The schemas are the allowlist: any other
// field (status, id, password, createdBy...) is dropped by validate() (NFR-SEC-02).
// SUPER_ADMIN and SUPPORT get through here on purpose: accounts-service.js refuses them
// with a 403, which is logged (US-STF-01 AC2, US-STF-03 AC3). Any other role is a 400.
import { z } from 'zod';
import { EMAIL_PATTERN } from '../../shared/validate.js';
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
