// Loaded directly by AudioWorklet. The capture context resamples to 16 kHz.
// The output stays silent. Input can be empty while the microphone starts.
class TeamVoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.frame = new Float32Array(options.processorOptions.samples);
    this.used = 0;
    this.stopped = false;
    this.port.onmessage = () => { this.stopped = true; };
  }

  process([input]) {
    if (this.stopped) return false;
    const mono = input?.[0];
    if (!mono) return true;
    for (let i = 0; i < mono.length; i++) {
      this.frame[this.used++] = mono[i];
      if (this.used === this.frame.length) {
        this.port.postMessage({ samples: this.frame, time: currentTime });
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor('team-voice-capture', TeamVoiceCapture);
