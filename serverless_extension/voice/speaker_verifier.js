/**
 * SkyDiveLite Serverless — Pure-JS Speaker Verification & Noise Filter Engine
 * Zero-dependency acoustic feature extraction, room noise calibration,
 * speaker enrollment, and utterance verification on 16 kHz mono PCM.
 */

export const SAMPLE_RATE = 16000;
export const FFT_SIZE = 512;
export const HOP_SIZE = 256;
export const NUM_MEL_FILTERS = 26;
export const NUM_MFCC = 12; // C1..C12 (excludes C0 raw loudness)
export const MIN_ENROLL_VOICED_FRAMES = 12;
export const MIN_VERIFY_VOICED_FRAMES = 2;
export const STRICTNESS_THRESHOLDS = Object.freeze({
  relaxed: 65,
  balanced: 76,
  strict: 84,
});

// Precomputed Hann window & Radix-2 FFT tables for 512-point FFT
const HANN = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) {
  HANN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
}

const BIT_REV = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 9; b += 1) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = r;
}

const COS_TABLE = new Float64Array(FFT_SIZE / 2);
const SIN_TABLE = new Float64Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i += 1) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

// DCT-II matrix for C1..C12 over 26 Mel filterbanks
const DCT_MATRIX = Array.from({ length: NUM_MFCC }, (_, kIdx) => {
  const k = kIdx + 1; // Skip C0
  const row = new Float64Array(NUM_MEL_FILTERS);
  for (let m = 0; m < NUM_MEL_FILTERS; m += 1) {
    row[m] = Math.cos((Math.PI * k * (m + 0.5)) / NUM_MEL_FILTERS);
  }
  return row;
});

const _melCache = new Map();

function hzToMel(hz) {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel) {
  return 700 * (10 ** (mel / 2595) - 1);
}

function getMelFilterbank(sampleRate) {
  if (_melCache.has(sampleRate)) return _melCache.get(sampleRate);
  const numBins = FFT_SIZE / 2 + 1;
  const binHz = sampleRate / FFT_SIZE;
  const lowMel = hzToMel(85);
  const highMel = hzToMel(Math.min(3800, sampleRate / 2));
  const points = new Float64Array(NUM_MEL_FILTERS + 2);
  for (let i = 0; i < points.length; i += 1) {
    points[i] = melToHz(lowMel + ((highMel - lowMel) * i) / (NUM_MEL_FILTERS + 1));
  }
  const filters = Array.from({ length: NUM_MEL_FILTERS }, (_, m) => {
    const fLeft = points[m];
    const fCenter = points[m + 1];
    const fRight = points[m + 2];
    const weights = new Float64Array(numBins);
    let weightSum = 0;
    for (let k = 1; k < numBins; k += 1) {
      const freq = k * binHz;
      if (freq > fLeft && freq < fCenter) {
        weights[k] = (freq - fLeft) / (fCenter - fLeft);
      } else if (freq >= fCenter && freq < fRight) {
        weights[k] = (fRight - freq) / (fRight - fCenter);
      }
      weightSum += weights[k];
    }
    // Ensure narrow low-frequency Mel bands always sample the nearest FFT bin.
    if (weightSum === 0) {
      const nearest = Math.max(1, Math.min(numBins - 1, Math.round(fCenter / binHz)));
      weights[nearest] = 1;
    }
    return weights;
  });
  _melCache.set(sampleRate, filters);
  return filters;
}

function powerSpectrum512(windowed) {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    re[BIT_REV[i]] = windowed[i];
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let j = 0; j < half; j += 1) {
        const tw = j * step;
        const c = COS_TABLE[tw];
        const s = SIN_TABLE[tw];
        const even = start + j;
        const odd = even + half;
        const tRe = c * re[odd] - s * im[odd];
        const tIm = s * re[odd] + c * im[odd];
        re[odd] = re[even] - tRe;
        im[odd] = im[even] - tIm;
        re[even] += tRe;
        im[even] += tIm;
      }
    }
  }
  const power = new Float64Array(FFT_SIZE / 2 + 1);
  for (let k = 0; k <= FFT_SIZE / 2; k += 1) {
    power[k] = re[k] * re[k] + im[k] * im[k];
  }
  return power;
}

