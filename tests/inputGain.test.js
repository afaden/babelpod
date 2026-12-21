const {
  clampInputGainDb,
  normalizeInputGainDb,
  decibelsToLinearGain,
  applyGain,
  applyGainRamp,
  GAIN_RAMP_SAMPLES,
  linearToDecibels,
  InputGainTransform
} = require('../lib/inputGain');

function samplesToBuffer(samples) {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer;
}

function bufferToSamples(buffer) {
  const samples = [];
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) samples.push(buffer.readInt16LE(offset));
  return samples;
}

async function runThrough(transform, chunks) {
  const outputs = [];
  transform.on('data', (data) => outputs.push(data));
  for (const chunk of chunks) transform.write(chunk);
  transform.end();
  await new Promise((resolve) => transform.on('end', resolve));
  return outputs;
}

describe('input gain helpers', () => {
  test('clamps to 0..42 dB and rounds to 0.1 dB', () => {
    expect(clampInputGainDb(-3)).toBe(0);
    expect(clampInputGainDb(99)).toBe(42);
    expect(normalizeInputGainDb(12.34)).toBe(12.3);
  });

  test('converts decibels to linear gain', () => {
    expect(decibelsToLinearGain(0)).toBe(1);
    expect(decibelsToLinearGain(20)).toBeCloseTo(10, 10);
    expect(decibelsToLinearGain(6.0206)).toBeCloseTo(2, 3);
  });

  test('level floor is -90 dBFS', () => {
    expect(linearToDecibels(0)).toBe(-90);
    expect(linearToDecibels(1e-9)).toBe(-90);
    expect(linearToDecibels(1)).toBe(0);
    expect(linearToDecibels(0.1)).toBe(-20);
  });
});

describe('applyGain', () => {
  test('unity gain returns the same buffer without copying', () => {
    const input = samplesToBuffer([1, -2, 3]);
    expect(applyGain(input, 1)).toBe(input);
  });

  test('multiplies samples, leaving the input untouched', () => {
    const input = samplesToBuffer([100, -100, 0, 7]);
    expect(bufferToSamples(applyGain(input, 2))).toEqual([200, -200, 0, 14]);
    expect(bufferToSamples(input)).toEqual([100, -100, 0, 7]);
  });

  test('clips at both rails instead of wrapping', () => {
    const input = samplesToBuffer([20000, -20000, 32767, -32768]);
    expect(bufferToSamples(applyGain(input, 4))).toEqual([32767, -32768, 32767, -32768]);
  });

  test('zero gain with a negative-sample input yields silence', () => {
    expect(bufferToSamples(applyGain(samplesToBuffer([-5, 5]), 0))).toEqual([0, 0]);
  });
});

