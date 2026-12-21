/*
  POST /api/pair (docs/auth-design.md § 3, API.md § Authentication). Runs after
  the Host and Origin checks. With authMode 'required' a token is issued only
  while the pairing window is open, and issuing one closes it; with 'off'
  pairing is always open. Only requests that could get a token (valid, and not
  refused for a closed window) count against one global rate limit (5 a
  minute), so a client polling while it waits for the button cannot lock the
  route. The token goes back in the JSON body and in an HttpOnly cookie, and is
  never logged.
*/

const express = require('express');
const { TooManyClientsError } = require('./clientTokens');
const { AUTH_COOKIE_NAME } = require('./clientAuthentication');
const { createRateLimiter } = require('./rateLimiter');

const PAIRING_REQUEST_LIMIT = 5;
const PAIRING_REQUEST_INTERVAL_MS = 60 * 1000;
const PAIRING_BODY_LIMIT = '1kb';
// Ten years: the cookie lasts until the client is revoked.
const AUTH_COOKIE_MAX_AGE_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const MESSAGES = {
  rateLimited: 'Too many pairing requests. Wait a minute, then try again.',
  closed: 'Pairing is closed. Press the button on your AirSpin, then try again.',
  notJson: 'Send a JSON object, with Content-Type: application/json.',
  badLabel: 'label must be a string.',
  tooLarge: 'The request body is too large.',
  tooManyClients: 'Too many paired clients. Remove one in settings first.',
  failed: 'Pairing failed.',
};

// onClientCreated runs after each pairing, so connected clients can be sent the new list.
function createPairingRouter({ clientTokenStore, pairingWindow, authMode, log, onClientCreated = () => {}, now = Date.now }) {
  const router = express.Router();
  const limiter = createRateLimiter({ limit: PAIRING_REQUEST_LIMIT, intervalMilliseconds: PAIRING_REQUEST_INTERVAL_MS, now });

  const sendError = (response, status, message) => response.status(status).json({ error: message });

  router.use('/api/pair', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/api/pair', express.json({ limit: PAIRING_BODY_LIMIT }), (request, response) => {
    const body = request.body;
    if (!request.is('application/json') || body === null || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(response, 400, MESSAGES.notJson);
    }
    if (body.label !== undefined && typeof body.label !== 'string') return sendError(response, 400, MESSAGES.badLabel);
    // From here to createClient runs synchronously, after the body has
    // arrived, so two requests in one window cannot both get a token.
    const pairingRequired = authMode() === 'required';
    if (pairingRequired && !pairingWindow.isOpen()) return sendError(response, 403, MESSAGES.closed);
    const decision = limiter.tryAcquire();
    if (!decision.allowed) {
      response.set('Retry-After', String(decision.retryAfterSeconds));
      return sendError(response, 429, MESSAGES.rateLimited);
    }

    let client;
    try {
      client = clientTokenStore.createClient(body.label);
    } catch (error) {
      if (error instanceof TooManyClientsError) return sendError(response, 409, MESSAGES.tooManyClients);
      log.error(`Pairing failed: ${error.message}`);
      return sendError(response, 500, MESSAGES.failed);
    }
    if (pairingRequired) {
      pairingWindow.close();
      log.info('Pairing window closed: a client paired');
    }
    response.cookie(AUTH_COOKIE_NAME, client.token, { httpOnly: true, sameSite: 'strict', path: '/', maxAge: AUTH_COOKIE_MAX_AGE_MS });
    response.json({ id: client.id, token: client.token, label: client.label });
    onClientCreated();
  });

  // Body parser errors: too large, malformed JSON, unsupported charset.
  router.use('/api/pair', (error, request, response, next) => {
    if (error.type === 'entity.too.large') return sendError(response, 413, MESSAGES.tooLarge);
    if (error.status >= 400 && error.status < 500) return sendError(response, 400, MESSAGES.notJson);
    log.error(`Pairing request failed: ${error.message}`);
    sendError(response, 500, MESSAGES.failed);
  });

  return router;
}

module.exports = { createPairingRouter, PAIRING_REQUEST_LIMIT, AUTH_COOKIE_MAX_AGE_MS };