export function toFloat32Samples(input) {
  if (!input) return new Float32Array(0);
  if (input instanceof Float32Array) return input;
  if (input instanceof Int16Array) {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) out[i] = input[i] / 32768;
    return out;
  }
  if (ArrayBuffer.isView(input) && !(input instanceof Int16Array)) {
    const view = new Int16Array(input.buffer, input.byteOffset, Math.floor(input.byteLength / 2));
    return toFloat32Samples(view);
  }
  if (input instanceof ArrayBuffer) {
    return toFloat32Samples(new Int16Array(input));
  }
  if (Array.isArray(input)) {
    if (input.length === 0) return new Float32Array(0);
    if (typeof input[0] === "number") return Float32Array.from(input);
    const converted = input.map((chunk) => toFloat32Samples(chunk));
    let total = 0;
    for (const c of converted) total += c.length;
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of converted) {
      merged.set(c, offset);
      offset += c.length;
    }
    return merged;
  }
  return new Float32Array(0);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, p * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function round(val, decimals = 4) {
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
}

export function extractFrameFeatures(frame, sampleRate = SAMPLE_RATE) {
  const samples = toFloat32Samples(frame);
  const buf = new Float64Array(FFT_SIZE);
  const count = Math.min(FFT_SIZE, samples.length);
  let sum = 0;
  let sumSq = 0;
  let crossings = 0;

  for (let i = 0; i < count; i += 1) {
    const s = samples[i];
    buf[i] = s;
    sum += s;
    sumSq += s * s;
    if (i > 0 && ((s >= 0 && samples[i - 1] < 0) || (s < 0 && samples[i - 1] >= 0))) {
      crossings += 1;
    }
  }

  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  const zcr = count > 1 ? crossings / (count - 1) : 0;
  const mean = count > 0 ? sum / count : 0;

  // Apply Hann window to zero-meaned frame for spectral analysis
  const windowed = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    windowed[i] = (buf[i] - mean) * HANN[i];
  }

  const power = powerSpectrum512(windowed);
  const binHz = sampleRate / FFT_SIZE;
  const binLow = Math.max(1, Math.floor(85 / binHz));
  const binHigh = Math.min(FFT_SIZE / 2, Math.ceil(3400 / binHz));

  let totalEnergy = 0;
  for (let k = 1; k <= FFT_SIZE / 2; k += 1) totalEnergy += power[k];

  let bandEnergy = 0;
  let logSum = 0;
  const bandCount = Math.max(1, binHigh - binLow + 1);
  for (let k = binLow; k <= binHigh; k += 1) {
    const p = power[k];
    bandEnergy += p;
    logSum += Math.log(Math.max(p, 1e-12));
  }
  const speechBandRatio = totalEnergy > 1e-12 ? bandEnergy / totalEnergy : 0;
  const arithMean = bandEnergy / bandCount;
  const geomMean = Math.exp(logSum / bandCount);
  const spectralFlatness = arithMean > 1e-12 ? Math.min(1, geomMean / arithMean) : 1;

  // Normalized autocorrelation across pitch lags 75 Hz – 350 Hz (lag 45..213 @ 16 kHz)
  const minLag = Math.max(1, Math.floor(sampleRate / 350));
  const maxLag = Math.min(count - 1, Math.ceil(sampleRate / 75));
  const acLen = Math.max(0, maxLag - minLag + 1);
  const ac = new Float64Array(acLen);
  let maxCorr = 0;

  if (count > minLag && sumSq > 1e-10) {
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0;
      let e1 = 0;
      let e2 = 0;
      const limit = count - lag;
      for (let i = 0; i < limit; i += 1) {
        const a = buf[i] - mean;
        const b = buf[i + lag] - mean;
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const denom = Math.sqrt(e1 * e2);
      const corr = denom > 1e-12 ? Math.max(0, Math.min(1, num / denom)) : 0;
      ac[lag - minLag] = corr;
      if (corr > maxCorr) maxCorr = corr;
    }
  }

  // Pick the first local peak >= 90% of global max to prevent octave-doubling errors
  let bestLag = 0;
  if (maxCorr > 0) {
    const peakGate = maxCorr * 0.9;
    for (let i = 0; i < acLen; i += 1) {
      const prev = i > 0 ? ac[i - 1] : 0;
      const next = i + 1 < acLen ? ac[i + 1] : 0;
      if (ac[i] >= peakGate && ac[i] >= prev && ac[i] >= next) {
        bestLag = minLag + i;
        break;
      }
    }
  }
  const f0Hz = bestLag > 0 ? sampleRate / bestLag : 0;
  const voicingScore = maxCorr;

  // 12 MFCCs (C1..C12) from 26 Mel filterbanks (85 Hz – 3,800 Hz)
  const melFilters = getMelFilterbank(sampleRate);
  const logMel = new Float64Array(NUM_MEL_FILTERS);
  for (let m = 0; m < NUM_MEL_FILTERS; m += 1) {
    const w = melFilters[m];
    let e = 0;
    for (let k = 1; k <= FFT_SIZE / 2; k += 1) {
      if (w[k] > 0) e += w[k] * power[k];
    }
    logMel[m] = Math.log(Math.max(e, 1e-10));
  }
  const mfcc = new Array(NUM_MFCC);
  for (let c = 0; c < NUM_MFCC; c += 1) {
    const row = DCT_MATRIX[c];
    let v = 0;
    for (let m = 0; m < NUM_MEL_FILTERS; m += 1) v += logMel[m] * row[m];
    mfcc[c] = v;
  }

  return { rms, zcr, speechBandRatio, spectralFlatness, f0Hz, voicingScore, mfcc };
}

