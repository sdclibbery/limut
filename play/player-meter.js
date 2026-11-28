'use strict';
define(function (require) {
  let system = require('play/system')
  let playerPre = require('play/player-pre')

  let release = 0.05
  let rangeDb = 30
  let levelTopDb = -10 // A single synth note peaks around -27dBFS at the pre tap, a sample kick around -17

  let levelFromPeak = (peak, topDb) => {
    if (!(peak > 0)) { return 0 }
    let level = 1 + (20*Math.log10(peak) - (topDb || 0)) / rangeDb
    return Math.min(Math.max(level, 0), 1)
  }

  let follow = (env, peak, dt) => {
    if (peak >= env) { return peak }
    return peak + (env - peak) * Math.exp(-dt / release)
  }

  // The analyser window must be longer than a frame, or transients between reads are missed.
  let createMeter = (source) => {
    let analyser = system.audio.createAnalyser()
    analyser.fftSize = 2048
    source.connect(analyser)
    let data = new Float32Array(analyser.fftSize)
    let env = 0
    let lastRead
    let read = () => { // Smoothed peak amplitude
      let now = performance.now()
      if (lastRead !== undefined && now - lastRead < 4) { return env }
      let dt = lastRead === undefined ? 0 : (now - lastRead) / 1000
      lastRead = now
      analyser.getFloatTimeDomainData(data)
      let peak = 0
      for (let i = 0; i < data.length; i++) {
        let a = Math.abs(data[i])
        if (a > peak) { peak = a }
      }
      env = follow(env, peak, dt)
      return env
    }
    let disconnect = () => { try { source.disconnect(analyser) } catch (e) {} }
    return { read, disconnect }
  }

  // Session-lifetime post-fx tap per player id, fed by every fx chain output (and a bus's output
  // when it has no fx), so a crossfading old and new chain both count. With no meter on it the
  // tap has no outputs, so it is never rendered.
  let postTaps = {}
  let postTap = (id) => {
    id = id.toLowerCase()
    if (!postTaps[id]) { postTaps[id] = system.audio.createGain() }
    return postTaps[id]
  }

  // Session lifetime, like play/player-pre: survives redefinition and forward references.
  let meters = { pre:{}, post:{} }
  let playerLevel = (id, post) => {
    id = id.toLowerCase()
    let ms = post ? meters.post : meters.pre
    if (!ms[id]) { ms[id] = createMeter(post ? postTap(id) : playerPre.getOrCreate(id)) }
    return levelFromPeak(ms[id].read(), levelTopDb)
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      if (Math.abs(expected - actual) > 1e-6) { console.trace(`Assertion failed.\n>>Expected: ${expected}\n>>Actual: ${actual}${msg?'\n'+msg:''}`) }
    }

    assert(0, levelFromPeak(0))
    assert(0, levelFromPeak(-1))
    assert(1, levelFromPeak(1))
    assert(1, levelFromPeak(2))
    assert(0.5, levelFromPeak(10**(-15/20)))
    assert(0, levelFromPeak(10**(-40/20)))
    assert(1, levelFromPeak(10**(-10/20), -10))
    assert(0.5, levelFromPeak(10**(-25/20), -10))
    assert(0, levelFromPeak(10**(-40/20), -10))

    assert(0.8, follow(0.2, 0.8, 1/60)) // Instant attack
    assert(0.5 * Math.exp(-1), follow(0.5, 0, release)) // Release time constant
    assert(0.5, follow(0.5, 0, 0)) // No time passed: no decay
    assert(follow(0.5, 0, 1/30), follow(follow(0.5, 0, 1/60), 0, 1/60)) // Frame rate independent

    let m = createMeter(system.audio.createGain())
    assert(0, m.read()) // Silent source
    m.disconnect()

    console.log('player-meter tests complete')
  }

  return { createMeter, playerLevel, postTap, levelFromPeak, levelTopDb }
})
