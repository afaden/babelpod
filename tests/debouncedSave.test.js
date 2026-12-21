const { createDebouncedSave } = require('../lib/debouncedSave');

describe('createDebouncedSave', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('saves only the latest value, once, after the delay since the last change', () => {
    const save = jest.fn();
    const debounced = createDebouncedSave(save, 500);
    debounced.schedule(1);
    jest.advanceTimersByTime(400);
    debounced.schedule(2);
    jest.advanceTimersByTime(400);
    debounced.schedule(3);
    jest.advanceTimersByTime(499);
    expect(save).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(3);
    jest.advanceTimersByTime(5000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  test('flush saves immediately and cancels the timer', () => {
    const save = jest.fn();
    const debounced = createDebouncedSave(save, 500);
    debounced.schedule(7);
    debounced.flush();
    expect(save).toHaveBeenCalledWith(7);
    jest.advanceTimersByTime(1000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  test('flush with nothing pending does nothing, and a falsy value still saves', () => {
    const save = jest.fn();
    const debounced = createDebouncedSave(save, 500);
    debounced.flush();
    expect(save).not.toHaveBeenCalled();
    debounced.schedule(0);
    debounced.flush();
    expect(save).toHaveBeenCalledWith(0);
  });
});
