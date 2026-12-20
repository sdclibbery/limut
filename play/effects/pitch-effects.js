'use strict';
define(function (require) {
  let system = require('play/system')
  let metronome = require('metronome')
  let {evalMainParamEvent,evalSubParamEvent,evalMainParamFrame,evalSubParamFrame} = require('play/eval-audio-params')

  let semisToCents = (v) => v * 100

  // Ramp detune from baseFreq to targetFreq, scheduled in cents relative to refFreq. Interpolated in
  // pitch so a glide up has the same shape as the same interval down; the curve needs several ramps.
  let scheduleGlide = (audioParam, startTime, glideDur, baseFreq, targetFreq, refFreq, glideCurve) => {
    let curvePower = 1/(glideCurve+1)
    let steps = 24
    let startCents = 1200 * Math.log2(baseFreq / refFreq)
    let endCents = 1200 * Math.log2(targetFreq / refFreq)
    // A glide supersedes any still in progress: two interleaved ramp sets on one param scramble it
    if (audioParam.cancelAndHoldAtTime) { audioParam.cancelAndHoldAtTime(startTime) }
    else if (audioParam.cancelScheduledValues) { audioParam.cancelScheduledValues(startTime) }
    audioParam.setValueAtTime(startCents, startTime)
    for (let i = 1; i <= steps; i++) {
      let lerp = i/steps
      let appliedLerp = Math.pow(lerp, curvePower)
      audioParam.linearRampToValueAtTime(startCents + (endCents - startCents)*appliedLerp, startTime + lerp*glideDur)
    }
  }

  let setupAddc = (audioParam, params) => {
    if (params.addc === undefined) { return }
    let csn = system.audio.createConstantSource()
    // Zero the default offset of 1 with a timeline event at time 0, not `offset.value = 0`. The
    // value setter inserts a setValueAtTime at the CURRENT time, which then outranks the write
    // below whenever that is anchored at a time already gone by - which a live (keyboard/midi)
    // note's _time always is - leaving addc stuck on 0 for the whole note. Same reason, and same
    // idiom, as the pooled-gain reset in play/node-pool.js.
    csn.offset.setValueAtTime(0, 0)
    evalMainParamFrame(csn.offset, params, 'addc', 0, undefined, semisToCents)
    csn.connect(audioParam)
    csn.start(params._time)
    params._destructor.stop(csn)
    params._destructor.disconnect(csn)
  }

  let setupVib = (audioParam, params) => {
    if (params.vib === undefined) { return }
    let vibCpb = evalMainParamEvent(params, 'vib', 0, 'cpb')
    if (!vibCpb) { return }
    let vibdelay = evalSubParamEvent(params, 'vib', 'delay', 1/2, 'b')
    let beatDur = metronome.beatDuration()

    let osc = system.audio.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = vibCpb / beatDur // cpb -> hz

    // Delay fade in and depth are separate gains, so depth can be evaluated per frame
    let envGain = system.audio.createGain()
    let delaySec = Math.max(0, vibdelay) * beatDur
    if (delaySec < 1e-4) {
      envGain.gain.setValueAtTime(1, params._time)
    } else {
      envGain.gain.setValueAtTime(0, params._time)
      let steps = 16
      for (let i = 1; i <= steps; i++) {
        let lerp = i/steps
        envGain.gain.linearRampToValueAtTime(Math.pow(lerp, 8), params._time + lerp*delaySec)
      }
    }

    let depthGain = system.audio.createGain()
    evalSubParamFrame(depthGain.gain, params, 'vib', 'depth', 0.4, undefined, semisToCents)

    osc.connect(envGain)
    envGain.connect(depthGain)
    depthGain.connect(audioParam)
    osc.start(params._time)
    params._destructor.stop(osc)
    params._destructor.disconnect(osc)
    params._destructor.disconnect(envGain)
    params._destructor.disconnect(depthGain)
  }

  // Base event lookup for the event currently being built. Deliberately a single entry that the
  // next event overwrites: NO event may hold a reference to another event, or one live event keeps
  // the player's whole history (and its audio nodes) reachable. The id serves the retrofit guard
  // below - a number, not a handle.
  let glideEventId = 0
  let lookup = {}
  let baseEventsFor = (params) => {
    if (lookup.event === params) { return lookup }
    lookup = {
      event: params,
      id: ++glideEventId,
      // Exclude params itself: whether the event is already on the player depends on where the
      // synth is called from, and an event must never glide from itself.
      bases: (params._player && params._player.events)
        ? params._player.events.filter(e => e !== params && e.voice === params.voice)
        : [],
    }
    return lookup
  }

  let setupGlide = (audioParam, params) => {
    // Register this audioParam so that future glide-target events can retrofit a glide onto it
    if (!params._pitchAudioParams) { params._pitchAudioParams = [] }
    params._pitchAudioParams.push(audioParam)

    let glide = evalMainParamEvent(params, 'glide', 0, 'b')
    if (!glide) { return }
    let glideCurve = evalSubParamEvent(params, 'glide', 'curve', 1)
    let beatDur = metronome.beatDuration()
    let glideDur = glide * beatDur

    // Looked up once per event and shared by that event's other pitchEffects calls (fm ops,
    // multiwave oscillators)
    let {bases, id} = baseEventsFor(params)
    params._glideId = id
    params._glideBack = () => glideBack(params, system.audio.currentTime)
    if (bases.length === 0 || !params.freq) { return }

    let lastBase = bases.reduce((a,b) => (a.endTime >= b.endTime ? a : b))
    if (!lastBase.freq) { return }

    scheduleGlide(audioParam, params._time, glideDur, lastBase.freq, params.freq, params.freq, glideCurve)

    // Retrofit glide onto every still-alive base event's audioParams. Guard against
    // double-scheduling if this event has multiple pitchEffects calls (fm ops etc).
    bases.forEach(base => {
      if (base._glidedTo === id) { return }
      base._glidedTo = id
      if (!base.freq || !base._pitchAudioParams) { return }
      base._pitchAudioParams.forEach(baseAp => {
        scheduleGlide(baseAp, params._time, glideDur, base.freq, params.freq, base.freq, glideCurve)
      })
    })
  }

  // Live notes only (player/live-notes.js): mono synth last note priority. Releasing the key the held
  // voices glided to takes them back to the most recent key still held.
  let glideBack = (released, now) => {
    let events = released._player && released._player.events
    if (!events) { return }
    let held = events.filter(e => !e._stopping && e !== released && e.voice === released.voice && e._pitchAudioParams)
    if (held.length === 0) { return }
    let target = held.reduce((a,b) => (b._time > a._time ? b : a))
    if (!released.freq || !target.freq) { return }
    let glideDur = evalMainParamEvent(released, 'glide', 0, 'b') * metronome.beatDuration()
    let glideCurve = evalSubParamEvent(released, 'glide', 'curve', 1)
    held.forEach(base => {
      if (base._glidedTo === undefined || base._glidedTo !== released._glideId || !base.freq) { return }
      base._glidedTo = target._glideId
      base._pitchAudioParams.forEach(ap => scheduleGlide(ap, now, glideDur, released.freq, target.freq, base.freq, glideCurve))
    })
  }

  let pitchEffects = (audioParam, params) => {
    setupGlide(audioParam, params)
    setupAddc(audioParam, params)
    setupVib(audioParam, params)
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      if (expected !== actual) { console.trace(`Assertion failed ${msg||''}.\n>>Expected: ${expected}\n>>Actual:   ${actual}`) }
    }
    let mockAp = () => { let ap = {ramps: 0}; ap.setValueAtTime = () => ap.ramps++; ap.linearRampToValueAtTime = () => ap.ramps++; return ap }
    let player = {events: []}
    let ev = (freq, endTime) => {
      let e = {freq: freq, endTime: endTime, voice: 0, _time: 0, _player: player, glide: 1/4}
      player.events.push(e)
      return e
    }
    // References an event holds to any other event are what leaked the whole note history, so
    // check for them directly rather than for the names the old code happened to use.
    let referencesAnEvent = (e, others) => Object.keys(e).some(k => others.includes(e[k])
      || (Array.isArray(e[k]) && e[k].some(v => others.includes(v))))

    { // An interval up and the same interval down move the same distance in pitch at every point
      let record = () => { let ap = {pts: []}; ap.setValueAtTime = (v) => ap.pts.push(v); ap.linearRampToValueAtTime = (v) => ap.pts.push(v); return ap }
      let up = record(), down = record()
      scheduleGlide(up, 0, 1, 220, 440, 440, 1)
      scheduleGlide(down, 0, 1, 440, 220, 220, 1)
      let near = (x, y) => Math.abs(x - y) < 1e-9
      assert(true, near(-1200, up.pts[0]) && near(0, up.pts[24]), 'glide up runs an octave below the target to the target')
      assert(true, up.pts.every((c, i) => near(c + 1200, -(down.pts[i] - 1200))), 'glide up and down are mirror images in pitch')
      assert(true, near(-1200 + 1200*Math.SQRT1_2, up.pts[12]), 'default curve covers sqrt(1/2) of the interval at half time')
    }

    let first = ev(100, 1)
    let ap1 = mockAp()
    pitchEffects(ap1, first)
    assert(0, ap1.ramps, 'the first event has nothing to glide from')

    let second = ev(200, 2)
    let ap2 = mockAp()
    pitchEffects(ap2, second)
    assert(25, ap2.ramps, 'the new event glides from the base events pitch')
    assert(25, ap1.ramps, 'and the still sounding base event is retrofitted with a glide to the new pitch')

    let ap2b = mockAp() // A second pitchEffects call on the same event (fm ops, multiwave)
    pitchEffects(ap2b, second)
    assert(25, ap2b.ramps, 'the events other pitch params glide too')
    assert(25, ap1.ramps, 'but the base is not retrofitted twice, which would double schedule it')

    assert(false, referencesAnEvent(first, [second]), 'a base event holds no reference to the event that glided from it')
    assert(false, referencesAnEvent(second, [first]), 'and an event holds no reference to its base events')

    let third = ev(300, 3) // The one entry lookup cache must not pin the previous generation either
    pitchEffects(mockAp(), third)
    assert(false, referencesAnEvent(third, [first, second]), 'nor to any earlier event')

    { // Live notes: releasing the newest held key glides the held voices back
      let livePlayer = {events: []}
      let recAp = () => { let ap = {pts: [], cancels: []}
        ap.cancelAndHoldAtTime = (t) => ap.cancels.push(t)
        ap.setValueAtTime = (v) => ap.pts.push(v)
        ap.linearRampToValueAtTime = (v) => ap.pts.push(v)
        return ap }
      let key = (freq, time) => {
        let e = {freq: freq, endTime: 1e6, voice: 0, _time: time, _player: livePlayer, glide: 1/4}
        livePlayer.events.push(e)
        let ap = recAp()
        pitchEffects(ap, e)
        return {e: e, ap: ap}
      }
      let release = (k, now) => { k.e._stopping = true; glideBack(k.e, now) }
      let near = (x, y) => Math.abs(x - y) < 1e-6
      let last = (ap) => ap.pts[ap.pts.length-1]

      let low = key(100, 1)
      let high = key(200, 2)
      assert(true, near(1200, last(low.ap)), 'the held low voice glides up to the high key')
      assert(2, low.ap.cancels[0], 'superseding whatever was scheduled from the glide start')
      assert('function', typeof high.e._glideBack)
      assert(false, referencesAnEvent(low.e, [high.e]) || referencesAnEvent(high.e, [low.e]), 'still no event references another')
      low.ap.pts = []
      high.ap.pts = []
      release(high, 5)
      assert(true, near(1200, low.ap.pts[0]) && near(0, last(low.ap)), 'releasing the high key glides the low voice back to its own pitch')
      assert(5, low.ap.cancels[1], 'starting at the release')
      assert(0, high.ap.pts.length, 'the released voice keeps its pitch')

      let high2 = key(200, 6) // Release the older key while a newer is held: no pitch change
      low.ap.pts = []
      high2.ap.pts = []
      release(low, 7)
      assert(0, low.ap.pts.length + high2.ap.pts.length, 'releasing an older key moves nothing')
      release(high2, 8)

      livePlayer.events = []
      let a = key(100, 10), b = key(150, 11), c = key(300, 12)
      a.ap.pts = []; b.ap.pts = []
      release(c, 13)
      assert(true, near(1200*Math.log2(150/100), last(a.ap)), 'with three held, the oldest glides to the middle key')
      assert(true, near(0, last(b.ap)), 'and the middle key back to its own pitch')
      b.ap.pts = []
      release(b, 14)
      assert(true, near(0, last(a.ap)), 'then releasing the middle key returns the oldest to its own pitch')
    }

    console.log('Pitch effects tests complete')
  }

  return pitchEffects
})