export function isVoicedSpeechFrame(features, noiseFloorRms = 0, { rmsThresholdOverride = null } = {}) {
  if (!features) return false;
  const minRms =
    rmsThresholdOverride !== null && Number.isFinite(rmsThresholdOverride)
      ? rmsThresholdOverride
      : Math.max((Number(noiseFloorRms) || 0) * 1.8, 0.004);
  return (
    features.rms > minRms &&
    features.speechBandRatio >= 0.4 &&
    features.spectralFlatness <= 0.65 &&
    features.zcr <= 0.42 &&
    features.voicingScore >= 0.18
  );
}

function collectVoicedFrames(samples, noiseFloorRms, sampleRate, rmsThresholdOverride = null) {
  const voiced = [];
  const opts = rmsThresholdOverride !== null ? { rmsThresholdOverride } : undefined;
  if (samples.length < FFT_SIZE) {
    if (samples.length >= 128) {
      const f = extractFrameFeatures(samples, sampleRate);
      if (isVoicedSpeechFrame(f, noiseFloorRms, opts)) voiced.push(f);
    }
    return voiced;
  }
  for (let start = 0; start + FFT_SIZE <= samples.length; start += HOP_SIZE) {
    const f = extractFrameFeatures(samples.subarray(start, start + FFT_SIZE), sampleRate);
    if (isVoicedSpeechFrame(f, noiseFloorRms, opts)) voiced.push(f);
  }
  return voiced;
}

function computePeakFrameRms(phraseArrays) {
  let peakRms = 0;
  for (const arr of phraseArrays) {
    if (arr.length === 0) continue;
    if (arr.length < FFT_SIZE) {
      let sumSq = 0;
      for (let i = 0; i < arr.length; i += 1) sumSq += arr[i] * arr[i];
      const rms = Math.sqrt(sumSq / arr.length);
      if (rms > peakRms) peakRms = rms;
      continue;
    }
    for (let start = 0; start + FFT_SIZE <= arr.length; start += HOP_SIZE) {
      let sumSq = 0;
      for (let i = start; i < start + FFT_SIZE; i += 1) sumSq += arr[i] * arr[i];
      const rms = Math.sqrt(sumSq / FFT_SIZE);
      if (rms > peakRms) peakRms = rms;
    }
  }
  return peakRms;
}

export const MIN_ROUND_VOICED_FRAMES = 10;

function computeNoiseFloor(noiseInputs) {
  const arrays = (Array.isArray(noiseInputs) ? noiseInputs : [noiseInputs])
    .filter(Boolean)
    .map((n) => toFloat32Samples(n));
  const rmsValues = [];
  for (const noiseArr of arrays) {
    for (let start = 0; start + FFT_SIZE <= noiseArr.length; start += FFT_SIZE) {
      let sumSq = 0;
      for (let i = start; i < start + FFT_SIZE; i += 1) {
        const s = noiseArr[i];
        sumSq += s * s;
      }
      rmsValues.push(Math.sqrt(sumSq / FFT_SIZE));
    }
  }
  if (rmsValues.length === 0) return 0;
  rmsValues.sort((a, b) => a - b);
  const noiseMedian = percentile(rmsValues, 0.5);
  const noiseP90 = percentile(rmsValues, 0.9);
  return round(0.5 * (noiseMedian + noiseP90), 5);
}

