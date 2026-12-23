// Public interface of the vehicles module (Pair 1). Other code imports only from here.
// Only what another part of the app actually uses is published.
export { router } from './routes.js';
export { getForStaff, listMyVehicles, lockForBooking } from './service.js';
