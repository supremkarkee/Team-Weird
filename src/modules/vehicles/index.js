// Public interface of the vehicles module (Pair 1). Other code imports only from here.
// Only what another part of the app actually uses is published.
export { router } from './routes.js';
export { getForStaff, listMyVehicles, lockForBooking } from './service.js';
// T-50.3 (US-ACC-03): the accounts module calls these when a customer deletes their account
export { lockForOwnerDeletion, archiveForOwnerDeletion } from './service.js';
