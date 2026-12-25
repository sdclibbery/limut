'use strict';
define(function(require) {
  let param = require('player/default-param')
  let parsePattern = require('pattern/parse-pattern.js')
  let {initTimingContext,stepToCount,patternTotalLength} = require('pattern/timing.js')
  let sections = require('section/sections')
  let {evalParamFrame} = require('player/eval-param')

  let expandDefaultFlags = (event) => {
    let sh = event['#'] || 0
    let fl = event['b'] || 0
    let sharp = sh-fl
    if (sharp) { event.sharp = sharp }
    let lo = event['^'] ? Math.pow(3/2, event['^']) : 1
    let qu = event['v'] ? Math.pow(2/3, event['v']) : 1
    let loud = lo*qu
    if (loud !== 1) { event.loud = loud }
    let lon = event['='] ? Math.pow(3/2, event['=']) : 1
    let sho = event['!'] ? Math.pow(2/3, event['!']) : 1
    let long = lon*sho
    if (long !== 1) { event.long = long }
  }

  // Anchored patterns step in beats relative to their origin, but a dur timevar must see the real beat
  let shiftDur = (dur, shift) => {
    if (typeof dur === 'number' || shift === 0) { return dur }
    return (event, beat) => evalParamFrame(dur, {idx:event.idx, count:event.count + shift}, beat + shift)
  }

  // Origin that makes the pattern finish at end. The length depends on dur, which can depend on where
  // the pattern starts, so iterate. If it doesn't settle, durShift still gives a finish exactly at end.
  let measureFromEnd = (pattern, dur, windowStart, end) => {
    let origin = windowStart
    let durShift
    for (let i = 0; i < 8 && origin !== durShift; i++) {
      durShift = origin
      let {finite, total, passLength} = patternTotalLength(pattern, shiftDur(dur, durShift))
      origin = end - (finite ? total : passLength*Math.ceil((end - windowStart)/passLength))
    }
    return {origin, durShift, dur, windowStart, end}
  }

  let root = (patternStr, params) => {
    patternStr = patternStr.trim()
    if (!patternStr) { return () => [] }
    let state = {
      str: patternStr,
      idx: 0,
    }
    let pattern = parsePattern(state)
    let tc = {}
    let firstInit = true
    let measured
    let result = (count) => {
      let dur = param(result.params.dur, 1)
      let origin = 0
      let durShift
      let end = Infinity
      let windowStart = sections.runStartBeat
      if (pattern.period) {
        windowStart += pattern.period*Math.floor((count - windowStart)/pattern.period)
        end = windowStart + pattern.period
      }
      if (pattern.anchor === 'sectionStart') {
        origin = windowStart
        if (tc.origin !== origin) {
          // Started part way into a run or window: wait for the next one rather than play now
          let skip = tc.origin === undefined && !pattern.playFromStart && count > origin
          tc = {origin:origin, skip:skip}
        }
        if (tc.skip) { return [] }
      } else if (pattern.anchor === 'sectionEnd') {
        if (!pattern.period) { end = sections.runEndBeat(count) }
        if (end === undefined) { tc = {}; return [] }
        if (measured === undefined || measured.dur !== dur || measured.end !== end || measured.windowStart !== windowStart) {
          measured = measureFromEnd(pattern, dur, windowStart, end)
          tc = {} // Measuring stepped the pattern, so it must be repositioned
        }
        origin = measured.origin
        durShift = measured.durShift
        if (tc.origin !== origin) { tc = {origin:origin} }
      }
      dur = shiftDur(dur, durShift !== undefined ? durShift : origin)
      let rel = count - origin
      if (pattern.anchor !== 'sectionEnd') { rel = Math.max(0, rel) }
      if (rel <= -1) { return [] }
      // Not asked for some beats (eg its player id held a keyboard player meanwhile; keepState carries
      // the pattern across): restart where a fresh pattern would be, or every missed step plays at once
      if (tc.lastRel !== undefined && rel > tc.lastRel + 1 + 1e-9) { tc.inited = false }
      tc.lastRel = rel
      if (!tc.inited) {
        tc.inited = true
        // A fractional origin inside this beat inits as a start from step 0
        initTimingContext(tc, Math.max(0, rel), pattern, dur, firstInit && pattern.playFromStart && pattern.anchor !== 'sectionEnd')
        firstInit = false
        if (pattern.start) {
          pattern.start() // Tell the pattern TC init is complete and from now on, it'll be real operation
        }
      }
      return stepToCount(rel, dur, pattern, tc)
              .filter(({value,_time}) => value !== undefined && rel + _time + origin < end - 1e-9) // Discard rests, and anything past the anchor's end
              .map(event => {
                event.count += origin
                expandDefaultFlags(event)
                for (let k in result.params) {
                  if (k != '_time' && k != 'value' && k != 'dur' && k != 'pattern') {
                    event[k] = result.params[k]
                  }
                }
                return event
              })
    }
    result.params = params
    return result
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual, msg) => {
      let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
      let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}\n${msg}`) }
    }
    let assertSamePattern = (a, b) => {
      for (let i=0; i<30; i++) {
        assert(b(i), a(i), `i: ${i}`)
      }
    }
    let clearIdx = e => { delete e.idx; return e }
    let assertSameRootPatternWithDurs = (as, bs) => {
      let idxDur = ({idx}) => [3/4,3/4,2/4][idx % 3]
      let countDur = ({count}) => count+1
      let subParamDur = ()=>{ return {value: ()=>1 }}
      [0.3,1/3,2/3,1,3/2,3,idxDur,countDur,subParamDur].forEach(dur => {
        let a = root(as, {dur:dur})
        let b = root(bs, {dur:dur})
        for (let i=0; i<30; i++) {
          assert(b(i), a(i), `dur: ${dur}; i: ${i}`)
        }
      })
    }
    let assertSamePatternIgnoringIdx = (a, b) => {
      for (let i=0; i<30; i++) {
        assert(
          b(i).map(clearIdx), // Remove idx fields from both sides before comparison
          a(i).map(clearIdx),
          `i: ${i}`
        )
      }
    }
    let byCountThenValue = (a,b) => {
      let cd = a.count - b.count
      if (Math.abs(cd) > 0.0001) { return cd}
      return a.value - b.value
    }
    let assertSameAsParallel = (a, b, c) => {
      for (let i=0; i<30; i++) {
        let combined = b(i).concat(c(i))
        assert(
          combined.map(clearIdx).sort(byCountThenValue),
          a(i).map(clearIdx).sort(byCountThenValue),
          `i: ${i}`)
      }
    }
    let assertSameWhenStartLater = (pc) => {
      let a = pc() // Create the base pattern once and step through
      for (let i=0; i<30; i++) {
        assert(a(i), pc()(i), `i: ${i}`) // Create the comparison pattern every time
      }
    }
    let p

    assert([], root('', {})(0))
    assert([], root('()', {})(0))
    assert([], root('[]', {})(0))
    assert([], root('<>', {})(0))

    p = root('0', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:0,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:2}], p(2))

    p = root('0', {amp:3})
    assert([{value:0,dur:1,_time:0,count:0,idx:0, amp:3}], p(0))
    p.params = {amp:5} // Can change the params (this is what will happen on code update)
    assert([{value:0,dur:1,_time:0,count:1,idx:1, amp:5}], p(1))

    p = root('01', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))
    assert([{value:1,dur:1,_time:0,count:3,idx:1}], p(3))

    p = root('`loop`', {})
    assert([{value:'l',dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:'o',dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:'o',dur:1,_time:0,count:2,idx:2}], p(2))
    assert([{value:'p',dur:1,_time:0,count:3,idx:3}], p(3))
    assert([{value:'l',dur:1,_time:0,count:4,idx:0}], p(4))

    p = root('0.1', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:1}], p(2))

    p = root('01.2', {dur:1/2})
    assert([{value:0,dur:1/2,_time:0,count:0,idx:0},{value:1,dur:1/2,_time:1/2,count:1/2,idx:1}], p(0))
    assert([{value:2,dur:1/2,_time:1/2,count:3/2,idx:2}], p(1))

    p = root('01.2', {dur:1/4})
    assert([{value:0,dur:1/4,_time:0,count:0,idx:0},{value:1,dur:1/4,_time:1/4,count:1/4,idx:1},{value:2,dur:1/4,_time:3/4,count:3/4,idx:2}], p(0))
    assert([{value:0,dur:1/4,_time:0,count:1,idx:0},{value:1,dur:1/4,_time:1/4,count:5/4,idx:1},{value:2,dur:1/4,_time:3/4,count:7/4,idx:2}], p(1))

    p = root('01', {dur:2})
    assert([{value:0,dur:2,_time:0,count:0,idx:0}], p(0))
    assert([], p(1))
    assert([{value:1,dur:2,_time:0,count:2,idx:1}], p(2))
    assert([], p(3))
    assert([{value:0,dur:2,_time:0,count:4,idx:0}], p(4))

    p = root('01', {dur:2.5})
    assert([{value:0,dur:2.5,_time:0,count:0,idx:0}], p(0))
    assert([], p(1))
    assert([{value:1,dur:2.5,_time:1/2,count:2.5,idx:1}], p(2))
    assert([], p(3))
    assert([], p(4))
    assert([{value:0,dur:2.5,_time:0,count:5,idx:0}], p(5))

    p = root('0[12]', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1/2,_time:0,count:1,idx:1},{value:2,dur:1/2,_time:1/2,count:3/2,idx:2}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))

    p = root('0', {})
    assert([{value:0,dur:1,_time:0,count:2,idx:2}], p(2)) // Start at count 2
    assert([{value:0,dur:1,_time:0,count:3,idx:3}], p(3))

    p = root('0123', {})
    assert([{value:2,dur:1,_time:0,count:2,idx:2}], p(2)) // Start at count 2
    assert([{value:3,dur:1,_time:0,count:3,idx:3}], p(3))
    assert([{value:0,dur:1,_time:0,count:4,idx:0}], p(4))

    p = root('0123', {dur:1/2})
    assert([{value:2,dur:1/2,_time:0,count:1,idx:2},{value:3,dur:1/2,_time:1/2,count:3/2,idx:3}], p(1)) // Start at 1
    assert([{value:0,dur:1/2,_time:0,count:2,idx:0},{value:1,dur:1/2,_time:1/2,count:5/2,idx:1}], p(2))

    p = root('01', {dur:2})
    assert([], p(1)) // Start at 1
    assert([{value:1,dur:2,_time:0,count:2,idx:1}], p(2))

    p = root('01', {dur:()=>1})
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1)) // Start at 1
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))

    p = root('012'.repeat(128), {}) // Very long string
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1)) // Start at 1
    assert([{value:2,dur:1,_time:0,count:2,idx:2}], p(2))
    assert([{value:0,dur:1,_time:0,count:3,idx:3}], p(3)) // As if its a single step pattern

    p = root('0', {dur:({idx})=>{ return {value:idx%2 ? 3 : 1}}}) // idx based duration
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:0,dur:3,_time:0,count:1,idx:1}], p(1))
    assert([], p(2))
    assert([], p(3))
    assert([{value:0,dur:1,_time:0,count:4,idx:2}], p(4))
  
    p = root('0', {dur:({idx})=>{ return {value:idx%2 ? 3 : 1}}})
    assert([{value:0,dur:1,_time:0,count:4,idx:2}], p(4))
    assert([{value:0,dur:3,_time:0,count:5,idx:3}], p(5))
    assert([], p(6))
    assert([], p(7))
    assert([{value:0,dur:1,_time:0,count:8,idx:4}], p(8))
  
    p = root('xo', {dur:({idx})=> idx%2 ? 1/4 : 3/4})
    assert([{value:'x',dur:3/4,_time:0,count:0,idx:0},{value:'o',dur:1/4,_time:3/4,count:3/4,idx:1}], p(0))
    assert([{value:'x',dur:3/4,_time:0,count:1,idx:0},{value:'o',dur:1/4,_time:3/4,count:7/4,idx:1}], p(1))
    assert([{value:'x',dur:3/4,_time:0,count:2,idx:0},{value:'o',dur:1/4,_time:3/4,count:11/4,idx:1}], p(2))
    assert([{value:'x',dur:3/4,_time:0,count:3,idx:0},{value:'o',dur:1/4,_time:3/4,count:15/4,idx:1}], p(3))
  
    p = root('xo', {dur:({idx})=> idx%2 ? 1/4 : 1})
    assert([{value:'x',dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:'o',dur:1/4,_time:0,count:1,idx:1},{value:'x',dur:1,_time:1/4,count:5/4,idx:0}], p(1))
    assert([{value:'o',dur:1/4,_time:1/4,count:9/4,idx:1},{value:'x',dur:1,_time:1/2,count:10/4,idx:0}], p(2))
    assert([{value:'o',dur:1/4,_time:1/2,count:14/4,idx:1},{value:'x',dur:1,_time:3/4,count:15/4,idx:0}], p(3))
    assert([{value:'o',dur:1/4,_time:3/4,count:19/4,idx:1}], p(4))
    assert([{value:'x',dur:1,_time:0,count:20/4,idx:0}], p(5))
  
    p = root('x', {dur:({count})=>count+1})
    assert([{value:'x',dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:'x',dur:2,_time:0,count:1,idx:1}], p(1))
    assert([], p(2))
    assert([{value:'x',dur:4,_time:0,count:3,idx:2}], p(3))
  
    p = root('x', {dur:({idx})=>[3/4,3/4,2/4][idx % 3]})
    assert([{value:'x',dur:3/4,_time:0,count:0,idx:0},{value:'x',dur:3/4,_time:3/4,count:3/4,idx:1}], p(0))
    assert([{value:'x',dur:2/4,_time:1/2,count:3/2,idx:2}], p(1))
  
    p = root('0', {dur:()=>{ return {value:1}}})
    assert([{value:0,dur:1,_time:0,count:4,idx:4}], p(4))
    assert([{value:0,dur:1,_time:0,count:5,idx:5}], p(5))
  
    p = root('0<12>', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))
    assert([{value:2,dur:1,_time:0,count:3,idx:1}], p(3))
    assert([{value:0,dur:1,_time:0,count:4,idx:0}], p(4))

    p = root('(0[12])', {})
    assert([
      {value:0,dur:1,_time:0,count:0,idx:0},
      {value:1,dur:1/2,_time:0,count:0,idx:0},
      {value:2,dur:1/2,_time:1/2,count:1/2,idx:1}
    ], p(0))

    p = root('([01]2)', {})
    assert([
      {value:2,dur:1,_time:0,count:0,idx:0},
      {value:0,dur:1/2,_time:0,count:0,idx:0},
      {value:1,dur:1/2,_time:1/2,count:1/2,idx:1}
    ], p(0))

    p = root('(0[12])', {})
    assert([
      {value:0,dur:1,_time:0,count:3,idx:0},
      {value:1,dur:1/2,_time:0,count:3,idx:0},
      {value:2,dur:1/2,_time:1/2,count:3+1/2,idx:1}
    ], p(3))

    p = root('<1[23]>', {})
    assert([{value:1,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:2,dur:1/2,_time:0,count:1,idx:1},{value:3,dur:1/2,_time:1/2,count:3/2,idx:2}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:3}], p(2))

    p = root('(1<23>)', {})
    assert([{value:1,dur:1,_time:0,count:0,idx:0},{value:2,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1},{value:3,dur:1,_time:0,count:1,idx:1}], p(1))

    p = root('(<1(23)>)', {})
    assert([{value:1,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:2,dur:1,_time:0,count:1,idx:1},{value:3,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:2}], p(2))

    p = root('<[1(23)]>', {})
    assert([{value:1,dur:1/2,_time:0,count:0,idx:0},{value:2,dur:1/2,_time:1/2,count:1/2,idx:1},{value:3,dur:1/2,_time:1/2,count:1/2,idx:1}], p(0))

    p = root('<1<.3>>_', {})
    assert([{value:1,dur:2,_time:0,count:0,idx:0}], p(0))
    assert([], p(1))
    assert([], p(2))
    assert([], p(3))
    assert([{value:1,dur:2,_time:0,count:4,idx:1}], p(4))
    assert([], p(5))
    assert([{value:3,dur:2,_time:0,count:6,idx:2}], p(6))
    assert([], p(7))

    p = root('<1[2<34>]>', {})
    assert([{value:1,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:2,dur:1/2,_time:0,count:1,idx:1},{value:3,dur:1/2,_time:1/2,count:3/2,idx:2}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:3}], p(2))
    assert([{value:2,dur:1/2,_time:0,count:3,idx:4},{value:4,dur:1/2,_time:1/2,count:3+1/2,idx:5}], p(3))

    p = root('[1<2[34]>]', {})
    assert([{value:1,dur:1/2,_time:0,count:0,idx:0},{value:2,dur:1/2,_time:1/2,count:1/2,idx:1}], p(0))
    assert([{value:1,dur:1/2,_time:0,count:1,idx:0},{value:3,dur:1/4,_time:1/2,count:1+1/2,idx:1},{value:4,dur:1/4,_time:3/4,count:1+3/4,idx:2}], p(1))

    p = root('(0<1[2<3[45]>]>)', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0},{value:1,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:0,dur:1,_time:0,count:1,idx:1},{value:2,dur:1/2,_time:0,count:1,idx:1},{value:3,dur:1/2,_time:1/2,count:1+1/2,idx:2}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:3},{value:1,dur:1,_time:0,count:2,idx:3}], p(2))
    assert([{value:0,dur:1,_time:0,count:3,idx:4},{value:2,dur:1/2,_time:0,count:3,idx:4},{value:4,dur:1/4,_time:1/2,count:3+1/2,idx:5},{value:5,dur:1/4,_time:3/4,count:3+3/4,idx:6}], p(3))

    p = root('([01][234])', {})
    assert([
      {value:0,dur:1/2,_time:0,count:0,idx:0},
      {value:2,dur:1/3,_time:0,count:0,idx:0},
      {value:3,dur:1/3,_time:1/3,count:1/3,idx:1},
      {value:1,dur:1/2,_time:1/2,count:1/2,idx:2},
      {value:4,dur:1/3,_time:2/3,count:2/3,idx:3},
    ], p(0))

    p = root('([01][2(34)5])', {})
    assert([
      {value:0,dur:1/2,_time:0,count:0,idx:0},
      {value:2,dur:1/3,_time:0,count:0,idx:0},
      {value:3,dur:1/3,_time:1/3,count:1/3,idx:1},
      {value:4,dur:1/3,_time:1/3,count:1/3,idx:1},
      {value:1,dur:1/2,_time:1/2,count:1/2,idx:2},
      {value:5,dur:1/3,_time:2/3,count:2/3,idx:3},
    ], p(0))

    p = root('[0(1[2(34)])]', {})
    assert([
      {value:0,dur:1/2,_time:0,count:0,idx:0},
      {value:1,dur:1/2,_time:1/2,count:1/2,idx:1},
      {value:2,dur:1/4,_time:1/2,count:1/2,idx:1},
      {value:3,dur:1/4,_time:3/4,count:3/4,idx:2},
      {value:4,dur:1/4,_time:3/4,count:3/4,idx:2},
    ], p(0))

    p = root('+', {})
    assert([{value:'+',dur:1,_time:0,count:0,idx:0}], p(0))

    p = root('12 loop 2', {})
    assert([{value:1,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:2,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:0}], p(2))
    assert([{value:2,dur:1,_time:0,count:3,idx:1}], p(3))
    assert([], p(4))
    assert([], p(5))
    assert([], p(6))

    p = root('1 loop 1', {})
    assert([{value:1,dur:1,_time:0,count:3,idx:3}], p(3))
    assert([], p(4))

    p = root('1 loop 3', {})
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:2}], p(2))
    assert([{value:1,dur:1,_time:0,count:3,idx:3}], p(3))
    assert([], p(4))

    p = root('12 loop 1', {})
    assert([{value:1,dur:1,_time:0,count:2,idx:0}], p(2))
    assert([{value:2,dur:1,_time:0,count:3,idx:1}], p(3))
    assert([], p(4))

    p = root('12 loop 1', {})
    assert([{value:2,dur:1,_time:0,count:3,idx:1}], p(3)) // Only get half the pattern as starting part way through
    assert([], p(4))

    p = root('1', {dur:3/2})
    assert([{value:1,dur:3/2,_time:1/2,count:4+1/2,idx:3}], p(4))
    assert([], p(5))
    assert([{value:1,dur:3/2,_time:0,count:6,idx:4}], p(6))
    p = root('1 loop 1', {dur:3/2})
    assert([{value:1,dur:3/2,_time:0,count:3,idx:2}], p(3))
    assert([], p(4))
    assert([], p(5))
    p = root('1 loop 1', {dur:3/2})
    assert([{value:1,dur:3/2,_time:1/2,count:4+1/2,idx:3}], p(4))
    assert([], p(5))
    assert([], p(6))
    p = root('1 loop 1', {dur:5/2})
    assert([], p(3))
    assert([], p(4))
    assert([{value:1,dur:5/2,_time:0,count:5,idx:2}], p(5))
    assert([], p(6))

    p = root('12 loop 1', {dur:1/4})
    assert([{value:1,dur:1/4,_time:0,count:4,idx:0},{value:2,dur:1/4,_time:1/4,count:4.25,idx:1}], p(4))
    assert([], p(4))

    p = root('12 loop 1', {dur:({idx})=> idx%2 ? 3/4 : 1/2})
    assert([{value:1,dur:1/2,_time:0.25,count:4.25,idx:0},{value:2,dur:3/4,_time:0.75,count:4.75,idx:1}], p(4))
    assert([], p(4))

    p = root('now 01', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))
    p = root('now 01', {})
    assert([{value:0,dur:1,_time:0,count:1,idx:0}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:1}], p(2))
    assert([{value:0,dur:1,_time:0,count:3,idx:0}], p(3))
    p = root('now 01 loop 1', {})
    assert([{value:0,dur:1,_time:0,count:1,idx:0}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:1}], p(2))
    assert([], p(3))
    p = root('01 once now', {})
    assert([{value:0,dur:1,_time:0,count:1,idx:0}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:1}], p(2))
    assert([], p(3))
    p = root('01 now', {})
    assert([{value:0,dur:1,_time:0,count:1,idx:0}], p(1))
    assert([{value:1,dur:1,_time:0,count:2,idx:1}], p(2))
    assert([{value:0,dur:1,_time:0,count:3,idx:0}], p(3))
    p = root('01 loop 1', {})
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([], p(2))

    p = root('`01`', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))
    p = root('`0 1`', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:0,dur:1,_time:0,count:2,idx:0}], p(2))

    p = root('0 + 1 loop 1 + 2', {})
    assert([{value:0,dur:1,_time:0,count:0,idx:0}], p(0))
    assert([{value:1,dur:1,_time:0,count:1,idx:1}], p(1))
    assert([{value:2,dur:1,_time:0,count:2,idx:2}], p(2))
    assert([{value:0,dur:1,_time:0,count:3,idx:0}], p(3))
    assert([{value:2,dur:1,_time:0,count:4,idx:1}], p(4))
    assert([{value:0,dur:1,_time:0,count:5,idx:0}], p(5))
    assert([{value:2,dur:1,_time:0,count:6,idx:1}], p(6))

    assert([{value:0,dur:1,a:1,_time:0,count:0,idx:0}], root('0a', {})(0))
    assert([{value:'x',dur:1,_time:0,count:0,idx:0}], root('xa', {})(0))
    assert([{value:'x',dur:1,'^':1,_time:0,count:0,idx:0, loud:3/2}], root('x^', {})(0))
    assert([{value:0,dur:1,'#':1,_time:0,count:0,idx:0,sharp:1}], root('0#', {})(0))
    assert([{value:0,dur:1,'#':2,_time:0,count:0,idx:0,sharp:2}], root('0##', {})(0))
    assert([{value:0,dur:1,'b':1,_time:0,count:0,idx:0,sharp:-1}], root('0b', {})(0))
    assert([{value:0,dur:1,'#':2,'b':1,_time:0,count:0,idx:0,sharp:1}], root('0##b', {})(0))
    assert([{value:0,dur:1,'^':1,_time:0,count:0,idx:0,loud:3/2}], root('0^', {})(0))
    assert([{value:0,dur:1,'v':1,_time:0,count:0,idx:0,loud:2/3}], root('0v', {})(0))
    assert([{value:0,dur:1,'!':1,_time:0,count:0,idx:0,long:2/3}], root('0!', {})(0))
    assert([{value:0,dur:1,'=':1,_time:0,count:0,idx:0,long:3/2}], root('0=', {})(0))

    assertSamePattern(root('01.2', {dur:1/4}), root('[01.2]', {}))
    assertSamePattern(root('1___2___.___4___', {dur:1/4}), root('12.4', {}))
    assertSamePattern(root('[01][.2]', {dur:1/2}), root('[01.2]', {}))
    assertSamePattern(root('0123', {dur:3/4}), root('[0__1__2__3__]', {dur:3}))
    assertSamePattern(root('0[_.]', {dur:1}), root('[0__.]', {dur:2}))
    assertSamePattern(root('0[__.]', {dur:1}), root('[0____.]', {dur:2}))
    assertSamePattern(root('0[_[_.]]', {dur:1}), root('0[___.]', {dur:1}))
    assertSamePattern(root('[12][_.]', {dur:1}), root('[12_.]', {dur:2}))
    assertSamePatternIgnoringIdx(root('1234', {dur:1}), root('<1234>', {dur:1}))
    assertSamePatternIgnoringIdx(root('1234', {dur:1}), root('[1234]', {dur:4}))
    assertSamePattern(root('1234', {dur:1}), root('1___2___3___4___', {dur:1/4}))
    assertSamePattern(root('`01 . 2`', {}), root('01.2', {}))
    assertSamePattern(root('`01 _ _`', {}), root('01__', {}))
    assertSamePattern(root('`0[1 2]`', {}), root('0[12]', {}))
    assertSamePattern(root('`0(1 2)`', {}), root('0(12)', {}))

    assertSamePattern(root('`01 23 _ 5`', {}), root('0123_5', {}))
    assertSamePattern(root('`1 loop 2`', {}), root('1loop2', {}))
    assertSamePattern(root('`01 23` loop 2', {}), root('0123 loop 2', {}))
    assertSamePattern(root('now `01 23`', {}), root('now 0123', {}))

    assertSamePattern(root('01 + 23', {}), root('0123', {}))
    assertSamePattern(root('`1` + 2', {}), root('12', {}))
    assertSamePattern(root('`01 23` + 45', {}), root('012345', {}))
    assertSamePattern(root('1 + 2 + 3', {}), root('123', {}))
    assertSamePattern(root('xy * 4', {}), root('xyxyxyxy', {}))
    assertSamePattern(root('1 * 3 + 2', {}), root('1112', {}))
    assertSamePattern(root('12 + 34 * 2 + 56 * 3', {}), root('123434565656', {}))
    assertSamePattern(root('`01 23` * 2 + -9', {}), root('01230123-9', {}))
    assertSamePattern(root('1 * 2 + 3 loop 2 + 4', {}), root('11 + 3 loop 2 + 4', {}))
    assertSamePattern(root('12 once', {}), root('12 loop 1', {}))
    assertSamePattern(root('1 once + 2', {}), root('1 loop 1 + 2', {}))

    assertSamePattern(root('01234567 crop 4', {}), root('0123', {}))
    assertSamePattern(root('01234567 crop 3 crop 8', {}), root('01201201', {}))
    assertSamePattern(root('0.. crop 16', {}), root('0..0..0..0..0..0', {}))
    assertSamePattern(root('0.. crop 14 + 0.', {}), root('0..0..0..0..0.0.', {}))
    assertSamePattern(root('21 + 0.. crop 14', {}), root('210..0..0..0..0.', {}))
    assertSamePattern(root('0.. crop 4 * 3 + 0.0.', {}), root('0..00..00..00.0.', {}))
    assertSamePattern(root('0___ crop 2', {}), root('0_', {}))
    assertSamePattern(root('0_ crop 3', {}), root('0_0', {}))
    assertSamePattern(root('0_ crop 5', {}), root('0_0_0', {}))
    assertSamePattern(root('0[12]34 crop 2', {}), root('0[12]', {}))
    assertSamePatternIgnoringIdx(root('0[12]34 crop 1.5', {}), root('0[10][_1]', {}))
    assertSamePatternIgnoringIdx(root('01 crop 1/4', {}), root('[0000]', {}))
    assertSamePatternIgnoringIdx(root('(0[12]) crop 1/2', {}), root('[(01)(01)]', {}))
    assertSamePatternIgnoringIdx(root('([12]0) crop 1/2', {}), root('[(10)(10)]', {}))
    assertSamePatternIgnoringIdx(root('0(1[23]) crop 1.5', {}), root('0[(12)0][_(12)]', {}))
  
    assertSameRootPatternWithDurs('[0]', '0')
    assertSameRootPatternWithDurs('[[[0]]]', '0')
    assertSameRootPatternWithDurs('<0>', '0')
    assertSameRootPatternWithDurs('<<<0>>>', '0')
    assertSameRootPatternWithDurs('[a_b_]', '[ab]')
    assertSameRootPatternWithDurs('[0_]', '[0]')
    assertSameRootPatternWithDurs('[0_]', '0')
    assertSameRootPatternWithDurs('0[__]', '0_')
    assertSameRootPatternWithDurs('[[[[[0]_]_]_]_]', '0')
    assertSameRootPatternWithDurs('0<1>', '01')
    assertSameRootPatternWithDurs('0[1]', '01')
    assertSameRootPatternWithDurs('[<01>_]', '<01>')
    assertSameRootPatternWithDurs('(((0)))', '0')
    assertSameRootPatternWithDurs('([<([<([<0>])>])>])', '0')
    assertSameRootPatternWithDurs('(0(23))', '(023)')
    assertSameRootPatternWithDurs('[(01)(23)]', '([02][13])')
 
    assertSamePatternIgnoringIdx(root('0<12>3', {}), root('013023', {}))
    assertSamePatternIgnoringIdx(root('0<1.>', {}), root('010.', {}))
    assertSamePatternIgnoringIdx(root('0<1[23]>', {}), root('010[23]', {}))
    assertSamePatternIgnoringIdx(root('0[1<23>]', {}), root('0[12]0[13]', {}))
    assertSamePatternIgnoringIdx(root('0<1<23>>', {}), root('01020103', {}))
    assertSamePatternIgnoringIdx(root('0<1[2<34>]>', {}), root('010[23]010[24]', {}))
    assertSamePatternIgnoringIdx(root('<12>_', {}), root('12', {dur:2}))
    assertSamePatternIgnoringIdx(root('<[[[<12>__]]__]>', {}), root('12', {}))
    assertSamePatternIgnoringIdx(root('0<1(23)>', {}), root('010(23)', {}))
    assertSamePatternIgnoringIdx(root('<12>[_.]', {dur:1}), root('[1__.][2__.]', {dur:2}))

    assertSameAsParallel(root('(01)', {}), root('0', {}), root('1', {}))
    assertSameAsParallel(root('(0(23))', {}), root('0', {}), root('(23)', {}))
    assertSameAsParallel(root('(0[23])', {}), root('0', {}), root('[23]', {}))
    assertSameAsParallel(root('([01]2)', {}), root('2', {}), root('[01]', {}))
    assertSameAsParallel(root('(01)_', {}), root('0_', {}), root('1_', {}))
    assertSameAsParallel(root('(0[12])_', {}), root('0_', {}), root('[12]_', {}))
    assertSameAsParallel(root('(0<12>)', {}), root('0', {}), root('<12>', {}))
    assertSameAsParallel(root('(0<12>)_', {}), root('0_', {}), root('<12>_', {}))
    assertSameAsParallel(root('(0<1[2<3[45]>]>)', {}), root('0', {}), root('<1[2<3[45]>]>', {}))
    assertSameAsParallel(root('0<1(23)>', {}), root('0<12>', {}), root('.<.3>', {}))
    assertSameAsParallel(root('([01][234])', {}), root('[01]', {}), root('[234]', {}))
    assertSameAsParallel(root('[0(1[2(34)])]', {}), root('[0(1[.4])]', {}), root('[..23]', {}))
    assertSameAsParallel(root('(12)[_.]', {dur:1}), root('1__.', {dur:1/2}), root('2__.', {dur:1/2}))

    assertSameWhenStartLater(() => root('0', {}))
    assertSameWhenStartLater(() => root('012', {}))
    assertSameWhenStartLater(() => root('.0.', {}))
    assertSameWhenStartLater(() => root('0[12].45', {dur:()=>1/4}))
    assertSameWhenStartLater(() => root('01', {dur:()=>1}))
    assertSameWhenStartLater(() => root('01', {dur:({idx})=>{ return {value:idx%2 ? 3 : 1}}}))
    assertSameWhenStartLater(() => root('0', {dur:({idx})=>{ return {value:idx%2 ? 3 : 1}}}))
    assertSameWhenStartLater(() => root('xo', {dur:({idx})=> idx%2 ? 1/4 : 3/4}))
    assertSameWhenStartLater(() => root('xo', {dur:({idx})=> idx%2 ? 1/4 : 1}))
    assertSameWhenStartLater(() => root('0', {dur:({count})=>count+1}))
    assertSameWhenStartLater(() => root('0', {dur:()=>{ return {value:1}}}))
    assertSameWhenStartLater(() => root('0_', {}))
    assertSameWhenStartLater(() => root('0_1', {}))
    assertSameWhenStartLater(() => root('0<12>', {}))
    assertSameWhenStartLater(() => root('0<1<23>>', {}))
    assertSameWhenStartLater(() => root('0<1[2<34>]>', {}))
    assertSameWhenStartLater(() => root('<12>_', {}))

    { // Not asked for some beats: carry on as a fresh pattern would, without playing the missed steps
      let gapped = root('02_<798.>', {dur:1/4})
      for (let i=0; i<4; i++) { gapped(i) }
      assert(root('02_<798.>', {dur:1/4})(40), gapped(40))
      assert(root('02_<798.>', {dur:1/4})(41), gapped(41))
      let missed = root('0', {dur:1})
      missed(0)
      assert([{value:0,dur:1,_time:0,count:9,idx:9}], missed(9))
    }
    assertSameWhenStartLater(() => root('(01)', {}))
    assertSameWhenStartLater(() => root('(01)_', {}))
    assertSameWhenStartLater(() => root('(0[12])', {}))
    assertSameWhenStartLater(() => root('(0[12])_', {}))
    assertSameWhenStartLater(() => root('([01]2)', {}))
    assertSameWhenStartLater(() => root('(0<12>)', {}))
    assertSameWhenStartLater(() => root('(0<12>)_', {}))
    assertSameWhenStartLater(() => root('0<1(23)>', {}))
    assertSameWhenStartLater(() => root('0<1(23)>', {}))
    assertSameWhenStartLater(() => root('<[1(23)]>', {}))
    assertSameWhenStartLater(() => root('0[__.]', {}))
    assertSameWhenStartLater(() => root('0[_.]', {}))
    assertSameWhenStartLater(() => root('0[__.]', {}))
    assertSameWhenStartLater(() => root('0[_[_.]]', {}))
    assertSameWhenStartLater(() => root('[12][_.]', {}))
    assertSameWhenStartLater(() => root('(12)[_.]', {}))
    assertSameWhenStartLater(() => root('<12>[_.]', {}))
    assertSameWhenStartLater(() => root('0<1<.3>>_', {}))
    assertSameWhenStartLater(() => root('0<1[2<34>]>', {}))
    assertSameWhenStartLater(() => root('[1<2[34]>]', {}))
    assertSameWhenStartLater(() => root('a(0<1[2<3[45]>]>)', {}))
    assertSameWhenStartLater(() => root('0 loop 1000', {}))
    assertSameWhenStartLater(() => root('01 loop 1000', {}))
    assertSameWhenStartLater(() => root('0 loop 1000', {dur:0.17}))
    assertSameWhenStartLater(() => root('01 loop 1000', {dur:0.17}))
    assertSameWhenStartLater(() => root('0 loop 1000', {dur:3.17}))
    assertSameWhenStartLater(() => root('01 loop 1000', {dur:3.17}))

    { // on sx: pattern time counts from sections.runStartBeat and restarts when it changes
      let savedStart = sections.runStartBeat
      sections.runStartBeat = 4
      p = root('X on sx loop 1', {})
      assert([{value:'X',dur:1,_time:0,count:4,idx:0}], p(4))
      assert([], p(5))
      assert([], p(6))
      sections.runStartBeat = 8
      assert([{value:'X',dur:1,_time:0,count:8,idx:0}], p(8))
      assert([], p(9))

      sections.runStartBeat = 3
      p = root('12 on sx', {}) // Implies once
      assert([{value:1,dur:1,_time:0,count:3,idx:0}], p(3))
      assert([{value:2,dur:1,_time:0,count:4,idx:1}], p(4))
      assert([], p(5))
      sections.runStartBeat = 6
      assert([{value:1,dur:1,_time:0,count:6,idx:0}], p(6))

      sections.runStartBeat = 3
      p = root('12 on sx loop 2', {})
      assert([{value:1,dur:1,_time:0,count:3,idx:0}], p(3))
      assert([{value:2,dur:1,_time:0,count:4,idx:1}], p(4))
      assert([{value:1,dur:1,_time:0,count:5,idx:0}], p(5))
      assert([{value:2,dur:1,_time:0,count:6,idx:1}], p(6))
      assert([], p(7))

      p = root('1 loop 2 + 2 on sx', {}) // The whole pattern plays once
      assert([{value:1,dur:1,_time:0,count:3,idx:0}], p(3))
      assert([{value:2,dur:1,_time:0,count:4,idx:1}], p(4))
      assert([], p(5))

      sections.runStartBeat = 2
      p = root('12 loop 1 on sx', {dur:1/4})
      assert([{value:1,dur:1/4,_time:0,count:2,idx:0},{value:2,dur:1/4,_time:1/4,count:2.25,idx:1}], p(2))
      assert([], p(3))

      sections.runStartBeat = 0
      p = root('X on sx loop 1', {}) // Created mid-run: silent until the next run
      assert([], p(5))
      assert([], p(6))
      sections.runStartBeat = 7
      assert([{value:'X',dur:1,_time:0,count:7,idx:0}], p(7))

      sections.runStartBeat = 0
      p = root('now X on sx loop 1', {}) // now: plays immediately the first time
      assert([{value:'X',dur:1,_time:0,count:5,idx:0}], p(5))
      assert([], p(6))
      sections.runStartBeat = 7
      assert([{value:'X',dur:1,_time:0,count:7,idx:0}], p(7))
      assert([], p(8))

      sections.runStartBeat = savedStart
    }
    { // to sx: the pattern is timed to finish at sections.runEndBeat
      let savedEnd = sections.runEndBeat
      let savedStart = sections.runStartBeat
      let end = 8
      sections.runEndBeat = () => end
      p = root('X to sx loop 1', {})
      assert([], p(5))
      assert([], p(6))
      assert([{value:'X',dur:1,_time:0,count:7,idx:0}], p(7))
      assert([], p(8))
      end = 12 // end moves: re-anchors
      assert([], p(10))
      assert([{value:'X',dur:1,_time:0,count:11,idx:0}], p(11))

      end = 8
      p = root('12 loop 1 to sx', {})
      assert([{value:1,dur:1,_time:0,count:6,idx:0}], p(6))
      assert([{value:2,dur:1,_time:0,count:7,idx:1}], p(7))
      p = root('12 to sx once', {})
      assert([{value:1,dur:1,_time:0,count:6,idx:0}], p(6))
      assert([{value:2,dur:1,_time:0,count:7,idx:1}], p(7))
      assert([], p(8))

      p = root('12 loop 1 to sx', {dur:1/4}) // origin falls inside a beat
      assert([], p(6))
      assert([{value:1,dur:1/4,_time:0.5,count:7.5,idx:0},{value:2,dur:1/4,_time:0.75,count:7.75,idx:1}], p(7))

      end = undefined // run end unknown (followed by itself): silent
      p = root('X to sx loop 1', {})
      assert([], p(3))

      end = 8
      p = root('1234 loop 1 to sx', {}) // Longer than the run (6..8): only the tail plays
      assert([{value:3,dur:1,_time:0,count:6,idx:2}], p(6))
      assert([{value:4,dur:1,_time:0,count:7,idx:3}], p(7))

      p = root('X loop 2 to sx', {}) // Created mid-run: never spills past the end
      assert([{value:'X',dur:1,_time:0,count:7,idx:1}], p(7))
      assert([], p(8))
      assert([], p(9))

      p = root('12 to sx', {}) // Implies once
      assert([], p(5))
      assert([{value:1,dur:1,_time:0,count:6,idx:0}], p(6))
      assert([{value:2,dur:1,_time:0,count:7,idx:1}], p(7))
      assert([], p(8))

      sections.runStartBeat = 0 // Longer than the step cap: phase aligned so a pass ends at the end
      assert([{value:2,dur:1,_time:0,count:7,idx:1}], root('12 loop 1000 to sx', {})(7))
      assert([{value:2,dur:1,_time:0,count:0,idx:1}], root('123 loop 1000 to sx', {})(0))
      assert([{value:3,dur:1,_time:0,count:7,idx:2}], root('123 loop 1000 to sx', {})(7))
      assert([], root('123 to sx', {})(0))

      sections.runEndBeat = savedEnd
      sections.runStartBeat = savedStart
    }
    { // on N / to N: anchored to every N beats from sections.runStartBeat
      let savedStart = sections.runStartBeat
      let vals = (p, from, to) => { let r = []; for (let i=from; i<to; i++) { r.push(p(i).map(e => e.value).join('')||'.') } return r.join(' ') }
      sections.runStartBeat = 0
      assert('1 2 . . 1 2 . . 1 2', vals(root('12 on 4', {}), 0, 10))
      assert('1 2 3 4 1 2 3 4', vals(root('12345 on 4', {}), 0, 8)) // Cut at the next window
      assert('1 2 1 2 1 2 1 2', vals(root('12 on 4 loop 2', {}), 0, 8))
      assert('. . 1 2 . . 1 2', vals(root('12 to 4', {}), 0, 8))
      assert('2 3 4 5 2 3 4 5', vals(root('12345 to 4', {}), 0, 8)) // Only the tail
      assert('. . . 12 . . . 12', vals(root('12 to 4', {dur:1/4}), 0, 8))
      assert('1 2 1 2 1 2 1 2', vals(root('12 loop 1000 to 4', {}), 0, 8)) // Phase aligned to end each window
      assert([{value:2,dur:1/4,_time:3/4,count:3.75,idx:1}], root('12 to 4', {dur:1/4})(3).slice(1))

      sections.runStartBeat = 2
      p = root('12 on 4', {})
      assert('1 2 . . 1 2 . . 1', vals(p, 2, 11))
      sections.runStartBeat = 7 // New run: windows realign
      assert('1 2 . . 1 2', vals(p, 7, 13))

      sections.runStartBeat = 0
      p = root('12 on 4', {}) // Started mid-window: silent until the next window
      assert('. . . 1 2 . . 1', vals(p, 1, 9))
      p = root('12 on 4', {}) // Started on a window start: plays
      assert('1 2 . .', vals(p, 4, 8))

      sections.runStartBeat = 0
      p = root('now 12 on 4', {})
      assert('1 1 2 . .', vals(p, 3, 8)) // now plays immediately, then the window boundary restarts it

      // dur timevars follow the real beat, not the beat within the window
      let durAt = (f) => ({count}) => f(count)
      let slowThenFast = durAt(c => c%8 < 4 ? 1 : 1/2)
      assert('1 2 3 4 12 34 . .', vals(root('1234 on 4', {dur:slowThenFast}), 0, 8))
      assert('1 2 3 4 12 34 . . 1 2 3 4', vals(root('1234 on 4', {dur:slowThenFast}), 0, 12))
      assert('. . 1 2 . . . 12', vals(root('12 to 4', {dur:slowThenFast}), 0, 8))
      p = root('12 to 4', {dur:durAt(c => c < 3 ? 1 : 1/2)}) // dur changes part way through
      assert([[2.5,1],[3.5,1/2]], p(0).concat(p(1), p(2), p(3)).map(e => [e.count, e.dur]))
      p = root('12 on 4', {dur:slowThenFast}) // Started mid-window
      assert('. . . 12 . . .', vals(p, 1, 8))
      p = root('12 to 4', {dur:durAt(c => c < 2.5 ? 1/2 : 1)}) // Never settles, but still finishes on time
      assert(4, p(0).concat(p(1), p(2), p(3)).map(e => e.count + e.dur).pop())
      sections.runStartBeat = 8
      p = root('12 on sx', {dur:durAt(c => c < 9 ? 1 : 1/2)})
      assert('1 2 . .', vals(p, 8, 12))
      sections.runStartBeat = 16
      assert('12 . .', vals(p, 16, 19))
      sections.runStartBeat = savedStart
    }
    assertSameWhenStartLater(() => root('01 + 23', {dur:3.17}))

    console.log("Pattern root tests complete")
  }
  
  return root
});
