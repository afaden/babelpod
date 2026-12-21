/*
  Finds the paired client behind a Socket.IO handshake when authMode is
  'required' (docs/auth-design.md § 2). The token comes from the handshake
  `auth.token`, or else from the babelpod_token cookie. Anything that cannot be
  a token (not a string, empty, over 128 characters) is refused before it is
  hashed. Nothing here logs a token.
*/

const AUTH_COOKIE_NAME = 'babelpod_token';
const MAXIMUM_TOKEN_LENGTH = 128;

function usableToken(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAXIMUM_TOKEN_LENGTH ? value : null;
}

// The first babelpod_token value in a Cookie header, or null.
function tokenFromCookieHeader(cookieHeader) {
  if (typeof cookieHeader !== 'string') return null;
  for (const pair of cookieHeader.split(';')) {
    const separatorIndex = pair.indexOf('=');
    if (separatorIndex === -1) continue;
    if (pair.slice(0, separatorIndex).trim() === AUTH_COOKIE_NAME) return pair.slice(separatorIndex + 1).trim();
  }
  return null;
}

// An explicit auth.token is used on its own, even when invalid: it never falls back to the cookie.
function tokenFromHandshake(handshake) {
  const authToken = handshake?.auth?.token;
  if (authToken !== undefined) return usableToken(authToken);
  return usableToken(tokenFromCookieHeader(handshake?.headers?.cookie));
}

// The paired client ({ id, label, ... }) the handshake's token belongs to, or null.
function clientForHandshake(handshake, clientTokenStore) {
  const token = tokenFromHandshake(handshake);
  return token === null ? null : clientTokenStore.verifyToken(token);
}

module.exports = { AUTH_COOKIE_NAME, MAXIMUM_TOKEN_LENGTH, tokenFromCookieHeader, tokenFromHandshake, clientForHandshake };