describe('InputGainTransform', () => {
  test('applies gain across chunks that split a sample, carrying the odd byte', async () => {
    const whole = samplesToBuffer([1000, -1000, 2000, -2000]);
    const transform = new InputGainTransform();
    transform.setGainDb(6.0206, { immediate: true }); // x2
    const outputs = await runThrough(transform, [whole.subarray(0, 3), whole.subarray(3, 4), whole.subarray(4)]);
    expect(bufferToSamples(Buffer.concat(outputs))).toEqual([2000, -2000, 4000, -4000]);
    outputs.forEach((output) => expect(output.length % 2).toBe(0));
  });

  test('unity gain passes samples through unchanged, even split mid-sample', async () => {
    const whole = samplesToBuffer([5, -6, 7]);
    const transform = new InputGainTransform();
    const outputs = await runThrough(transform, [whole.subarray(0, 5), whole.subarray(5)]);
    expect(Buffer.concat(outputs).equals(whole)).toBe(true);
  });

  test('unity gain on whole-sample chunks does not copy', async () => {
    const chunk = samplesToBuffer([1, 2, 3, 4]);
    const [output] = await runThrough(new InputGainTransform(), [chunk]);
    expect(output.buffer).toBe(chunk.buffer);
  });

  test('resetStream drops a carried byte from the previous input', async () => {
    const transform = new InputGainTransform();
    const outputs = [];
    transform.on('data', (data) => outputs.push(data));
    transform.write(Buffer.from([0x01, 0x02, 0x03]));
    await new Promise((resolve) => setImmediate(resolve));
    transform.resetStream();
    transform.write(samplesToBuffer([9]));
    transform.end();
    await new Promise((resolve) => transform.on('end', resolve));
    expect(bufferToSamples(Buffer.concat(outputs))).toEqual([0x0201, 9]);
  });

  test('reports peak and RMS after gain at most once per interval', async () => {
    let clock = 0;
    const levels = [];
    const transform = new InputGainTransform({ onLevel: (level) => levels.push(level), levelIntervalMs: 200, now: () => clock });
    transform.setGainDb(6.0206, { immediate: true });
    const chunk = samplesToBuffer([3277, -3277, 3277, -3277]); // 0.1 full scale, x2 = 0.2
    transform.on('data', () => {});
    transform.write(chunk);
    clock = 100;
    transform.write(chunk);
    expect(levels).toHaveLength(0);
    clock = 250;
    transform.write(chunk);
    transform.end();
    await new Promise((resolve) => transform.on('end', resolve));
    expect(levels).toHaveLength(1);
    expect(levels[0].peakDb).toBeCloseTo(-14, 0);
    expect(levels[0].rmsDb).toBeCloseTo(-14, 0);
  });

  test('silence reads as the -90 dBFS floor', async () => {
    let clock = 0;
    const levels = [];
    const transform = new InputGainTransform({ onLevel: (level) => levels.push(level), now: () => clock });
    transform.on('data', () => {});
    clock = 500;
    transform.write(samplesToBuffer([0, 0, 0, 0]));
    transform.end();
    await new Promise((resolve) => transform.on('end', resolve));
    expect(levels).toEqual([{ peakDb: -90, rmsDb: -90 }]);
  });

  test('does not measure when nothing is listening', async () => {
    const levels = [];
    const transform = new InputGainTransform({ onLevel: (level) => levels.push(level), shouldMeasureLevel: () => false, now: () => 10000 });
    transform.on('data', () => {});
    transform.write(samplesToBuffer([1000, 1000]));
    transform.end();
    await new Promise((resolve) => transform.on('end', resolve));
    expect(levels).toEqual([]);
  });
});

describe('gain ramp', () => {
  const constantSamples = (count, value) => samplesToBuffer(new Array(count).fill(value));

  test('applyGainRamp moves linearly and ends on the target gain', () => {
    const output = bufferToSamples(applyGainRamp(constantSamples(100, 1000), 1, 2));
    expect(output[99]).toBe(2000);
    for (let index = 1; index < output.length; index++) expect(output[index]).toBeGreaterThanOrEqual(output[index - 1]);
    expect(output[0]).toBeGreaterThan(1000);
  });

  test('a gain change ramps monotonically across chunks, reaches the target, then holds', () => {
    const transform = new InputGainTransform();
    const target = 4;
    transform.setGainDb(20 * Math.log10(target));
    const collected = [];
    transform.on('data', (data) => collected.push(...bufferToSamples(data)));
    for (let chunk = 0; chunk < 5; chunk++) transform.write(constantSamples(1000, 1000));
    transform.end();
    expect(collected.length).toBe(5000);
    for (let index = 1; index < collected.length; index++) expect(collected[index]).toBeGreaterThanOrEqual(collected[index - 1]);
    expect(collected[0]).toBeLessThan(1100);
    expect(collected[GAIN_RAMP_SAMPLES - 1]).toBeCloseTo(4000, -1);
    expect(collected[4999]).toBe(4000);
    expect(transform.linearGain).toBeCloseTo(target, 10);
  });

  test('a new target mid-ramp continues from the current gain without a jump', () => {
    const transform = new InputGainTransform();
    transform.setGainDb(20); // x10
    const first = bufferToSamples(transform.applyCurrentGain(constantSamples(1000, 1000)));
    const gainMidRamp = transform.linearGain;
    expect(gainMidRamp).toBeGreaterThan(1);
    expect(gainMidRamp).toBeLessThan(10);
    transform.setGainDb(0); // back down to x1
    const second = bufferToSamples(transform.applyCurrentGain(constantSamples(1000, 1000)));
    expect(Math.abs(second[0] - first[999])).toBeLessThan(20);
    for (let index = 1; index < second.length; index++) expect(second[index]).toBeLessThanOrEqual(second[index - 1]);
    transform.applyCurrentGain(constantSamples(2000, 1000));
    expect(transform.linearGain).toBe(1);
  });

  test('without a ramp in progress unity gain still returns the same buffer', () => {
    const transform = new InputGainTransform();
    const input = constantSamples(10, 5);
    expect(transform.applyCurrentGain(input)).toBe(input);
  });
});
