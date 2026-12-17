// T-27.1: security emails (verification, codes, reset, activation) sent through
// nodemailer. Locally the SMTP server is Mailpit (docker-compose `mail`), which
// catches every email; nothing leaves the machine. US-AUTH-01, NFR-SEC-11.
//
// Rules:
// - Every link in an email is built here from the configured APP_BASE_URL or
//   STAFF_BASE_URL, never from the request's Host header (anyone can fake it).
// - Email bodies are never logged: they carry codes and single-use links.
// - SMTP settings and any credentials come from environment configuration only.
import nodemailer from 'nodemailer';
import { config } from '../config/index.js';

const ADDRESS = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;
const NAMED_ADDRESS = /^[^<>\r\n"]{1,100} <([^<>\r\n]+)>$/;
const LINE_BREAK = /[\r\n]/;
const MAX_SUBJECT = 200;
const MAX_TEXT = 20_000;

/** Sending failed. Carries no SMTP response, address or body. */
export class MailError extends Error {
  constructor() {
    super('Email could not be sent');
    this.name = 'MailError';
  }
}

function isAddress(value) {
  return typeof value === 'string' && value.length <= 254 && ADDRESS.test(value);
}

/** MAIL_FROM may be `no-reply@garage.test` or `Garage <no-reply@garage.test>`. */
function isFromAddress(value) {
  if (typeof value !== 'string' || LINE_BREAK.test(value)) return false;
  if (isAddress(value)) return true;
  const named = NAMED_ADDRESS.exec(value);
  return named !== null && isAddress(named[1]);
}

/**
 * Build an absolute link for an email from a configured base URL.
 * @param {string|URL} baseUrl APP_BASE_URL or STAFF_BASE_URL from config, never request data.
 * @param {string} path A path on our own site, starting with a single `/`.
 * @param {Record<string, string>} [params] Query parameters, e.g. `{ token }`.
 * @returns {string}
 */
export function buildLink(baseUrl, path, params = {}) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new TypeError('Base URL must be an http(s) origin without credentials');
  }
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    LINE_BREAK.test(path)
  ) {
    throw new TypeError('Email links take a path on our own site, starting with "/"');
  }
  const url = new URL(path, base.origin);
  if (url.origin !== base.origin) {
    throw new TypeError('Email links must stay on the configured site');
  }
  for (const [name, value] of Object.entries(params)) {
    if (typeof value !== 'string') throw new TypeError('Link parameters must be strings');
    url.searchParams.set(name, value);
  }
  return url.href;
}

/** Link on the customer portal (APP_BASE_URL), e.g. `appLink('/verify-email', { token })`. */
export function appLink(path, params) {
  return buildLink(config.appBaseUrl, path, params);
}

/** Link on the staff portal (STAFF_BASE_URL), e.g. `staffLink('/activate', { token })`. */
export function staffLink(path, params) {
  return buildLink(config.staffBaseUrl, path, params);
}

function checkEmail(email) {
  if (!email || typeof email !== 'object' || Array.isArray(email)) {
    throw new TypeError('Email must be an object.');
  }
  const { to, subject, text } = email;
  // One plain recipient only: no lists, display names or header injection.
  if (!isAddress(to)) throw new TypeError('Email recipient must be one email address.');
  if (
    typeof subject !== 'string' ||
    subject.trim() === '' ||
    subject.length > MAX_SUBJECT ||
    LINE_BREAK.test(subject)
  ) {
    throw new TypeError('Email subject must be one line of at most 200 characters.');
  }
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT) {
    throw new TypeError('Email text must be a non-empty string.');
  }
  // Plain text only: no HTML, attachments or extra headers can be passed through.
  return { to, subject, text };
}

/**
 * Create a mailer from configuration. Nothing connects until the first send.
 * @param {object} options
 * @param {string} options.from MAIL_FROM.
 * @param {string} [options.host] SMTP_HOST (`mail` in docker compose).
 * @param {number} [options.port] SMTP_PORT (1025 for Mailpit).
 * @param {string} [options.user] SMTP_USER, only if the server needs a login.
 * @param {string} [options.password] SMTP_PASSWORD, only with SMTP_USER.
 * @param {{ sendMail: Function }} [options.transport] Injectable transport for tests.
 * @returns {{ send: (email: { to: string, subject: string, text: string }) => Promise<void> }}
 */
export function createMailer({ from, host, port, user, password, transport } = {}) {
  if (!isFromAddress(from)) {
    throw new TypeError('MAIL_FROM must be an email address, optionally "Name <address>".');
  }
  let mailTransport = transport;
  if (mailTransport === undefined) {
    if (typeof host !== 'string' || host === '' || !Number.isInteger(port) || port < 1) {
      throw new TypeError('SMTP_HOST and SMTP_PORT must be set to send email.');
    }
    mailTransport = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: user ? { user, pass: password } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }
  if (!mailTransport || typeof mailTransport.sendMail !== 'function') {
    throw new TypeError('Mail transport must have a sendMail function.');
  }

  return Object.freeze({
    async send(email) {
      const message = checkEmail(email);
      try {
        await mailTransport.sendMail({ from, ...message });
      } catch {
        // The SMTP error can contain addresses or server details: drop it.
        throw new MailError();
      }
    },
  });
}

let defaultMailer;

/**
 * Send one plain-text security email using the configured SMTP server.
 * Build any link in `text` with appLink() or staffLink().
 * @param {{ to: string, subject: string, text: string }} email
 * @returns {Promise<void>} Rejects with TypeError for bad input or MailError if sending fails.
 */
export async function sendMail(email) {
  defaultMailer ??= createMailer(config.smtp);
  return defaultMailer.send(email);
}
