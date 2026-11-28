'use strict'
define(function(require) {
  let {addNodeFunction,combineParams,positionalParamKey} = require('play/nodes/node-var')
  let createPeakFollower = require('play/peakfollower-source')
  let system = require('play/system');
  let {evalMainParamEvent,evalMainParamFrame} = require('play/eval-audio-params')
  let {evalParamFrame,evalParamEvent} = require('player/eval-param')
  var metronome = require('metronome')
  let {connect,isConnectable} = require('play/nodes/connect')
  let consoleOut = require('console')
  require('play/nodes/mocks')
  require('play/nodes/convolver')
  require('play/nodes/source')
  require('play/nodes/graph')

  let gain = (args,e,b) => {
    let node = system.audio.createGain()
    let params = combineParams(args, e)
    evalMainParamFrame(node.gain, params, 'value', 1)
    return node
  }
  addNodeFunction('gain', gain)

  let biquad = (args,e,b) => {
    let node = system.audio.createBiquadFilter()
    let params = combineParams(args, e)
    node.type = evalMainParamEvent(args, 'value', 'lowpass', undefined, e)
    evalMainParamFrame(node.frequency, params, 'freq', 440, 'hz', f => Math.max(f, 10)) // Moving the cutoff near 0Hz makes a biquad blow up
    evalMainParamFrame(node.Q, params, 'q', 5)
    evalMainParamFrame(node.gain, params, 'gain', undefined, undefined, x => Math.log10(Math.max(x,1e-6))*20) // Convert to dB for WebAudio
    return node
  }
  addNodeFunction('biquad', biquad)

  let shaper = (args,e,b) => {
    let node = system.audio.createWaveShaper()
    let count = evalMainParamEvent(args, 'samples', 257, undefined, e)
    let oversample = evalMainParamEvent(args, 'oversample', '2x', undefined, e)
    let curve = new Float32Array(count)
    if (args.value === undefined) { throw 'No shape function provided to shaper node!' }
    args.value.modifiers = args.value.modifiers || {}
    for (let i = 0; i < count; i++) {
      let x = (i/(count-1))*2 - 1
      args.value.modifiers.value = x
      let y = evalParamFrame(args.value,e,b, {doNotMemoise:true}) // It will memoise the same result across all x if allowed to
      curve[i] = y
    }
    node.curve = curve
    node.oversample = oversample
    return node
  }
  addNodeFunction('shaper', shaper)

  let peakfollower = (args,e,b) => {
    if (!window.AudioWorkletNode) { return }
    let node = createPeakFollower()
    if (e && e._destructor) { e._destructor.stop(node) } else { node.stop() } // First: an unstopped worklet renders forever
    let params = combineParams(args, e)
    let toSeconds = t => Math.max(t, 0) * metronome.beatDuration()
    evalMainParamFrame(node.parameters.get('attack'), params, positionalParamKey(args, 'attack'), 1/100, 'b', toSeconds)
    evalMainParamFrame(node.parameters.get('release'), params, 'release', 1/4, 'b', toSeconds)
    node.start()
    return node
  }
  addNodeFunction('peakfollower', peakfollower)

  let delay = (args,e,b) => {
    // maxDelayTime is fixed when the DelayNode is built (a Web Audio constraint), so max is sampled
    // once here even when the delay time itself varies per frame. A max that resolves to ~0 would
    // silently clamp every delayTime write, so report it rather than quietly building a 1ms line.
    let max = evalMainParamEvent(args, 'max', 1, 'b', e) * metronome.beatDuration()
    let maxDelay = Math.max(0.001, max)
    if (!(max >= 0.001)) {
      consoleOut(`🟠 Warning: delay max time ${max} is unusable${(e && e._player) ? ' in player '+e._player.id : ''}; using ${maxDelay}s. Set an explicit max, eg delay{.., max:500ms}`)
    }
    let node = system.audio.createDelay(maxDelay)
    let params = combineParams(args, e)
    evalMainParamFrame(node.delayTime, params, 'value', 1/4, 'b', d => d * metronome.beatDuration())
    e._disconnectTime += maxDelay
    let unevalledFeedback = args['feedback'] || args['value1']
    let feedbackChain = evalParamEvent(unevalledFeedback, e)
    if (feedbackChain !== undefined) {
      if (!isConnectable(feedbackChain)) { feedbackChain = gain({value:unevalledFeedback}, e,b) }
      connect(node, feedbackChain, e._destructor)
      connect(feedbackChain, node, e._destructor)
    }
    return node
  }
  addNodeFunction('delay', delay)

  let panner = (args,e,b) => {
    let node = system.audio.createStereoPanner()
    let params = combineParams(args, e)
    evalMainParamFrame(node.pan, params, 'value', 0)
    return node
  }
  addNodeFunction('panner', panner)

  let toDb = x => Math.log10(Math.max(x,1e-6))*20 // limut gains are linear, WebAudio wants dB

  let compress = (args,e,b) => {
    let node = system.audio.createDynamicsCompressor()
    let params = combineParams(args, e)
    evalMainParamFrame(node.ratio, params, 'ratio', 1) // A plain ratio, not a gain
    evalMainParamFrame(node.threshold, params, 'threshold', 1/316, undefined, toDb)
    evalMainParamFrame(node.knee, params, 'knee', 100, undefined, toDb)
    evalMainParamFrame(node.attack, params, 'attack', 0.01, 's')
    evalMainParamFrame(node.release, params, 'release', 0.25, 's')
    return node
  }
  addNodeFunction('compress', compress) // There is a wrapper in the libs actually called 'compressor'

  let audioNodeProto
  let flipper = (args,e,b) => {
    let splitter = system.audio.createChannelSplitter(2)
    let merger = system.audio.createChannelMerger(2)
    splitter.connect(merger, 0, 1) // Swap left woth right channel
    splitter.connect(merger, 1, 0)
    if (audioNodeProto === undefined) { audioNodeProto = Object.getPrototypeOf(Object.getPrototypeOf(system.audio.createGain())) }
    let composite = Object.create(audioNodeProto) // Create a composite to wrap the pair of nodes
    composite.l = splitter
    composite.r = merger
    composite.connect = (destination) => {
      return connect(composite.r, destination, e._destructor)
    }
    composite.disconnect = () => {
      composite.l.disconnect()
      composite.r.disconnect()
    }
    e._destructor.disconnect(composite)
    return composite
  }
  addNodeFunction('flipper', flipper)

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      if (Math.abs(expected - actual) > 0.01) { console.trace(`Assertion failed ${msg||''}.\n>>Expected: ${expected}\n>>Actual:   ${actual}`) }
    }
    let written = (audioParam) => { // The last value scheduled on a param; .value lags in a context that isn't rendering
      let v
      audioParam.setValueAtTime = (x) => { v = x }
      return () => v
    }
    let realCreate = system.audio.createDynamicsCompressor
    let probes
    system.audio.createDynamicsCompressor = () => {
      let node = realCreate.call(system.audio)
      probes = {ratio:written(node.ratio), threshold:written(node.threshold), knee:written(node.knee)}
      return node
    }
    try {
      let e = {_destructor:require('play/destructor')(), _time:0, count:0}
      compress({}, e, 0)
      assert(1, probes.ratio(), 'default ratio 1:1')
      assert(-50, probes.threshold(), 'default threshold -50dB')
      assert(40, probes.knee(), 'default knee 40dB')
      compress({ratio:4, threshold:Math.pow(10,-20/20), knee:Math.pow(10,6/20)}, e, 0)
      assert(4, probes.ratio(), 'ratio is a plain ratio')
      assert(-20, probes.threshold(), 'threshold written as -20dB')
      assert(6, probes.knee(), 'knee written as 6dB')
      e._destructor.destroy()
    } finally {
      system.audio.createDynamicsCompressor = realCreate
    }
    console.log('Nodes tests complete')
  }
})
