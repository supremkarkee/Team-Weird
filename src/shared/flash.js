export function setFlash(req, type, message) {
  if (!req.session) {
    throw new Error('A session is required to store a flash message.');
  }
  if (typeof type !== 'string' || typeof message !== 'string') {
    throw new TypeError('Flash type and message must be strings.');
  }

  const messages = Array.isArray(req.session.flashMessages)
    ? req.session.flashMessages
    : [];

  messages.push({ type, message });
  req.session.flashMessages = messages;
}

export function consumeFlash(req) {
  if (!req.session) return [];

  const messages = Array.isArray(req.session.flashMessages)
    ? req.session.flashMessages
    : [];

  delete req.session.flashMessages;
  return messages;
}
