'use strict'
define(function(require) {

  function mulberry32(a) {
    return function() {
      var t = a += 0x6D2B79F5;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    }
  }

  let edges = [177, 354, 707, 1414, 2828, 5657] // Octave band crossovers; 7 bands centred 125Hz..8kHz

  let lowpass = (x, fc, rate) => {
    let w = 2*Math.PI*fc/rate, cw = Math.cos(w), alpha = Math.sin(w)/(2*Math.SQRT1_2)
    let a0 = 1 + alpha
    let b0 = (1-cw)/2/a0, b1 = (1-cw)/a0, b2 = b0, a1 = -2*cw/a0, a2 = (1-alpha)/a0
    let y = new Float32Array(x.length)
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0
    for (let i = 0; i < x.length; i++) {
      let xi = x[i]
      let yi = b0*xi + b1*x1 + b2*x2 - a1*y1 - a2*y2
      x2 = x1; x1 = xi; y2 = y1; y1 = yi
      y[i] = yi
    }
    return y
  }

  // Velvet noise whose impulse spacing shrinks from ~5ms to 1 sample over `build` samples, then dense noise.
  // Impulses are scaled so the energy per sample stays constant: the build-up is in density, not level.
  let source = (n, build, rate, random) => {
    let out = new Float32Array(n)
    let startCell = Math.max(1, rate*0.005)
    let i = 0
    while (i < n && i < build) {
      let cell = Math.max(1, Math.round(startCell * Math.pow(1/startCell, i/build)))
      if (cell <= 1) { break }
      let at = i + Math.floor(random()*cell)
      if (at < n) { out[at] = (random() < 0.5 ? -1 : 1) * Math.sqrt(cell) }
      i += cell
    }
    for (; i < n; i++) { out[i] = (random()*2 - 1) * Math.sqrt(3) }
    return out
  }

  let decayBands = (x, start, length, hf, rate) => {
    let out = new Float32Array(x.length)
    let rem = x
    let fcs = edges.filter(f => f < rate*0.4)
    for (let b = 0; b <= fcs.length; b++) {
      let band
      if (b < fcs.length) {
        band = lowpass(rem, fcs[b], rate)
        let next = new Float32Array(rem.length)
        for (let i = 0; i < rem.length; i++) { next[i] = rem[i] - band[i] }
        rem = next
      } else {
        band = rem
      }
      let t60 = length * Math.pow(hf, b/edges.length)
      let k = Math.exp(-6.907755 / (t60*rate))
      let env = 1
      for (let i = start; i < x.length; i++) {
        out[i] += band[i] * env
        env *= k
      }
    }
    return out
  }

  let generateIR = ({rate, length, hf, predelay, size, er, build, width, seed}) => {
    let random = mulberry32(seed || 1)
    let start = Math.round(Math.max(0, predelay) * rate)
    let n = start + Math.max(1, Math.round(length * rate))
    let buildSamples = Math.max(0, build) * rate
    let a = source(n - start, buildSamples, rate, random)
    let b = source(n - start, buildSamples, rate, random)
    let th = Math.min(Math.max(width, 0), 1) * Math.PI/4
    let c = Math.cos(th), s = Math.sin(th)
    let l = new Float32Array(n), r = new Float32Array(n)
    for (let i = 0; i < a.length; i++) {
      l[start+i] = c*a[i] + s*b[i]
      r[start+i] = c*a[i] - s*b[i]
    }
    let taps = Math.round(6 + 18*Math.max(0, size))
    let span = Math.max(0.001, size*0.08) * rate
    let tapAmp = er * Math.sqrt(rate*0.004)
    for (let t = 0; t < taps; t++) {
      let tl = random(), tr = random()
      tr = tl + (tr - tl)*Math.min(Math.max(width, 0), 1)
      let gain = tapAmp * (random() < 0.5 ? -1 : 1)
      let il = start + Math.round(tl*span), ir = start + Math.round(tr*span)
      if (il < n) { l[il] += gain * (1 - 0.6*tl) }
      if (ir < n) { r[ir] += gain * (1 - 0.6*tr) }
    }
    l = decayBands(l, start, length, hf, rate)
    r = decayBands(r, start, length, hf, rate)
    let fade = Math.max(1, Math.round((n - start) * 0.05))
    for (let i = 0; i < fade; i++) {
      let g = 0.5 - 0.5*Math.cos(Math.PI * i/fade)
      l[n-1-i] *= g
      r[n-1-i] *= g
    }
    return [l, r]
  }

  let cache = new Map()
  let memo = (key, make) => {
    if (cache.has(key)) {
      let v = cache.get(key)
      cache.delete(key)
      cache.set(key, v)
      return v
    }
    let v = make()
    cache.set(key, v)
    if (cache.size > 16) { cache.delete(cache.keys().next().value) }
    return v
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      let x = JSON.stringify(expected)
      let a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed ${msg||''}.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }
    let p = {rate:8000, length:1, hf:0.25, predelay:0.01, size:0.5, er:0.5, build:0.05, width:1, seed:1}
    let [l, r] = generateIR(p)
    let [l2] = generateIR(p)
    assert(true, l.every((v,i) => v === l2[i]), 'deterministic')
    assert(8080, l.length)
    assert(true, l.every(Number.isFinite) && r.every(Number.isFinite), 'finite')
    assert(true, l.slice(0, 80).every(v => v === 0), 'predelay silent')
    assert(true, l.slice(80, 80+41).some(v => v !== 0), 'starts within the first velvet cell after predelay')
    assert(0, l[l.length-1])
    assert(true, l.some((v,i) => v !== r[i]), 'stereo decorrelated')
    let [m1, m2] = generateIR({...p, width:0})
    assert(true, m1.every((v,i) => v === m2[i]), 'width 0 is mono')

    let bandEnergy = (x, from, to, high) => { // crude split: first difference emphasises highs
      let e = 0
      for (let i = from; i < to; i++) { let v = high ? x[i]-x[i-1] : x[i]+x[i-1]; e += v*v }
      return e
    }
    let lowDrop = bandEnergy(l, 1000, 2000, false) / bandEnergy(l, 3000, 4000, false)
    let highDrop = bandEnergy(l, 1000, 2000, true) / bandEnergy(l, 3000, 4000, true)
    assert(true, highDrop > lowDrop*2, `highs decay faster ${highDrop} ${lowDrop}`)

    let made = 0
    let x = memo('irgen-test', () => { made++; return {} })
    assert(true, memo('irgen-test', () => { made++; return {} }) === x, 'memo hit')
    assert(1, made)
    cache.delete('irgen-test')

    console.log('IR gen tests complete')
  }

  return {
    mulberry32: mulberry32,
    generateIR: generateIR,
    memo: memo,
  }
})