function trimOutlierFrames(voiced) {
  if (!Array.isArray(voiced) || voiced.length < 40) return voiced;
  // Drop top/bottom 5% RMS outliers first (accidental desk bumps / silent dips).
  const byRms = voiced.slice().sort((a, b) => a.rms - b.rms);
  const dropCount = Math.floor(byRms.length * 0.05);
  const rmsTrimmed = byRms.slice(dropCount, byRms.length - dropCount);
  if (rmsTrimmed.length < 24) return rmsTrimmed;

  // Drop top 5% MFCC Euclidean distance outliers (cough / throat clear).
  const mean = new Array(NUM_MFCC).fill(0);
  for (const f of rmsTrimmed) {
    for (let i = 0; i < NUM_MFCC; i += 1) mean[i] += f.mfcc[i];
  }
  for (let i = 0; i < NUM_MFCC; i += 1) mean[i] /= rmsTrimmed.length;

  const withDist = rmsTrimmed.map((f) => {
    let d2 = 0;
    for (let i = 0; i < NUM_MFCC; i += 1) {
      const d = f.mfcc[i] - mean[i];
      d2 += d * d;
    }
    return { f, d2 };
  });
  withDist.sort((a, b) => a.d2 - b.d2);
  const mfccDrop = Math.floor(withDist.length * 0.05);
  const kept = withDist.slice(0, withDist.length - mfccDrop).map((x) => x.f);
  return kept.length >= MIN_ENROLL_VOICED_FRAMES ? kept : rmsTrimmed;
}

/**
 * Lightweight per-round speech quality check used by setup.js during 3-round training.
 */
export function evaluateRoundSample(
  speechSamples = [],
  noisePcm = null,
  sampleRate = SAMPLE_RATE,
  { minVoicedFrames = MIN_ROUND_VOICED_FRAMES } = {}
) {
  const noiseFloorRms = computeNoiseFloor(noisePcm);
  const phraseArrays = speechSamples.map((phrase) => toFloat32Samples(phrase));
  const peakRms = computePeakFrameRms(phraseArrays);
  if (peakRms < 0.001) {
    return {
      ok: false,
      voicedFrameCount: 0,
      peakRms: round(peakRms, 5),
      noiseFloorRms,
      error: `Microphone audio is silent (peak RMS ${peakRms.toFixed(3)}) — check your mic or unmute.`,
    };
  }
  const effectiveThreshold = Math.max(noiseFloorRms * 1.6, Math.min(0.004, peakRms * 0.22));
  const voiced = [];
  for (const arr of phraseArrays) {
    voiced.push(...collectVoicedFrames(arr, noiseFloorRms, sampleRate, effectiveThreshold));
  }
  if (voiced.length < minVoicedFrames) {
    return {
      ok: false,
      voicedFrameCount: voiced.length,
      peakRms: round(peakRms, 5),
      noiseFloorRms,
      error: `Not enough clear speech in this round (voiced=${voiced.length}/${minVoicedFrames}, peak=${peakRms.toFixed(4)}). Speak slightly closer and retry.`,
    };
  }
  return {
    ok: true,
    voicedFrameCount: voiced.length,
    peakRms: round(peakRms, 5),
    noiseFloorRms,
  };
}

