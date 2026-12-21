/*
  Audio helpers for the hardware-free streaming test (tests/streaming/).
  Raw PCM here is always 2-channel, signed 16-bit little-endian, 44.1 kHz.
*/

const SAMPLE_RATE = 44100;
const BYTES_PER_FRAME = 4;
const BYTES_PER_SAMPLE = 2;
const FULL_SCALE = 32768;
const SILENCE_FLOOR_DBFS = -90;

// Different tones on the two channels, so a swap, a mono sum or a dead channel is detectable
const LEFT_TONE_HERTZ = 1000;
const RIGHT_TONE_HERTZ = 1500;
const CHANNEL_TONE_HERTZ = [LEFT_TONE_HERTZ, RIGHT_TONE_HERTZ];
const TONE_PEAK_DBFS = -12;
// A sine's RMS is its peak minus 3.01 dB
const TONE_RMS_DBFS = TONE_PEAK_DBFS + 20 * Math.log10(Math.SQRT1_2);

// Both tones complete a whole number of cycles in any whole number of seconds,
// so the buffer loops without a click.
function generateTone(seconds) {
  const frameCount = Math.round(seconds * SAMPLE_RATE);
  const buffer = Buffer.alloc(frameCount * BYTES_PER_FRAME);
  const amplitude = FULL_SCALE * 10 ** (TONE_PEAK_DBFS / 20);
  for (let frame = 0; frame < frameCount; frame++) {
    CHANNEL_TONE_HERTZ.forEach((hertz, channel) => {
      const sample = Math.round(amplitude * Math.sin(2 * Math.PI * hertz * frame / SAMPLE_RATE));
      buffer.writeInt16LE(sample, frame * BYTES_PER_FRAME + channel * BYTES_PER_SAMPLE);
    });
  }
  return buffer;
}

function sampleAt(buffer, frame, channel) {
  return buffer.readInt16LE(frame * BYTES_PER_FRAME + channel * BYTES_PER_SAMPLE);
}

function frameCountOf(buffer) {
  return Math.floor(buffer.length / BYTES_PER_FRAME);
}

// RMS level in dBFS of one channel over frames [startFrame, endFrame)
function rmsDbfs(buffer, channel, startFrame = 0, endFrame = frameCountOf(buffer)) {
  let sumOfSquares = 0;
  for (let frame = startFrame; frame < endFrame; frame++) {
    const sample = sampleAt(buffer, frame, channel) / FULL_SCALE;
    sumOfSquares += sample * sample;
  }
  const meanSquare = sumOfSquares / (endFrame - startFrame);
  return meanSquare <= 0 ? SILENCE_FLOOR_DBFS : Math.max(SILENCE_FLOOR_DBFS, 10 * Math.log10(meanSquare));
}

// Index of the first frame where either channel exceeds `threshold` (-30 dBFS by default), or -1
function firstAudibleFrame(buffer, threshold = 1000) {
  const total = frameCountOf(buffer);
  for (let frame = 0; frame < total; frame++) {
    if (Math.abs(sampleAt(buffer, frame, 0)) > threshold || Math.abs(sampleAt(buffer, frame, 1)) > threshold) return frame;
  }
  return -1;
}

// Longest run of frames where both channels are within `threshold` of zero (-54 dBFS by
// default), in milliseconds. A sine at -12 dBFS spends microseconds there per zero
// crossing; a dropout spends its whole length.
function longestSilentRunMilliseconds(buffer, startFrame, endFrame, threshold = 64) {
  let longest = 0;
  let current = 0;
  for (let frame = startFrame; frame < endFrame; frame++) {
    const quiet = Math.abs(sampleAt(buffer, frame, 0)) < threshold && Math.abs(sampleAt(buffer, frame, 1)) < threshold;
    current = quiet ? current + 1 : 0;
    if (current > longest) longest = current;
  }
  return longest * 1000 / SAMPLE_RATE;
}

// Signal-to-noise ratio in dB of one channel over a window, against a sine at
// `frequencyHertz`: the sine's power (least-squares fit of its amplitude and
// phase) over everything else in the window. Anything off-tone counts as noise,
// including the other channel's tone leaking in.
function toneSnrDb(buffer, channel, startFrame, endFrame, frequencyHertz) {
  const frameCount = endFrame - startFrame;
  let sine = 0;
  let cosine = 0;
  let sumOfSquares = 0;
  for (let frame = startFrame; frame < endFrame; frame++) {
    const sample = sampleAt(buffer, frame, channel) / FULL_SCALE;
    const phase = 2 * Math.PI * frequencyHertz * frame / SAMPLE_RATE;
    sine += sample * Math.sin(phase);
    cosine += sample * Math.cos(phase);
    sumOfSquares += sample * sample;
  }
  const tonePower = (2 / frameCount) * (sine * sine + cosine * cosine) / frameCount;
  const noisePower = Math.max(sumOfSquares / frameCount - tonePower, 1e-12);
  return 10 * Math.log10(Math.max(tonePower, 1e-12) / noisePower);
}

// Strongest frequency of one channel between lowHertz and highHertz, scanned in
// `stepHertz` steps with the Goertzel algorithm
function dominantFrequency(buffer, channel, startFrame, endFrame, { lowHertz = 100, highHertz = 4000, stepHertz = 5 } = {}) {
  let best = { frequencyHertz: 0, power: -1 };
  for (let frequencyHertz = lowHertz; frequencyHertz <= highHertz; frequencyHertz += stepHertz) {
    const coefficient = 2 * Math.cos(2 * Math.PI * frequencyHertz / SAMPLE_RATE);
    let previous = 0;
    let beforePrevious = 0;
    for (let frame = startFrame; frame < endFrame; frame++) {
      const current = sampleAt(buffer, frame, channel) / FULL_SCALE + coefficient * previous - beforePrevious;
      beforePrevious = previous;
      previous = current;
    }
    const power = previous * previous + beforePrevious * beforePrevious - coefficient * previous * beforePrevious;
    if (power > best.power) best = { frequencyHertz, power };
  }
  return best.frequencyHertz;
}

module.exports = {
  SAMPLE_RATE,
  BYTES_PER_FRAME,
  CHANNEL_TONE_HERTZ,
  TONE_RMS_DBFS,
  generateTone,
  frameCountOf,
  rmsDbfs,
  firstAudibleFrame,
  longestSilentRunMilliseconds,
  toneSnrDb,
  dominantFrequency,
};
