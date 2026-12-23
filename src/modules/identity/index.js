// Public interface of the identity module (Pair 1). Other code imports only from here.
// Only what another part of the app actually uses is published.
export { createRegistrationRouter } from './routes.js';
export { createSignInRouter } from './sign-in-routes.js';
export { createPasswordResetRouter } from './password-reset-routes.js';
export { createChangePasswordRouter } from './change-password-routes.js';
// T-36 (US-AUTH-07): call after saving a new password, in the same transaction
export { endOldCredentials } from './password-change.js';
export { createStaffSignInRouter, holdForSignInCode } from './staff-sign-in-routes.js';
export { createActivationRouter } from './activation-routes.js';
// T-51.3 (Staff account) calls this after the tech admin creates an account
export { sendStaffActivation } from './activation-service.js';
// T-49.3 (US-ACC-02): the accounts module's email change uses these
export {
  checkCurrentPassword,
  confirmEmailChange,
  createEmailChangeToken,
  isEmailInUse,
} from './email-change.js';