export function enrollVoiceProfile({
  noisePcm = null,
  noiseSamples = null,
  speechSamples = [],
  sampleRate = SAMPLE_RATE,
  rounds = 1,
} = {}) {
  const noiseSource =
    Array.isArray(noiseSamples) && noiseSamples.length > 0 ? noiseSamples : noisePcm;
  const noiseFloorRms = computeNoiseFloor(noiseSource);

  const phraseArrays = speechSamples.map((phrase) => toFloat32Samples(phrase));
  const speechPeakRms = computePeakFrameRms(phraseArrays);
  if (speechPeakRms < 0.001) {
    return {
      ok: false,
      error: `Microphone audio is silent (peak RMS ${speechPeakRms.toFixed(3)}) — check your Windows input device or Chrome mic permission.`,
      voicedFrameCount: 0,
      peakRms: round(speechPeakRms, 5),
      noiseFloorRms,
    };
  }

  const effectiveThreshold = Math.max(noiseFloorRms * 1.6, Math.min(0.004, speechPeakRms * 0.22));
  let voiced = [];
  for (const arr of phraseArrays) {
    voiced.push(...collectVoicedFrames(arr, noiseFloorRms, sampleRate, effectiveThreshold));
  }

  if (voiced.length < MIN_ENROLL_VOICED_FRAMES) {
    return {
      ok: false,
      error: `Not enough clear speech detected — speak closer to the mic (voiced=${voiced.length}, peakRms=${speechPeakRms.toFixed(4)}, noiseFloor=${noiseFloorRms.toFixed(4)}).`,
      voicedFrameCount: voiced.length,
      peakRms: round(speechPeakRms, 5),
      noiseFloorRms,
    };
  }

  // Outlier trimming when enough pooled frames exist (protects against bumps/throat clears).
  voiced = trimOutlierFrames(voiced);

  const speechRmsValues = voiced.map((f) => f.rms).sort((a, b) => a - b);
  const medianSpeechRms = percentile(speechRmsValues, 0.5);
  const recommendedRmsThreshold = round(
    Math.max(noiseFloorRms * 1.8, Math.min(0.015, medianSpeechRms * 0.3)),
    5
  );

  const mfccMean = new Array(NUM_MFCC).fill(0);
  const mfccStd = new Array(NUM_MFCC).fill(0);
  const f0Values = [];
  let bandRatioSum = 0;

  for (const f of voiced) {
    for (let i = 0; i < NUM_MFCC; i += 1) mfccMean[i] += f.mfcc[i];
    if (f.f0Hz >= 75 && f.f0Hz <= 350) f0Values.push(f.f0Hz);
    bandRatioSum += f.speechBandRatio;
  }
  for (let i = 0; i < NUM_MFCC; i += 1) mfccMean[i] /= voiced.length;

  for (const f of voiced) {
    for (let i = 0; i < NUM_MFCC; i += 1) {
      const d = f.mfcc[i] - mfccMean[i];
      mfccStd[i] += d * d;
    }
  }
  for (let i = 0; i < NUM_MFCC; i += 1) {
    mfccStd[i] = round(Math.max(0.5, Math.sqrt(mfccStd[i] / voiced.length)), 4);
    mfccMean[i] = round(mfccMean[i], 4);
  }

  f0Values.sort((a, b) => a - b);
  const f0Median = round(percentile(f0Values, 0.5), 1);
  const f0Min = round(percentile(f0Values, 0.1), 1);
  const f0Max = round(percentile(f0Values, 0.9), 1);

  return {
    ok: true,
    voiceProfile: {
      version: 1,
      createdAt: new Date().toISOString(),
      sampleRate,
      voicedFrameCount: voiced.length,
      noiseFloorRms,
      recommendedRmsThreshold,
      mfccMean,
      mfccStd,
      f0Median,
      f0Min,
      f0Max,
      bandRatioMean: round(bandRatioSum / voiced.length, 4),
      rounds: Math.max(1, Math.round(Number(rounds) || 1)),
    },
  };
}

/**
 * Exact incremental pooling of a newly trained single round into an existing voiceProfile.
 * Uses parallel-variance combination so multi-round accuracy scales cleanly across
 * separate sessions without storing raw PCM audio in chrome.storage.local.
 */
