'use strict';
define(function (require) {
  let consoleOut = require('console')
  let system = require('play/system')
  let createSuperOsc = require('play/superosc-source')
  let {getBuffer} = require('play/samples')

  const RENDER_SECONDS = 1
  const MAX_VOICES = 1024
  const COMFORTABLE_LOAD = 0.7

  // Largest n with measure(n) >= 1: doubles from 1, then bisects between the last pass and the
  // first fail. measure is noisy, so the result is an estimate.
  let findMax = async (measure, log = () => {}) => {
    let results = []
    let m = async (n) => {
      let r = await measure(n)
      results.push({n, r})
      log(n, r)
      return r
    }
    let lo = 0, hi
    for (let n = 1; n <= MAX_VOICES; n *= 2) {
      if (await m(n) >= 1) { lo = n } else { hi = n; break }
    }
    if (hi === undefined) { return {max: lo, results} }
    while (hi - lo > 1) {
      let mid = Math.floor((lo + hi) / 2)
      if (await m(mid) >= 1) { lo = mid } else { hi = mid }
    }
    return {max: lo, results}
  }

  let loadSaw = () => new Promise((resolve) => {
    let buf = getBuffer('sample/wave/SAW.WAV', resolve)
    if (buf) { resolve(buf) }
  })

  let renderOnce = async (n, unison, saw) => {
    let sr = system.audio.sampleRate
    let ctx = new OfflineAudioContext(2, Math.round(sr * RENDER_SECONDS), sr)
    await createSuperOsc.addModule(ctx)
    let mix = ctx.createGain()
    mix.gain.value = 1 / n
    mix.connect(ctx.destination)
    let channels = unison >= 2 ? 2 : 1
    for (let i = 0; i < n; i++) {
      let osc = createSuperOsc(channels, ctx)
      osc.parameters.get('frequency').value = 110 * Math.pow(2, (i % 24) / 12)
      osc.parameters.get('unison').value = unison
      osc.parameters.get('unisonRatio').value = 1.01
      osc.parameters.get('unisonPan').value = 0.5
      osc.setWave(saw.getChannelData(0), 1, 0)
      osc.connect(mix)
      osc.start(0)
      osc.stop(RENDER_SECONDS - 128 / sr) // so the worklets terminate and leave the voice count
    }
    await new Promise(r => setTimeout(r, 50)) // let the wavetable postMessages land
    let t0 = performance.now()
    let out = await ctx.startRendering()
    let wall = (performance.now() - t0) / 1000
    let data = out.getChannelData(0)
    let peak = 0
    for (let i = 0; i < data.length; i++) { peak = Math.max(peak, Math.abs(data[i])) }
    return {r: RENDER_SECONDS / wall, peak}
  }

  let running = false
  let bench = async (unison) => {
    if (!window.AudioWorkletNode || !window.OfflineAudioContext) {
      consoleOut('bench: this browser has no AudioWorklet or OfflineAudioContext')
      return
    }
    running = true
    try {
      consoleOut(`bench: superosc notes, unison ${unison}, ${navigator.hardwareConcurrency || '?'} cores, ${system.audio.sampleRate} Hz, base latency ${Math.round((system.audio.baseLatency || 0) * 1000)} ms`)
      consoleOut(navigator.userAgent)
      let saw = await loadSaw()
      await renderOnce(1, unison, saw) // warm up the worklet JIT
      let silent = false
      let measure = async (n) => {
        let a = await renderOnce(n, unison, saw)
        let b = await renderOnce(n, unison, saw)
        if (a.peak === 0 || b.peak === 0) { silent = true }
        return Math.max(a.r, b.r)
      }
      let {max, results} = await findMax(measure, (n, r) => consoleOut(`  ${n} notes: ${r.toFixed(2)}x realtime`))
      if (silent) { consoleOut('🔴 bench: a render was silent, so these numbers are not trustworthy') }
      if (max === 0) { consoleOut('bench: cannot render even 1 note in real time'); return }
      let best = results.filter(x => x.r >= 1).reduce((a, x) => x.n > a.n ? x : a)
      let perNote = 1 / (best.r * best.n)
      consoleOut(`bench: max ≈ ${max} notes (unison ${unison}) in real time; ≈ ${Math.floor(COMFORTABLE_LOAD / perNote)} at ${COMFORTABLE_LOAD * 100}% load; one note ≈ ${(perNote * 100).toFixed(2)}% of the audio thread`)
    } catch (e) {
      consoleOut('🔴 bench failed: ' + e)
    } finally {
      running = false
    }
  }

  consoleOut.addCommand('bench', (args) => {
    if (running) { consoleOut('bench: already running'); return }
    let unison = args[0] === undefined ? 16 : Math.round(Number(args[0]))
    if (!(unison >= 1 && unison <= 16)) { consoleOut('Usage: bench [unison 1-16]'); return }
    bench(unison)
  })

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      if (expected !== actual) { console.trace(`bench ${msg} Assertion failed.\n>>Expected: ${expected}\n>>Actual:   ${actual}`) }
    }
    let run = async () => {
      let res = await findMax(async (n) => 40 / (n + 0.5))
      assert(39, res.max, 'linear model')
      assert(true, res.results.some(x => x.n === 64), 'doubling overshoots before bisecting')
      assert(0, (await findMax(async () => 0.5)).max, 'nothing in real time')
      assert(1, (await findMax(async (n) => n === 1 ? 1 : 0.9)).max, 'exactly one')
      assert(MAX_VOICES, (await findMax(async () => 100)).max, 'capped')
      console.log('Bench tests complete')
    }
    run()
  }

  return {findMax}
})
