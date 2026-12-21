// Software input gain and level metering for the raw capture stream
// (2-channel signed 16-bit little-endian PCM). Pure sample math plus a
// Transform that applies it, so it can be unit tested without hardware.
const stream = require('stream');

const MINIMUM_INPUT_GAIN_DB = 0;
const MAXIMUM_INPUT_GAIN_DB = 42;
const DEFAULT_INPUT_GAIN_DB = 0;
const LEVEL_FLOOR_DB = -90;
const BYTES_PER_SAMPLE = 2;
// Gain changes glide over this many samples (about 30 ms of 44.1 kHz stereo)
// so a slider drag does not click.
const GAIN_RAMP_SAMPLES = 2646;

function clampInputGainDb(db) {
  return Math.min(MAXIMUM_INPUT_GAIN_DB, Math.max(MINIMUM_INPUT_GAIN_DB, db));
}

// Round to 0.1 dB so values stay tidy in config and on the wire.
function normalizeInputGainDb(db) {
  return Math.round(clampInputGainDb(db) * 10) / 10;
}

function decibelsToLinearGain(db) {
  return Math.pow(10, db / 20);
}

// Multiplies every sample in `samples` (whole samples only, even byte length)
// and clips to the int16 range. Unity gain returns the very same buffer.
function applyGain(samples, linearGain) {
  if (linearGain === 1) return samples;
  const output = Buffer.allocUnsafe(samples.length);
  for (let offset = 0; offset < samples.length; offset += BYTES_PER_SAMPLE) {
    const scaled = Math.round(samples.readInt16LE(offset) * linearGain);
    output.writeInt16LE(scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled, offset);
  }
  return output;
}

// Like applyGain, but the gain moves linearly from `startGain` (exclusive) to
// `endGain` (reached on the last sample).
function applyGainRamp(samples, startGain, endGain) {
  const output = Buffer.allocUnsafe(samples.length);
  const sampleCount = samples.length / BYTES_PER_SAMPLE;
  const step = (endGain - startGain) / sampleCount;
  let gain = startGain;
  for (let offset = 0; offset < samples.length; offset += BYTES_PER_SAMPLE) {
    gain += step;
    const scaled = Math.round(samples.readInt16LE(offset) * gain);
    output.writeInt16LE(scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled, offset);
  }
  return output;
}

// Peak and sum of squares (full scale = 1.0) of whole samples in `samples`.
function measureSamples(samples) {
  let peak = 0;
  let sumOfSquares = 0;
  const sampleCount = Math.floor(samples.length / BYTES_PER_SAMPLE);
  for (let index = 0; index < sampleCount; index++) {
    const sample = samples.readInt16LE(index * BYTES_PER_SAMPLE) / 32768;
    const magnitude = sample < 0 ? -sample : sample;
    if (magnitude > peak) peak = magnitude;
    sumOfSquares += sample * sample;
  }
  return { peak, sumOfSquares, sampleCount };
}

function linearToDecibels(level) {
  if (level <= 0) return LEVEL_FLOOR_DB;
  return Math.max(LEVEL_FLOOR_DB, Math.round(20 * Math.log10(level) * 10) / 10);
}

// Applies gain to a PCM stream. A chunk can end in the middle of a sample, so
// a trailing odd byte is carried over and prepended to the next chunk.
// Level meter readings (dBFS after gain) are reported through `onLevel` at most
// once per `levelIntervalMs`, and only measured while `shouldMeasureLevel()`.
class InputGainTransform extends stream.Transform {
  constructor({ onLevel = () => {}, shouldMeasureLevel = () => true, levelIntervalMs = 200, now = Date.now } = {}) {
    super();
    this.linearGain = decibelsToLinearGain(DEFAULT_INPUT_GAIN_DB);
    this.targetGain = this.linearGain;
    this.rampSamplesRemaining = 0;
    this.leftoverByte = null;
    this.onLevel = onLevel;
    this.shouldMeasureLevel = shouldMeasureLevel;
    this.levelIntervalMs = levelIntervalMs;
    this.now = now;
    this.resetLevelWindow();
  }

  // Glides from the current gain to the new one; a change arriving mid-ramp
  // restarts the glide from wherever the gain has got to.
  // `immediate` skips the glide, for the initial value before audio flows.
  setGainDb(db, { immediate = false } = {}) {
    this.targetGain = decibelsToLinearGain(clampInputGainDb(db));
    if (immediate) this.linearGain = this.targetGain;
    this.rampSamplesRemaining = this.targetGain === this.linearGain ? 0 : GAIN_RAMP_SAMPLES;
  }

  applyCurrentGain(data) {
    if (this.rampSamplesRemaining === 0) return applyGain(data, this.linearGain);
    const dataSamples = data.length / BYTES_PER_SAMPLE;
    const rampSamples = Math.min(dataSamples, this.rampSamplesRemaining);
    const rampEndGain = rampSamples === this.rampSamplesRemaining
      ? this.targetGain
      : this.linearGain + (this.targetGain - this.linearGain) * (rampSamples / this.rampSamplesRemaining);
    const rampBytes = rampSamples * BYTES_PER_SAMPLE;
    const rampedPart = applyGainRamp(data.subarray(0, rampBytes), this.linearGain, rampEndGain);
    this.linearGain = rampEndGain;
    this.rampSamplesRemaining -= rampSamples;
    if (rampBytes === data.length) return rampedPart;
    return Buffer.concat([rampedPart, applyGain(data.subarray(rampBytes), this.linearGain)]);
  }

  // Forget a carried byte, e.g. when the input device changes.
  resetStream() {
    this.leftoverByte = null;
  }

  resetLevelWindow() {
    this.windowPeak = 0;
    this.windowSumOfSquares = 0;
    this.windowSampleCount = 0;
    this.windowStartedAt = this.now();
  }

  _transform(chunk, encoding, callback) {
    let data = chunk;
    if (this.leftoverByte) {
      data = Buffer.concat([this.leftoverByte, chunk]);
      this.leftoverByte = null;
    }
    const wholeSampleBytes = data.length - (data.length % BYTES_PER_SAMPLE);
    if (wholeSampleBytes !== data.length) {
      this.leftoverByte = Buffer.from(data.subarray(wholeSampleBytes));
      data = data.subarray(0, wholeSampleBytes);
    }

    const output = this.applyCurrentGain(data);
    if (this.shouldMeasureLevel()) this.accumulateLevel(output);
    callback(null, output);
  }

  accumulateLevel(samples) {
    const { peak, sumOfSquares, sampleCount } = measureSamples(samples);
    if (peak > this.windowPeak) this.windowPeak = peak;
    this.windowSumOfSquares += sumOfSquares;
    this.windowSampleCount += sampleCount;
    if (this.now() - this.windowStartedAt < this.levelIntervalMs || this.windowSampleCount === 0) return;
    this.onLevel({
      peakDb: linearToDecibels(this.windowPeak),
      rmsDb: linearToDecibels(Math.sqrt(this.windowSumOfSquares / this.windowSampleCount))
    });
    this.resetLevelWindow();
  }
}

module.exports = {
  MINIMUM_INPUT_GAIN_DB,
  MAXIMUM_INPUT_GAIN_DB,
  DEFAULT_INPUT_GAIN_DB,
  LEVEL_FLOOR_DB,
  clampInputGainDb,
  normalizeInputGainDb,
  decibelsToLinearGain,
  GAIN_RAMP_SAMPLES,
  applyGain,
  applyGainRamp,
  measureSamples,
  linearToDecibels,
  InputGainTransform
};