export function mergeVoiceProfiles(existingProfile, newProfile, { maxRounds = 3 } = {}) {
  if (!existingProfile || !Array.isArray(existingProfile.mfccMean) || existingProfile.mfccMean.length !== NUM_MFCC) {
    return newProfile;
  }
  if (!newProfile || !Array.isArray(newProfile.mfccMean) || newProfile.mfccMean.length !== NUM_MFCC) {
    return existingProfile;
  }
  const n1 = Math.max(1, Number(existingProfile.voicedFrameCount) || 1);
  const n2 = Math.max(1, Number(newProfile.voicedFrameCount) || 1);
  const total = n1 + n2;
  const w1 = n1 / total;
  const w2 = n2 / total;

  const mfccMean = new Array(NUM_MFCC);
  const mfccStd = new Array(NUM_MFCC);
  for (let i = 0; i < NUM_MFCC; i += 1) {
    const m1 = Number(existingProfile.mfccMean[i]) || 0;
    const m2 = Number(newProfile.mfccMean[i]) || 0;
    const s1 = Math.max(0.5, Number(existingProfile.mfccStd?.[i]) || 0.5);
    const s2 = Math.max(0.5, Number(newProfile.mfccStd?.[i]) || 0.5);
    const m = w1 * m1 + w2 * m2;
    const variance = w1 * (s1 * s1 + (m1 - m) * (m1 - m)) + w2 * (s2 * s2 + (m2 - m) * (m2 - m));
    mfccMean[i] = round(m, 4);
    mfccStd[i] = round(Math.max(0.5, Math.sqrt(variance)), 4);
  }

  const f0MinCandidates = [Number(existingProfile.f0Min), Number(newProfile.f0Min)].filter((v) => v > 0);
  const f0MaxCandidates = [Number(existingProfile.f0Max), Number(newProfile.f0Max)].filter((v) => v > 0);
  const f0Median = round(
    w1 * (Number(existingProfile.f0Median) || 0) + w2 * (Number(newProfile.f0Median) || 0),
    1
  );
  const f0Min = f0MinCandidates.length > 0 ? round(Math.min(...f0MinCandidates), 1) : 0;
  const f0Max = f0MaxCandidates.length > 0 ? round(Math.max(...f0MaxCandidates), 1) : 0;

  const prevRounds = Math.max(1, Math.round(Number(existingProfile.rounds) || 1));
  const noiseFloorRms = round(
    (Number(existingProfile.noiseFloorRms || 0) * prevRounds + Number(newProfile.noiseFloorRms || 0)) /
      (prevRounds + 1),
    5
  );
  const recommendedRmsThreshold = round(
    Math.max(
      noiseFloorRms * 1.8,
      w1 * (Number(existingProfile.recommendedRmsThreshold) || 0.004) +
        w2 * (Number(newProfile.recommendedRmsThreshold) || 0.004)
    ),
    5
  );
  const bandRatioMean = round(
    w1 * (Number(existingProfile.bandRatioMean) || 0) + w2 * (Number(newProfile.bandRatioMean) || 0),
    4
  );

  return {
    version: 1,
    createdAt: new Date().toISOString(),
    sampleRate: Number(newProfile.sampleRate) || Number(existingProfile.sampleRate) || SAMPLE_RATE,
    voicedFrameCount: total,
    noiseFloorRms,
    recommendedRmsThreshold,
    mfccMean,
    mfccStd,
    f0Median,
    f0Min,
    f0Max,
    bandRatioMean,
    rounds: Math.min(maxRounds, prevRounds + 1),
  };
}

export function getStrictnessThreshold(strictness = "balanced") {
  const key = String(strictness || "balanced").toLowerCase();
  return STRICTNESS_THRESHOLDS[key] ?? STRICTNESS_THRESHOLDS.balanced;
}

