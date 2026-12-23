// Public interface of the identity module (Pair 1). Other code imports only from here.
// Only what another part of the app actually uses is published.
export { createRegistrationRouter } from './routes.js';
export { createSignInRouter } from './sign-in-routes.js';
export {
  createPasswordResetRouter,
  // T-51.3 (US-STF-04): W-06 on the staff portal, for links the tech admin sends
  createStaffPasswordResetRouter,
} from './password-reset-routes.js';
// T-51.3 (US-STF-04): the staff module calls this when the tech admin sends a reset
export { prepareAdminPasswordReset } from './password-reset-service.js';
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
// T-50.3 (US-ACC-03): the accounts module calls these when a customer deletes their account
export {
  lockUserForDeletion,
  anonymiseCustomerUser,
} from './account-deletion.js';
