const audio = require('./streaming/audio');

describe('streaming test audio helpers', () => {
  const tone = audio.generateTone(2);
  const oneSecond = audio.SAMPLE_RATE;

  test('each channel carries its own tone at the documented level', () => {
    expect(audio.rmsDbfs(tone, 0)).toBeCloseTo(audio.TONE_RMS_DBFS, 1);
    expect(audio.rmsDbfs(tone, 1)).toBeCloseTo(audio.TONE_RMS_DBFS, 1);
    expect(audio.TONE_RMS_DBFS).toBeCloseTo(-15.01, 1);
    expect(audio.dominantFrequency(tone, 0, 0, oneSecond)).toBe(1000);
    expect(audio.dominantFrequency(tone, 1, 0, oneSecond)).toBe(1500);
  });

  test('a clean tone has a very high signal-to-noise ratio on its own channel only', () => {
    expect(audio.toneSnrDb(tone, 0, 0, oneSecond, 1000)).toBeGreaterThan(60);
    expect(audio.toneSnrDb(tone, 1, 0, oneSecond, 1500)).toBeGreaterThan(60);
    expect(audio.toneSnrDb(tone, 0, 0, oneSecond, 1500)).toBeLessThan(-20);
  });

  test('swapped, mono-summed and dead channels all fail the per-channel checks', () => {
    const swapped = Buffer.alloc(tone.length);
    const mono = Buffer.alloc(tone.length);
    const deadRight = Buffer.from(tone);
    for (let frame = 0; frame < tone.length / audio.BYTES_PER_FRAME; frame++) {
      const left = tone.readInt16LE(frame * 4);
      const right = tone.readInt16LE(frame * 4 + 2);
      swapped.writeInt16LE(right, frame * 4);
      swapped.writeInt16LE(left, frame * 4 + 2);
      mono.writeInt16LE((left + right) >> 1, frame * 4);
      mono.writeInt16LE((left + right) >> 1, frame * 4 + 2);
      deadRight.writeInt16LE(0, frame * 4 + 2);
    }
    expect(audio.toneSnrDb(swapped, 0, 0, oneSecond, 1000)).toBeLessThan(40);
    expect(audio.toneSnrDb(mono, 0, 0, oneSecond, 1000)).toBeLessThan(40);
    expect(audio.toneSnrDb(mono, 1, 0, oneSecond, 1500)).toBeLessThan(40);
    expect(audio.rmsDbfs(deadRight, 1)).toBeLessThan(audio.TONE_RMS_DBFS - 10);
  });

  test('added noise lowers the signal-to-noise ratio', () => {
    const noisy = Buffer.from(tone);
    for (let frame = 0; frame < oneSecond; frame++) {
      noisy.writeInt16LE(Math.max(-32768, Math.min(32767, noisy.readInt16LE(frame * 4) + Math.round((Math.random() - 0.5) * 400))), frame * 4);
    }
    const snr = audio.toneSnrDb(noisy, 0, 0, oneSecond, 1000);
    expect(snr).toBeLessThan(40);
    expect(snr).toBeGreaterThan(20);
  });

  test('a dropout is measured as a silent run, and a clean tone has none', () => {
    const damaged = Buffer.from(tone);
    const gapStartFrame = Math.round(0.5 * audio.SAMPLE_RATE);
    const gapFrames = Math.round(0.03 * audio.SAMPLE_RATE);
    damaged.fill(0, gapStartFrame * audio.BYTES_PER_FRAME, (gapStartFrame + gapFrames) * audio.BYTES_PER_FRAME);
    expect(audio.longestSilentRunMilliseconds(damaged, 0, 2 * oneSecond)).toBeCloseTo(30, 0);
    expect(audio.longestSilentRunMilliseconds(tone, 0, 2 * oneSecond)).toBeLessThan(1);
  });

  test('silence has no audible frame and a tone starts at its first loud sample', () => {
    expect(audio.firstAudibleFrame(Buffer.alloc(40000))).toBe(-1);
    expect(audio.firstAudibleFrame(tone)).toBeLessThan(10);
  });

  test('the tone loops without a discontinuity', () => {
    const tenSeconds = audio.generateTone(10);
    expect(tenSeconds.readInt16LE(0)).toBe(0);
    expect(tenSeconds.readInt16LE(2)).toBe(0);
    expect(Math.abs(tenSeconds.readInt16LE(tenSeconds.length - 4))).toBeLessThan(2000); // one sample before a zero crossing
  });
});