function scoreVoicedFrames(frameSlice, voiceProfile, { threshold, requirePitch, playbackActive = false }) {
  const uMean = new Array(NUM_MFCC).fill(0);
  const f0Values = [];
  let rmsSum = 0;
  for (const f of frameSlice) {
    for (let i = 0; i < NUM_MFCC; i += 1) uMean[i] += f.mfcc[i];
    if (f.f0Hz >= 75 && f.f0Hz <= 350) f0Values.push(f.f0Hz);
    rmsSum += f.rms;
  }
  for (let i = 0; i < NUM_MFCC; i += 1) uMean[i] /= frameSlice.length;
  const meanRms = rmsSum / frameSlice.length;

  f0Values.sort((a, b) => a - b);
  const medianF0 = percentile(f0Values, 0.5);

  // 1. Standardized MFCC similarity: diagonal z-score distance + cosine similarity
  let zSumSq = 0;
  let dot = 0;
  let uNormSq = 0;
  let pNormSq = 0;
  for (let i = 0; i < NUM_MFCC; i += 1) {
    const pMean = Number(voiceProfile.mfccMean[i]) || 0;
    const pStd = Math.max(0.85, Number(voiceProfile.mfccStd[i]) || 0.85);
    const z = (uMean[i] - pMean) / pStd;
    zSumSq += z * z;
    dot += uMean[i] * pMean;
    uNormSq += uMean[i] * uMean[i];
    pNormSq += pMean * pMean;
  }
  const zDist = Math.sqrt(zSumSq / NUM_MFCC);
  const zScore = 100 * Math.exp(-Math.max(0, zDist - 0.35) / 2.2);
  const denom = Math.sqrt(uNormSq) * Math.sqrt(pNormSq);
  const cosSim = denom > 1e-12 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
  const cosScore = Math.max(0, Math.min(100, cosSim * 100));
  const mfccScore = Math.max(0, Math.min(100, 0.65 * zScore + 0.35 * cosScore));

  // 2. Pitch (F0) compatibility across enrolled [f0Min * 0.9, f0Max * 1.1] band
  const f0Min = Number(voiceProfile.f0Min) || Number(voiceProfile.f0Median) || 0;
  const f0Max = Number(voiceProfile.f0Max) || Number(voiceProfile.f0Median) || 0;
  const hasPitchEvidence = f0Min > 0 && f0Max > 0 && medianF0 > 0;
  const doubleTalkNoPitch = playbackActive && medianF0 <= 0 && mfccScore >= 76;

  let f0Score = requirePitch && !hasPitchEvidence ? 0 : 50;
  if (hasPitchEvidence) {
    const lo = f0Min * 0.9;
    const hi = f0Max * 1.1;
    if (medianF0 >= lo && medianF0 <= hi) {
      f0Score = 100;
    } else {
      const edge = medianF0 < lo ? lo : hi;
      const octaveDist = Math.abs(Math.log2(medianF0 / edge));
      f0Score = Math.max(0, Math.min(100, 100 * Math.exp(-octaveDist * 3.0)));
    }
  }

  let score;
  let pitchCapped = false;
  if (doubleTalkNoPitch) {
    // AEC double-talk briefly suppressed pitch extraction on a strong MFCC match;
    // do not apply the unpitched 0-F0 penalty (conflicting pitch > 0 still caps below).
    score = Math.round(mfccScore);
  } else {
    // Weight MFCC slightly higher on very short clips (< 4 voiced frames) to tolerate noisy F0.
    const mfccWeight = frameSlice.length < 4 ? 0.8 : 0.72;
    const f0Weight = frameSlice.length < 4 ? 0.2 : 0.28;
    score = Math.round(mfccWeight * mfccScore + f0Weight * f0Score);
    // Pitch-mismatch cap: prevent a strongly different-pitched or unpitched wake clip from passing on MFCC alone.
    pitchCapped = (frameSlice.length >= 4 || requirePitch) && f0Score < 25;
    if (pitchCapped) {
      score = Math.min(score, 68);
    }
  }

  const accepted = score >= threshold;
  const rejectReason = pitchCapped
    ? "pitch_mismatch"
    : requirePitch
      ? "score_below_threshold"
      : "voice_mismatch";
  return {
    accepted,
    score,
    mfccScore: Math.round(mfccScore),
    f0Score: Math.round(doubleTalkNoPitch ? mfccScore : f0Score),
    medianF0: round(medianF0, 1),
    meanRms,
    reason: accepted ? "accepted" : rejectReason,
  };
}

