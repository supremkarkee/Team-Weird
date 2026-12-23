// US-ACC-02 AC1: the link from the email-change email (EC-45). Customer portal only, and
// no sign-in needed: the link proves the new inbox. app.js mounts this at /confirm-email
// behind requirePortal('APP'); the app-wide CSRF check runs for every POST first.
import { Router } from 'express';
import { isToken } from './validation.js';
import { confirmNewEmail } from './email-change-service.js';

const VIEW = 'accounts/views/confirm-email.njk';

/**
 * @param {{ securityLog: { record: Function }, sendMail: Function }} deps
 */
export function createConfirmEmailRouter({ securityLog, sendMail }) {
  if (!securityLog || typeof securityLog.record !== 'function') {
    throw new TypeError('The confirm email router needs the security logger');
  }
  if (typeof sendMail !== 'function')
    throw new TypeError('The confirm email router needs sendMail');
  const router = Router();

  // The GET only shows a button, so mail scanners opening the link cannot use it up
  router.get('/', (req, res) => {
    const token = req.query.token;
    if (!isToken(token)) return res.status(400).render(VIEW, { state: 'invalid' });
    return res.render(VIEW, { state: 'confirm', token });
  });

  router.post('/', async (req, res) => {
    const token = req.body.token;
    const changed =
      isToken(token) &&
      (await confirmNewEmail(token, {
        securityLog,
        sendMail,
        request: { ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.id },
      }));
    // Used, expired, unknown, or the address was taken meanwhile: one message (EC-45)
    if (!changed) return res.status(400).render(VIEW, { state: 'invalid' });
    return res.redirect('/confirm-email/done');
  });

  router.get('/done', (req, res) => {
    res.render(VIEW, { state: 'done' });
  });

  return router;
}
