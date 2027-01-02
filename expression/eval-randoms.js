'use strict';
define(function(require) {
  let evalOperator = require('expression/eval-operator')
  let param = require('player/default-param')
  let randFunction = require('functions/rand')
  let {piecewise,addSegmentData} = require('expression/eval-piecewise')
  let {units} = require('units')
  let sections = require('section/sections')

  let step = () => 0
  let linear = (i) => i

  // `x` (sectionRelative) counts time from when the active section started its run (repeats of the
  // same section don't restart it), so the sequence restarts on each section change. Clamped
  // to >=0 so the sub-beat negative transient at a section boundary doesn't glitch the sequence.
  let beatFn = (sectionRelative) => sectionRelative ? (b) => Math.max(0, b - sections.runStartBeat) : (b) => b

  let parseRangedRandom = (vs, is, ss, sectionRelative) => {
    let state = {} // Create a state store for this parse instance
    let lo = param(vs[0], 0)
    let hi = param(vs[1], 1)
    let bt = beatFn(sectionRelative)
    let p = (e,b,er,m) => randFunction(m, e, bt(b), state)
    return piecewise([lo, hi], [linear, step], [1,0], p, {})
  }

  let parseRandom = (vs, is, ss, sectionRelative) => {
    let state = {} // Create a state store for this parse instance
    let bt = beatFn(sectionRelative)
    if (vs.length == 0) { // Default to random between 0 and 1
      return (e,b,er,m) => randFunction(m, e, bt(b), state)
    } else { // Choose from a list
      is = is.map(i => i || step)
      ss = ss.map(s => s!==undefined ? s : 1)
      let p = (e,b,er,m) => randFunction(m, e, bt(b), state)
      return piecewise(vs, is, ss, p, {normalise:true})
    }
  }

  let add = (a,b) => a+b
  let mul = (a,b) => a*b
  let lerpValue = (lerp, pre, post) => {
    return evalOperator(add,
      evalOperator(mul, 1-lerp, pre),
      evalOperator(mul, lerp, post)
    )
  }

  let hash = (n) => {
    n += 213.43254
    n *= n
    let r = ((n*n*n*n)%951.135664)/951.135664
    return r
  }
  let bnoise = (x) => {
    let i = Math.trunc(x)
    let f = x%1
    let k = hash(i)
    let r = f*(f-1.0)*((16.0*k-4.0)*f*(f-1.0)-1.0)
    return r
  }
  let simpleNoise = (vs, period, sectionRelative) => {
    let seed = Math.random()*10000
    let bt = beatFn(sectionRelative)
    let noise = (e,b, evalRecurse, modifiers) => {
      if (modifiers && modifiers.seed !== undefined) {
        seed = units(modifiers.seed, 'b')
      }
      period = units(period, 'b')
      let value = bt(b) + seed
      let result = (
          bnoise(value*1/period)*2
          +(1-bnoise(value*2.3/period))*1
        )/3
      let evs = vs.map(v => evalRecurse(v, e,b))
      if (evs.length >= 2) {
        let lo = evs[0]
        let hi = evs[evs.length-1]
        result = lerpValue(result, lo, hi)
      }
      return result
    }
    noise.nextBoundary = (b) => { // The curve has a join at each integer of either bnoise argument
      let value = bt(b) + seed
      let nextJoin = (size) => (Math.floor(value/size + 1e-9) + 1)*size
      let next = Math.min(nextJoin(period), nextJoin(period/2.3))
      return next - seed + (sectionRelative ? sections.runStartBeat : 0)
    }
    return noise
  }

  // Adds @s segment data to a random or noise. The time modifiers stay on `inner` so that the beat
  // here is the real one, which is what the segment scheduler needs.
  let segmented = (inner, modifiers) => {
    let segmentWrapper = {}
    let evalBeats = (v, e,b,er) => {
      if (v === undefined) { return undefined }
      let beats = units(er(v, e,b), 'b')
      return beats > 0 ? beats : undefined
    }
    return (e,b,er) => {
      let v = er(inner, e,b)
      let per = modifiers && evalBeats(modifiers.per, e,b,er)
      let step = modifiers && evalBeats(modifiers.step, e,b,er)
      let modBeat = per ? b%per : b
      let next, power
      if (step) {
        next = (Math.floor(modBeat/step + 1e-9) + 1)*step
        power = 0
      } else {
        next = inner.nextBoundary(modBeat)
        power = 3
      }
      if (per) { next = Math.min(next, per) }
      return addSegmentData(v, segmentWrapper, next + (b - modBeat), power)
    }
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

    let assert = (expected, actual, msg) => {
      if (expected !== actual) { console.trace(`Assertion failed ${msg}.\n>>Expected equal:\n  ${expected}\n>>Actual:\n  ${actual}`) }
    }
    let assertNotEqual = (expected, actual, msg) => {
      if (expected === actual) { console.trace(`Assertion failed ${msg}.\n>>Expected unequal:\n  ${expected}\n>>Actual:\n  ${actual}`) }
    }
    let assertIs1OfEveryTime = (expected, getter) => {
      for (let i=0; i<20; i++) {
        let r = getter(i)
        if (!expected.includes(r)) { console.trace(`Assertion failed index ${i}.\n>>Expected one of:\n  ${expected}\n>>Actual:\n  ${r}`) }
      }
    }
    let assertIsInRangeEveryTime = (lo, hi, getter) => {
      for (let i=0; i<20; i++) {
        let r = getter(i)
        if (r === undefined || isNaN(r) || r<lo || r>hi) { console.trace(`Assertion failed index ${i}.\n>>Expected in range:\n  ${lo} - ${hi}\n>>Actual:\n  ${r}`) }
      }
    }
    let assertIsDifferentEveryTime = (getter) => {
      let old = getter(0)
      for (let i=1; i<=20; i++) {
        let next = getter(i)
        assertNotEqual(old, next, `Index: ${i}`)
        old = next
      }
    }
    let assertIsCloseEveryTime = (getter) => {
      let last = getter(0)
      for (let i=1; i<=20; i++) {
        let v = getter(i)
        if (Math.abs(v-last) > 0.1) { console.trace(`Assertion failed index ${i}.\n>>Expected ${v} to be close to ${last}`) }
        last = v
      }
    }
    let {evalParamFrame} = require('player/eval-param')
    let ev = (c) => {return{count:c}}
    let p, r

    p = parseRandom([], [], [])
    assertIsInRangeEveryTime(0,1, () => evalParamFrame(p,ev(0),0))
    
    p = parseRandom([3,5], [undefined,undefined], [undefined,undefined])
    assertIs1OfEveryTime([3,5], () => evalParamFrame(p,ev(0),0))

    p = parseRangedRandom([3,5], [undefined,undefined], [undefined,undefined])
    assertIsInRangeEveryTime(3,5, () => evalParamFrame(p,ev(0),0))

    p = parseRangedRandom([5,3], [undefined,undefined], [undefined,undefined])
    assertIsInRangeEveryTime(3,5, () => evalParamFrame(p,ev(0),0))

    p = parseRangedRandom([3], [undefined], [undefined])
    assertIsInRangeEveryTime(0,3, () => evalParamFrame(p,ev(0),0))

    // Give correct value even when evalled out of time order
    p = parseRangedRandom([-1,1], 1/4)
    evalParamFrame(p,ev(1),1) // equivalent to a later event being evalled per event
    assertIsDifferentEveryTime((i) => evalParamFrame(p,ev(i/4),i/4))

    // Non fixed value when not seeded
    p = parseRandom([], [], [])
    assertNotEqual(0.3853306171949953, evalParamFrame(p,ev(0),0))

    // Same sequence every time when seeded
    p = parseRandom([], [], [])
    p.modifiers = {seed:1}
    assert(0.3853306171949953, evalParamFrame(p,ev(0),0))
    assert(0.5050126616843045, evalParamFrame(p,ev(1/4),1/4))
    assert(0.6197433876805007, evalParamFrame(p,ev(1/2),1/2))
    assert(0.8054445369634777, evalParamFrame(p,ev(3/4),3/4))
    assert(0.8534541970584542, evalParamFrame(p,ev(1),1))
    assert(0.35433487710542977, evalParamFrame(p,ev(2),2))
    assert(0.08498840616084635, evalParamFrame(p,ev(3),3))
    assert(0.8467781520448625, evalParamFrame(p,ev(4),4))

    // Shifted sequence when bump seed
    p = parseRandom([], [], [])
    p.modifiers = {seed:1}
    assert(0.3853306171949953, evalParamFrame(p,ev(0),0))
    assert(0.8534541970584542, evalParamFrame(p,ev(1),1))
    assert(0.35433487710542977, evalParamFrame(p,ev(2),2))
    assert(0.08498840616084635, evalParamFrame(p,ev(3),3))
    p = parseRandom([], [], [])
    p.modifiers = {seed:2}
    assert(0.3672695131972432, evalParamFrame(p,ev(0),0))
    assert(0.3853306171949953, evalParamFrame(p,ev(1),1))
    assert(0.8534541970584542, evalParamFrame(p,ev(2),2))
    assert(0.35433487710542977, evalParamFrame(p,ev(3),3))

    p = parseRandom([], [], [])
    p.modifiers = {seed:0}
    assertIsInRangeEveryTime(0,1, () => evalParamFrame(p,ev(0),0))

    p = parseRandom([], [], [])
    p.modifiers = {seed:-100}
    assertIsInRangeEveryTime(0,1, () => evalParamFrame(p,ev(0),0))

    p = simpleNoise([], 1)
    assertIsInRangeEveryTime(0,1, () => evalParamFrame(p,ev(0),0))

    p = simpleNoise([3,5], 1)
    assertIsInRangeEveryTime(3,5, () => evalParamFrame(p,ev(0),0))

    // Same sequence every time when seeded
    p = simpleNoise([], 1)
    p.modifiers = {seed:1}
    assert(0.1989616905192142, evalParamFrame(p,ev(0),0))
    assert(0.503624927728974, evalParamFrame(p,ev(1/4),1/4))
    assert(0.3226893881270972, evalParamFrame(p,ev(1),1))

    //Noise should be smooth
    p = simpleNoise([], 4)
    assertIsCloseEveryTime((i)=>p(ev(i/20),i/20,evalParamFrame))

    p = simpleNoise([], 4)
    p.modifiers = {seed:1}
    assertIsCloseEveryTime((i)=>p(ev(i/11),i/11,evalParamFrame))

    // Section-relative (x suffix): index from sections.runStartBeat, not beat 0
    let sections = require('section/sections')
    let savedStart = sections.runStartBeat
    sections.runStartBeat = 4
    // Noise
    let plainN = simpleNoise([], 1); plainN.modifiers = {seed:1}
    let relN = simpleNoise([], 1, true); relN.modifiers = {seed:1}
    assert(evalParamFrame(plainN,ev(0),0), evalParamFrame(relN,ev(4),4)) // section start reads as beat 0
    // Random
    let plainR = parseRandom([], [], []); plainR.modifiers = {seed:1}
    let relR = parseRandom([], [], [], true); relR.modifiers = {seed:1}
    assert(evalParamFrame(plainR,ev(0),0), evalParamFrame(relR,ev(4),4))
    // Ranged random
    let plainRR = parseRangedRandom([0,9], [undefined,undefined], [undefined,undefined]); plainRR.modifiers = {seed:1}
    let relRR = parseRangedRandom([0,9], [undefined,undefined], [undefined,undefined], true); relRR.modifiers = {seed:1}
    assert(evalParamFrame(plainRR,ev(0),0), evalParamFrame(relRR,ev(4),4))
    // Sub-beat negative section-relative time (boundary transient) clamps to the section start
    assert(evalParamFrame(relN,ev(4),4), evalParamFrame(relN,ev(3.9),3.9))
    assert(evalParamFrame(relR,ev(4),4), evalParamFrame(relR,ev(3.9),3.9))
    assert(evalParamFrame(relRR,ev(4),4), evalParamFrame(relRR,ev(3.9),3.9))
    sections.runStartBeat = savedStart

    console.log('Eval random tests complete')
  }

  return {
    parseRandom: parseRandom,
    parseRangedRandom: parseRangedRandom,
    simpleNoise: simpleNoise,
    segmented: segmented,
  }
})