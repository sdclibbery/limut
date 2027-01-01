'use strict';
define(function (require) {
  let system = require('play/system');
  let {getBuffer, isLoaded} = require('play/samples')
  let effects = require('play/effects/effects')
  let {fxMixChain} = require('play/effects/fxMixChain')
  let {evalMainParamEvent,evalMainParamFrame} = require('play/eval-audio-params')
  let {evalParamFrame} = require('player/eval-param')
  let {isSegmented} = require('play/segmented-audioparam')
  let scale = require('music/scale');
  let waveEffects = require('play/effects/wave-effects')
  let envelope = require('play/envelopes')
  let pitchEffects = require('play/effects/pitch-effects')
  let perFrameAmp = require('play/effects/perFrameAmp')

  let midiToFreq = (n) => 440 * Math.pow(2, (n-69)/12)

  let vowels = ['oo', 'oh', 'ah', 'eh', 'ee'] // Ordered so that neighbours morph smoothly
  let lastVowel = vowels.length-1
  let defaultVowel = vowels.indexOf('ah')

  let vowelNumber = (v) => {
    if (typeof v === 'string') {
      let idx = vowels.indexOf(v.toLowerCase())
      return idx === -1 ? defaultVowel : idx
    }
    if (typeof v !== 'number' || isNaN(v)) { return defaultVowel }
    return Math.min(Math.max(v, 0), lastVowel)
  }

  // Equal power, as the samples of two vowels are not in phase with each other
  let vowelWeight = (idx, position) => {
    let distance = Math.abs(vowelNumber(position) - idx)
    return distance < 1 ? Math.cos(distance*Math.PI/2) : 0
  }

  let isAnimated = (params) => {
    if (typeof params.vowel !== 'function' && typeof params.vowel !== 'object') { return false }
    let v = evalParamFrame(params.vowel, params, params.count, {withInterval:true})
    if (typeof v !== 'object') { return false }
    return [v, v.value].some(x => typeof x === 'object' && (x.interval === 'frame' || isSegmented(x)))
  }

  let nearestNote = (notes, midi) => Object.keys(notes)
    .reduce((a, b) => Math.abs(notes[a] - midi) <= Math.abs(notes[b] - midi) ? a : b)

  let urlOf = (set, vowel, note, layer) => 'sample/'+set.folder+'/'+vowel+'_'+note+'v'+layer+'.mp3'

  // While the right sample loads, prefer the other layer, then the nearest note, of the same vowel
  let chooseLoaded = (set, vowel, note, layer) => {
    let found = {note, layer}
    if (isLoaded(urlOf(set, vowel, note, layer))) { return found }
    let best = Infinity
    Object.keys(set.notes).forEach(n => {
      for (let l = 1; l <= set.layers; l++) {
        let distance = Math.abs(set.notes[n] - set.notes[note]) + (l === layer ? 0 : 1/2)
        if (distance < best && isLoaded(urlOf(set, vowel, n, l))) { best = distance; found = {note:n, layer:l} }
      }
    })
    return found
  }

  let createSource = (params, set, vowel, freq, note, layer) => {
    let wanted = urlOf(set, vowel, note, layer)
    getBuffer(wanted)
    let chosen = chooseLoaded(set, vowel, note, layer)
    let url = urlOf(set, vowel, chosen.note, chosen.layer)
    let source = system.audio.createBufferSource()
    params._destructor.stop(source)
    let startWith = (buffer) => {
      if (system.audio.currentTime > params.endTime) { return }
      let [loopStart, loopEnd] = set.loopOf(vowel+'_'+chosen.note)
      source.loop = true
      source.loopStart = loopStart
      source.loopEnd = loopEnd
      source.buffer = buffer
      source.start(params._time)
    }
    source.playbackRate.value = freq / midiToFreq(set.notes[chosen.note])
    // A source started before it has a buffer stays silent, so if the sample is still loading, start when it arrives
    let buffer = getBuffer(url, startWith)
    if (buffer) { startWith(buffer) }
    return source
  }

  let vowelGain = (params, source, out) => {
    let gain = system.audio.createGain()
    source.connect(gain)
    gain.connect(out)
    params._destructor.disconnect(gain)
    return gain.gain
  }

  // All the vowels sound throughout, with their gains updated every frame. Always per frame, even for a segmented
  // vowel, as segments need a linear mod. Don't derive the gains from one signal using waveshapers: in Chromium a
  // per-note WaveShaper feeding an AudioParam leaves permanent cost on the audio thread.
  let animatedVowels = (params, sourceFor, out) => {
    params._vowelPosition = (e, b) => {
      let v = evalParamFrame(params.vowel, e, b)
      if (v !== null && typeof v === 'object') { v = v.value }
      return {value:vowelNumber(v), interval:'frame'}
    }
    return vowels.map((vowel, idx) => {
      let source = sourceFor(vowel)
      evalMainParamFrame(vowelGain(params, source, out), params, '_vowelPosition', defaultVowel, undefined, v => vowelWeight(idx, v))
      return source
    })
  }

  let fixedVowel = (params, sourceFor, out) => {
    let position = vowelNumber(evalMainParamEvent(params, 'vowel', defaultVowel))
    return vowels
      .map((vowel, idx) => ({vowel, weight:vowelWeight(idx, position)}))
      .filter(({weight}) => weight > 1e-3)
      .map(({vowel, weight}) => {
        let source = sourceFor(vowel)
        vowelGain(params, source, out).setValueAtTime(weight, 0)
        return source
      })
  }

  let pitch = (params, sources) => {
    if (sources.length === 1) { pitchEffects(sources[0].detune, params); return }
    let detune = system.audio.createConstantSource()
    params._destructor.stop(detune)
    detune.offset.setValueAtTime(0, 0)
    pitchEffects(detune.offset, params)
    sources.forEach(source => detune.connect(source.detune))
    detune.start(params._time)
  }

  // set: {folder, notes:{name:midi}, layers, softVel, softGain, gain, oct, loopOf:(vowel_note)->[start,end]}
  let vocal = (set) => (params) => {
    let freq = scale.paramsToFreq(params, set.oct)
    if (isNaN(freq)) { return }
    let note = nearestNote(set.notes, 69 + 12*Math.log2(freq/440))
    let layer = set.layers > 1 && evalMainParamEvent(params, 'vel', 3/4) >= set.softVel ? 2 : 1
    let gain = set.gain * (set.layers > 1 && layer === 1 ? set.softGain : 1)

    let vca = envelope(params, gain, 'organ')
    let out = system.audio.createGain()
    params._destructor.disconnect(vca, out)
    let sourceFor = (vowel) => createSource(params, set, vowel, freq, note, layer)
    let sources = (isAnimated(params) ? animatedVowels : fixedVowel)(params, sourceFor, out)
    pitch(params, sources)
    waveEffects(params, effects(params, out)).connect(vca)
    fxMixChain(params, perFrameAmp(params, vca))
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      let x = typeof expected === 'number' ? expected.toFixed(4) : expected
      let a = typeof actual === 'number' ? actual.toFixed(4) : actual
      if (x !== a) { console.trace(`Assertion failed ${msg||''}.\n>>Expected: ${x}\n>>Actual:   ${a}`) }
    }
    assert(0, vowelNumber('oo'))
    assert(4, vowelNumber('EE'), 'names are case insensitive')
    assert(2, vowelNumber('zz'), 'unknown name is ah')
    assert(2, vowelNumber(undefined), 'default is ah')
    assert(1.5, vowelNumber(1.5))
    assert(4, vowelNumber(9), 'clamps high')
    assert(0, vowelNumber(-1), 'clamps low')

    assert(1, vowelWeight(2, 2), 'on the vowel')
    assert(0, vowelWeight(1, 2), 'off the vowel')
    for (let p = 0; p <= 4; p += 0.1) {
      assert(1, vowels.reduce((sum, v, i) => sum + Math.pow(vowelWeight(i, p), 2), 0), `equal power at ${p}`)
    }
    assert('A', nearestNote({A:45,B:50}, 20), 'clamps to the lowest note')
    assert('A', nearestNote({A:45,B:50}, 47))
    assert('B', nearestNote({A:45,B:50}, 48))
    assert('B', nearestNote({A:45,B:50}, 90), 'clamps to the highest note')

    assert(false, isAnimated({}), 'unset')
    assert(false, isAnimated({vowel:'oo'}), 'name')
    assert(false, isAnimated({vowel:1.5}), 'number')
    assert(false, isAnimated({vowel:() => 'oo', count:0}), 'per event')
    assert(true, isAnimated({vowel:() => ({value:1, interval:'frame'}), count:0}), 'per frame')
    assert(true, isAnimated({vowel:() => ({value:1, _nextSegment:4}), count:0}), 'segmented')
    console.log('Vocal tests complete')
  }

  return vocal
});