export function verifyUtterance(
  pcmChunks,
  voiceProfile,
  {
    strictness = "balanced",
    requireMinVoicedFrames = null,
    requirePitch = false,
    micSensitivity = "standard",
    playbackActive = false,
  } = {}
) {
  const baseThreshold = getStrictnessThreshold(strictness);
  const threshold = playbackActive ? Math.max(64, baseThreshold - 6) : baseThreshold;
  const minVoicedFrames =
    requireMinVoicedFrames !== null && Number.isFinite(Number(requireMinVoicedFrames))
      ? Math.max(1, Number(requireMinVoicedFrames))
      : MIN_VERIFY_VOICED_FRAMES;
  if (
    !voiceProfile ||
    !Array.isArray(voiceProfile.mfccMean) ||
    voiceProfile.mfccMean.length !== NUM_MFCC ||
    !Array.isArray(voiceProfile.mfccStd) ||
    voiceProfile.mfccStd.length !== NUM_MFCC
  ) {
    return {
      accepted: false,
      score: 0,
      mfccScore: 0,
      f0Score: 0,
      voicedFrames: 0,
      medianF0: 0,
      peakRms: 0,
      threshold,
      reason: "invalid_profile",
    };
  }

  const sampleRate = Number(voiceProfile.sampleRate) || SAMPLE_RATE;
  const samples = toFloat32Samples(pcmChunks);
  const utterancePeakRms = computePeakFrameRms([samples]);
  const noiseFloor = Math.max(0.0001, Number(voiceProfile.noiseFloorRms) || 0.0007);
  const recThreshold = Number(voiceProfile.recommendedRmsThreshold) || 0.004;
  const sensKey = String(micSensitivity || "standard").toLowerCase();
  const sensScale = sensKey === "max" ? 0.4 : sensKey === "high" ? 0.6 : 1.0;
  const baseSilenceFloor = Math.max(noiseFloor * 2.5, Math.min(recThreshold * 0.65, 0.0012), 0.0006);
  const silenceFloor = Math.max(0.00025, baseSilenceFloor * sensScale);

  if (utterancePeakRms < silenceFloor) {
    return {
      accepted: false,
      score: 0,
      mfccScore: 0,
      f0Score: 0,
      voicedFrames: 0,
      medianF0: 0,
      peakRms: round(utterancePeakRms, 5),
      threshold,
      reason: "non_speech_noise",
    };
  }

  const baseMinRms = Math.max(noiseFloor * 1.6, Math.min(recThreshold * 0.8, utterancePeakRms * 0.25));
  const minRms =
    sensScale < 1.0
      ? Math.max(0.00025, noiseFloor * (1.0 + 0.6 * sensScale), baseMinRms * sensScale)
      : baseMinRms;

  // Extract frames once for two-pass voiced speech collection
  const allFrames = [];
  if (samples.length < FFT_SIZE) {
    if (samples.length >= 128) allFrames.push(extractFrameFeatures(samples, sampleRate));
  } else {
    for (let start = 0; start + FFT_SIZE <= samples.length; start += HOP_SIZE) {
      allFrames.push(extractFrameFeatures(samples.subarray(start, start + FFT_SIZE), sampleRate));
    }
  }

  // Pass 1: standard real-mic voiced speech gate
  let voiced = allFrames.filter(
    (f) =>
      f.rms >= minRms &&
      f.speechBandRatio >= 0.35 &&
      f.spectralFlatness <= 0.68 &&
      f.zcr <= 0.45 &&
      f.voicingScore >= 0.16
  );

  // Pass 2: soft vowel fallback if Pass 1 found < 3 frames on clear above-floor audio
  if (voiced.length < 3 && utterancePeakRms >= minRms * 1.4) {
    voiced = allFrames.filter(
      (f) =>
        f.rms >= minRms &&
        f.speechBandRatio >= 0.32 &&
        f.spectralFlatness <= 0.62 &&
        f.zcr <= 0.44 &&
        f.voicingScore >= 0.12
    );
  }

  if (voiced.length < minVoicedFrames) {
    return {
      accepted: false,
      score: 0,
      mfccScore: 0,
      f0Score: 0,
      voicedFrames: voiced.length,
      medianF0: 0,
      peakRms: round(utterancePeakRms, 5),
      threshold,
      reason: voiced.length === 0 ? "non_speech_noise" : "too_few_voiced_frames",
    };
  }

  // Full-utterance score
  let best = scoreVoicedFrames(voiced, voiceProfile, { threshold, requirePitch, playbackActive });
  let bestEndIndex = voiced.length;

  // During active media playback, evaluate sliding contiguous voiced sub-windows (6-8 frames)
  // so leaked background video frames before/after the user's words don't dilute the voiceprint.
  if (playbackActive && voiced.length >= 6) {
    const windowSizes = voiced.length >= 8 ? [6, 8] : [6];
    for (const winSize of windowSizes) {
      for (let start = 0; start + winSize <= voiced.length; start += 1) {
        const end = start + winSize;
        const cand = scoreVoicedFrames(voiced.subarray ? voiced.subarray(start, end) : voiced.slice(start, end), voiceProfile, {
          threshold,
          requirePitch,
          playbackActive,
        });
        const betterAccept = cand.accepted && !best.accepted;
        const sameAccept = cand.accepted === best.accepted;
        const betterScore = sameAccept && cand.score > best.score;
        const tieBreak =
          sameAccept &&
          cand.score === best.score &&
          (cand.meanRms > best.meanRms * 1.05 || (Math.abs(cand.meanRms - best.meanRms) <= best.meanRms * 0.05 && end > bestEndIndex));
        if (betterAccept || betterScore || tieBreak) {
          best = cand;
          bestEndIndex = end;
        }
      }
    }
  }

  return {
    accepted: best.accepted,
    score: best.score,
    mfccScore: best.mfccScore,
    f0Score: best.f0Score,
    voicedFrames: voiced.length,
    medianF0: best.medianF0,
    peakRms: round(utterancePeakRms, 5),
    threshold,
    reason: best.reason,
  };
}
