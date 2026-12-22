// Public interface of the identity module (Pair 1). Other code imports only from here.
// Only what another part of the app actually uses is published.
export { createRegistrationRouter } from './routes.js';
export { createSignInRouter } from './sign-in-routes.js';
export { createStaffSignInRouter, holdForSignInCode } from './staff-sign-in-routes.js';
