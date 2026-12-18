// US-PUB-02 AC3 [Sec], MS-APP-11: the "come back here after signing in" address.
// Only a relative path on our own site is accepted, so a link such as
// /login?next=https://evil.example cannot send someone to another website (open redirect).

const MAX_LENGTH = 2048;
const CHECK_ORIGIN = 'http://return-path.invalid';

/**
 * Return a safe same-site path to send the user back to, or undefined to use the default.
 * Accepts "/vehicles/new?x=1". Refuses full URLs, "//host", "/\host", backslashes, control
 * characters (browsers drop tabs and newlines, which can hide a "//"), over-long values,
 * non-strings (a repeated ?next= arrives as an array) and the sign-in and sign-out pages.
 * @param {unknown} value The raw `next` value from the query string or the form.
 * @returns {string | undefined} The path and query to redirect to; any #fragment is dropped.
 */
export function safeReturnPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LENGTH) {
    return undefined;
  }
  // Exactly one leading slash: "//evil.example" and "/\evil.example" mean another website.
  if (!value.startsWith('/') || value[1] === '/' || value[1] === '\\') return undefined;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return undefined;

  // Final check: resolved against a dummy origin, it must still be on that origin.
  let url;
  try {
    url = new URL(value, CHECK_ORIGIN);
  } catch {
    return undefined;
  }
  if (url.origin !== CHECK_ORIGIN) return undefined;
  if (url.pathname === '/login' || url.pathname === '/logout') return undefined;
  return url.pathname + url.search;
}
