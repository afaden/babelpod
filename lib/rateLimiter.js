/*
  A sliding-window request limiter: at most `limit` accepted requests in any
  `intervalMilliseconds`. Refused requests are not counted, so a client that
  keeps retrying is let in as soon as the oldest accepted request ages out.
  It keeps at most `limit` timestamps, so its memory is bounded.
*/

function createRateLimiter({ limit, intervalMilliseconds, now = Date.now }) {
  const acceptedAt = [];

  // { allowed: true } and the request is counted, or
  // { allowed: false, retryAfterSeconds } (at least 1).
  function tryAcquire() {
    const currentTime = now();
    while (acceptedAt.length > 0 && currentTime - acceptedAt[0] >= intervalMilliseconds) acceptedAt.shift();
    if (acceptedAt.length >= limit) {
      const retryAfterMilliseconds = acceptedAt[0] + intervalMilliseconds - currentTime;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMilliseconds / 1000)) };
    }
    acceptedAt.push(currentTime);
    return { allowed: true };
  }

  return { tryAcquire };
}

module.exports = { createRateLimiter };
