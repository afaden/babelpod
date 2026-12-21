const { createPairingWindow, PAIRING_WINDOW_DURATION_MS } = require('../lib/pairingWindow');

function fakeClock(start = 1000) {
  let time = start;
  const now = () => time;
  now.advance = (milliseconds) => { time += milliseconds; };
  return now;
}

test('starts closed', () => {
  expect(createPairingWindow({ now: fakeClock() }).isOpen()).toBe(false);
});

test('open() opens it for two minutes', () => {
  const now = fakeClock();
  const pairingWindow = createPairingWindow({ now });
  pairingWindow.open();
  expect(PAIRING_WINDOW_DURATION_MS).toBe(120000);
  now.advance(PAIRING_WINDOW_DURATION_MS - 1);
  expect(pairingWindow.isOpen()).toBe(true);
  now.advance(1);
  expect(pairingWindow.isOpen()).toBe(false);
});

test('opening again while open restarts the full duration', () => {
  const now = fakeClock();
  const pairingWindow = createPairingWindow({ now });
  pairingWindow.open();
  now.advance(90000);
  pairingWindow.open();
  now.advance(PAIRING_WINDOW_DURATION_MS - 1);
  expect(pairingWindow.isOpen()).toBe(true);
  now.advance(1);
  expect(pairingWindow.isOpen()).toBe(false);
});

test('close() closes it at once, and it can be opened again', () => {
  const now = fakeClock();
  const pairingWindow = createPairingWindow({ now });
  pairingWindow.open();
  pairingWindow.close();
  expect(pairingWindow.isOpen()).toBe(false);
  pairingWindow.open();
  expect(pairingWindow.isOpen()).toBe(true);
});

test('uses no timers', () => {
  jest.useFakeTimers();
  try {
    createPairingWindow().open();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
