'use strict';
define(function (require) {
  if (!window.AudioWorkletNode) { return ()=>{} }

  let system = require('play/system')
  let workletLifecycle = require('play/worklet-lifecycle')

  // NB: this whole processor is a template literal, so it must contain no backticks
  // anywhere (not even in comments) or it breaks with a SyntaxError.
  const source = `
/* globals sampleRate, registerProcessor, AudioWorkletProcessor */

const coef = (t) => t > 0 ? Math.exp(-1 / (t * sampleRate)) : 0;

class PeakFollower extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'attack',  defaultValue: 0.005, minValue: 0, maxValue: 60, automationRate: 'k-rate' },
      { name: 'release', defaultValue: 0.1,   minValue: 0, maxValue: 60, automationRate: 'k-rate' },
      { name: 'start',   defaultValue: 0,     minValue: 0, maxValue: 1 },
      { name: 'stop',    defaultValue: 0,     minValue: 0, maxValue: 1 },
    ];
  }

  constructor() {
    super();
    this.env = 0;
  }

  process(inputs, outputs, parameters) {
    // Lifecycle guard, the same as the worklet oscillators (see play/worklet-lifecycle.js). It must
    // return true until stopped: Chromium never calls process() again after a false, even when the
    // input comes back.
    if (parameters.stop[0] > 0.5) { this.port.postMessage('terminated'); return false }
    if (!this.started) {
      const startGate = parameters.start;
      if (startGate[startGate.length-1] >= 0.5) { this.started = true }
      else {
        this.unstartedSamples = (this.unstartedSamples || 0) + 128;
        if (this.unstartedSamples < 60 * sampleRate) { return true }
        this.port.postMessage('terminated'); return false
      }
    }

    const input = inputs[0];
    const out = outputs[0][0];
    const ca = coef(parameters.attack[0]);
    const cr = coef(parameters.release[0]);
    let env = this.env;
    for (let i = 0; i < out.length; i++) {
      let x = 0;
      for (let ch = 0; ch < input.length; ch++) {
        const a = Math.abs(input[ch][i]);
        if (a > x) { x = a; }
      }
      env = x + (env - x) * (x > env ? ca : cr);
      out[i] = env;
    }
    if (env < 1e-9) { env = 0; }
    this.env = env;
    return true;
  }
}
registerProcessor('peakfollower', PeakFollower);
`
  system.audio.audioWorklet.addModule("data:text/javascript;charset=utf-8,"+encodeURIComponent(source))

  return (audio = system.audio) => {
    let node = new AudioWorkletNode(audio, 'peakfollower', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
    return workletLifecycle(node, audio)
  }
})
