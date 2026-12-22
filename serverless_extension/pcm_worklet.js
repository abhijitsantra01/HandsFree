/**
 * SkyDiveLite Serverless — AudioWorklet PCM Capture Processor
 * Downsamples mono mic input to 16 kHz Int16LE and emits exact 512-sample (32 ms) frames.
 */

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 512;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._sampleBuffer = new Int16Array(FRAME_SAMPLES);
    this._bufferOffset = 0;
    this._ratio = sampleRate / TARGET_RATE;
    this._cursor = 0;
  }

  process(inputs) {
    const channel = inputs?.[0]?.[0];
    if (!channel || channel.length === 0) {
      return true;
    }

    const ratio = this._ratio;
    let pos = this._cursor;
    while (pos < channel.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = channel[idx] ?? 0;
      const b = channel[Math.min(channel.length - 1, idx + 1)] ?? a;
      const sample = Math.max(-1, Math.min(1, a + (b - a) * frac));
      this._sampleBuffer[this._bufferOffset] =
        sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      this._bufferOffset += 1;

      if (this._bufferOffset >= FRAME_SAMPLES) {
        const frame = this._sampleBuffer.slice(0);
        this.port.postMessage(frame.buffer, [frame.buffer]);
        this._bufferOffset = 0;
      }
      pos += ratio;
    }
    this._cursor = pos - channel.length;
    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
