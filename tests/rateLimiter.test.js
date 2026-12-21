const { createRateLimiter } = require('../lib/rateLimiter');

function fakeClock(start = 0) {
  let time = start;
  const now = () => time;
  now.advance = (milliseconds) => { time += milliseconds; };
  return now;
}

test('allows the limit, then refuses with the seconds until the oldest request ages out', () => {
  const now = fakeClock();
  const limiter = createRateLimiter({ limit: 5, intervalMilliseconds: 60000, now });
  for (let request = 0; request < 5; request += 1) {
    expect(limiter.tryAcquire()).toEqual({ allowed: true });
    now.advance(1000);
  }
  expect(limiter.tryAcquire()).toEqual({ allowed: false, retryAfterSeconds: 55 });
  now.advance(54999);
  expect(limiter.tryAcquire()).toEqual({ allowed: false, retryAfterSeconds: 1 });
  now.advance(1);
  expect(limiter.tryAcquire()).toEqual({ allowed: true });
  expect(limiter.tryAcquire()).toEqual({ allowed: false, retryAfterSeconds: 1 });
});

test('refused requests are not counted', () => {
  const now = fakeClock();
  const limiter = createRateLimiter({ limit: 1, intervalMilliseconds: 60000, now });
  expect(limiter.tryAcquire().allowed).toBe(true);
  for (let request = 0; request < 10; request += 1) expect(limiter.tryAcquire().allowed).toBe(false);
  now.advance(60000);
  expect(limiter.tryAcquire().allowed).toBe(true);
});
