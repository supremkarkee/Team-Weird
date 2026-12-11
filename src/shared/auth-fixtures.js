/**
 * Shared development fixture identities for the authentication stub and seed
 * scripts. This module has no environment checks and does not enable auth.
 */
export const AUTH_FIXTURES = Object.freeze({
  CUSTOMER: Object.freeze({
    id: '00000000-0000-4000-8000-000000000001',
    role: 'CUSTOMER',
    label: 'Customer',
  }),
  TECHNICIAN: Object.freeze({
    id: '00000000-0000-4000-8000-000000000002',
    role: 'TECHNICIAN',
    label: 'Technician',
  }),
  GARAGE_ADMIN: Object.freeze({
    id: '00000000-0000-4000-8000-000000000003',
    role: 'GARAGE_ADMIN',
    label: 'Garage admin',
  }),
  TECH_ADMIN: Object.freeze({
    id: '00000000-0000-4000-8000-000000000004',
    role: 'TECH_ADMIN',
    label: 'Tech admin',
  }),
  SUPER_ADMIN: Object.freeze({
    id: '00000000-0000-4000-8000-000000000005',
    role: 'SUPER_ADMIN',
    label: 'Super admin',
  }),
});
