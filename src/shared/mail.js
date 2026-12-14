export async function sendMail(email) {
  if (!email || typeof email !== 'object' || Array.isArray(email)) {
    throw new TypeError('Email must be an object.');
  }

  const { to, subject } = email;
  if (typeof to !== 'string' || typeof subject !== 'string') {
    throw new TypeError('Email recipient and subject must be strings.');
  }

  console.info('[mail stub] Email would be sent', { to, subject });
}
