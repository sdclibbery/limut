'use strict';
define(function (require) {
  let system = require('play/system')
  let {evalParamEvent,evalParamFrame} = require('player/eval-param')
  let {mainParamUnits,subParamUnits} = require('player/sub-param')
  let {segmentedAudioParam,isSegmented} = require('play/segmented-audioparam')
  let metronome = require('metronome')
  let {connect,isConnectable} = require('play/nodes/connect');
  let {getCallTree,setCallTree,clearCallTree} = require('player/callstack')
  let {convertUnits} = require('units')

  // `event` is the event to evaluate the expression against, when that is not the map the param is
  // read from. Node functions read their params out of their raw arg map, which is not an event (no
  // count, no _time), so anything time varying would otherwise be evalled at beat `undefined`.
  let evalPerEvent = (params, p, def, event) => {
    let v = params[p]
    if (typeof v !== 'number' && !v) { return def }
    v =  evalParamEvent(v, event !== undefined ? event : params) // Room for optimisation here: only eval objects the specific sub (or main) param thats needed for this call
    if (Array.isArray(v)) { v = v[0] } // Bus chords end up as arrays here so handle it by just picking the first value
    if (typeof v !== 'number' && !v) { return def }
    return v
  }

  let evalMainParamEvent = (params, p, def, requiredUnits, event) => {
    let v = evalPerEvent(params, p, def, event)
    if (typeof v !== 'object') { return v }
    return mainParamUnits(v, requiredUnits, def)
  }

  let evalSubParamEvent = (params, p, subParamName, def, requiredUnits, event) => {
    let v = evalPerEvent(params, p, def, event)
    if (typeof v !== 'object') { return def }
    return subParamUnits(v, subParamName, requiredUnits, def)
  }

  let fixedPerFrame = (params, p, subParamName, def, requiredUnits) => { // ???Should this use {withInterval:true}?
    let v = params[p]
    if (typeof v === 'function') {
      v = evalParamFrame(v, params, params.count, {evalToObjectOrPrimitive:true})
      if (typeof v === 'object') { v = v[subParamName] }
      return v === undefined // If the whole param can vary, then only call this subparam fixed if its not set at all. Otherwise have to use per frame update
    }
    v = subParamUnits(v, subParamName, requiredUnits, def)
    return typeof v === 'number' || v === undefined
  }

  let setAudioParamValue = (audioParam, v, p, mod, t) => {
    try {
      if (v !== undefined) {
        if (typeof mod === 'function') { v = mod(v) }
        audioParam.setValueAtTime(v, t !== undefined ? t : system.timeNow())
      }
    } catch (e) {
      console.log(audioParam, v, t, e)
      throw `Failed setting audio param ${p} to ${v}`
    }
  }

  // A persistent fx chain is built once, so event-relative segments (eg [1,0]e@s) would only cover
  // the first event: restart the segment builder against each new player event as it is scheduled.
  let eventViewKeys = ['count','_time','dur','endTime','beat','idx','value']
  let chainRetrigger = (audioParam, evalAgainst, chainEvent, subParamName, def, requiredUnits, mod) => {
    let lastAnchor = chainEvent._time
    return (advance) => {
      chainEvent._chainEventsFrom(lastAnchor).forEach(e => {
        let view = Object.create(chainEvent)
        eventViewKeys.forEach(k => Object.defineProperty(view, k, {value:e[k], writable:true, enumerable:true, configurable:true}))
        advance(e._time) // Events arrive a whole beat at a time, so the previous envelope may not have been built this far yet
        // Segments are committed whole, so the previous envelope may run past this event's start: cut it there.
        // cancelAndHoldAtTime would be exact but Firefox lacks it.
        let vOld = advance.valueAt(e.count - 1e-5) // Just before, in case a step lands on the event
        audioParam.cancelScheduledValues(e._time)
        if (typeof vOld === 'number') {
          audioParam.linearRampToValueAtTime(typeof mod === 'function' ? mod(vOld) : vOld, e._time)
        }
        advance = segmentedAudioParam(audioParam, evalAgainst(view), view, subParamName, def, requiredUnits, mod, true)
        lastAnchor = e._time
      })
      return advance
    }
  }

  let updateStep = 1/60
  let doPerFrame = (audioParam, __event, params, p, isParamSegmented, def, requiredUnits, subParamName, mod) => {
    let initial = true // When evalling from this callstack, no need to set the call tree
    let args = getCallTree() // Remember the entire call tree at this point so it can be used for the per frame update
    let evalAgainst = (ev) => (count) => {
      if (!initial) { setCallTree(args) } // Use call tree if this involves a user defined function
      let v =  evalParamFrame(params[p], ev, count)
      if (!initial) { clearCallTree() }
      return v
    }
    let evalAt = evalAgainst(__event)
    let perFrame // The actual per frame callback
    if (isParamSegmented) {
// console.log('segmented', params.player, p, subParamName)
      let segmentLookahead = 1/15 // seconds of audio-time to schedule ahead
      let advance = segmentedAudioParam(audioParam, evalAt, __event, subParamName, def, requiredUnits, mod)
      advance(__event._time + segmentLookahead) // Build initial segments
      let retrigger = (__event && __event._chainEventsFrom) ? chainRetrigger(audioParam, evalAgainst, __event, subParamName, def, requiredUnits, mod) : undefined
      perFrame = (state) => {
        if (retrigger) { advance = retrigger(advance) }
        advance(state.time + segmentLookahead)
        if (__event) {
          let endTime = __event.chainEndTime ? __event.chainEndTime : __event.endTime
          if (state.time > endTime) { return false } // Finished
        }
        return true
      }
    } else {
      perFrame = (state) => {
// console.log('per frame', params.player, p, subParamName)
        if (__event) {
          let endTime = __event.chainEndTime ? __event.chainEndTime : __event.endTime
          if (state.time > endTime) { return false } // Finished
          if (state.time < __event._time) { return true } // Not started yet
        }
        if (audioParam.lastTime === undefined) {
          audioParam.lastTime = (__event && __event._time) ? __event._time : state.time
        }
        while (audioParam.lastTime < state.time) { // Make a fixed size timestep
          let count = metronome.beatTime(audioParam.lastTime+updateStep)
          let v = evalAt(count)
          let unit
          if (typeof v === 'object') {
            if (subParamName) {
              v = v[subParamName]
            } else {
              if (v._units) { unit = v._units }
              if (v.value !== undefined) { v = v.value }
            }
          }
          if (typeof v === 'object') {
            if (v._units) { unit = v._units }
            if (v.value !== undefined) { v = v.value }
          }
          if (unit) { v = convertUnits(v, unit, requiredUnits) }
          if (v === undefined) { v = def }
          if (typeof mod === 'function') { v = mod(v) }
          try {
            audioParam.setTargetAtTime(v, audioParam.lastTime+updateStep, updateStep/4)
          } catch (e) {
            console.log(audioParam, v, e)
            throw `Failed updating audio param ${p} to ${v}`
          }
          audioParam.lastTime += updateStep
        }
        return true
      }
    }
    if (params._perFrame) { // Update callback for buses
      params._perFrame.push(perFrame)
    } else { // Update callback for normal players
      system.add(params._time, perFrame)
    }
    initial = false
  }

  let evalParamPerFrame = (audioParam, params, p, def, requiredUnits, subParamName, mod) => {
    let __event = params !== undefined && params.__event ? params.__event : params
    let value = params[p]
    value = evalParamFrame(params[p], __event,__event.count, {withInterval:true})
    let isParamSegmented = isSegmented(value)
    let interval
    let unit
// console.log('1', p, value, subParamName, params)
    if (typeof value === 'object') {
      if (!subParamName && value.interval) { interval = value.interval }
      if (isSegmented(value)) { isParamSegmented = true }
      if (subParamName) {
        value = value[subParamName]
      } else {
        if (value._units) { unit = value._units }
        if (value.value !== undefined && value.value1 === undefined) { value = value.value }
      }
    } else {
      if (subParamName) { value = undefined } // If its not an object, there can't be a subparam
    }
// console.log('2', value)
    if (typeof value === 'object') {
      if (value.interval) { interval = value.interval }
      if (isSegmented(value)) { isParamSegmented = true }
      if (value._units) { unit = value._units }
      if (value.value !== undefined && value.value1 === undefined) { value = value.value }
    }
// console.log('3', value, isConnectable(value))
    if (isConnectable(value)) { // Value is a node chain, just connect it
      // Chromium leak (still present in 152): a per-note BiquadFilter or WaveShaper in a chain that ends
      // at an AudioParam leaves cost permanently resident on the audio thread, visible only as
      // render capacity after window.stop(); the node census stays clean. A DelayNode is fine, and
      // teardown changes do not help. So smooth a modulator with a slow source (eg noise{rate:1/20})
      // rather than a filter; see keytar in preset/synth.limut.
      audioParam.value = 0 // Remove any default value so we only get the value from the connection
      connect(value, audioParam, __event._destructor, {dont_disconnect_r:true})
      return
    }
// console.log('4', value, unit, interval, requiredUnits, isParamSegmented)
    if (unit) { value = convertUnits(value, unit, requiredUnits) }
    if (value === undefined) { value = def }
// console.log('5', value)
    if (interval === 'frame' && isParamSegmented) { isParamSegmented = false } // Mixed @s+@f: evaluate the whole expression per-frame so the @f term keeps updating
    if (!isParamSegmented)  {
      setAudioParamValue(audioParam, value, p, mod, params._time) // Set value now
    }
    if (interval === 'frame' || isParamSegmented) {
      doPerFrame(audioParam, __event, params, p, isParamSegmented, def, requiredUnits, subParamName, mod)
      return
    }
  }

  let evalMainParamFrame = (audioParam, params, p, def, requiredUnits, mod) => {
    return evalParamPerFrame(audioParam, params, p, def, requiredUnits, undefined, mod)
  }

  let evalSubParamFrame = (audioParam, params, p, subParamName, def, requiredUnits, mod) => {
    return evalParamPerFrame(audioParam, params, p, def, requiredUnits, subParamName, mod)
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

    let assert = (expected, actual, message) => {
      let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.00001).toFixed(4) : v)
      let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.00001).toFixed(4) : v)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}\n ${message || ''}`) }
    }

    assert(2, evalMainParamEvent({}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:3}, 'foo', 2))
    assert('3', evalMainParamEvent({foo:'3'}, 'foo', '2'))
    assert(2, evalMainParamEvent({foo:undefined}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:{value:3,sub:4}}, 'foo', 2))
    assert(2, evalMainParamEvent({foo:{value:undefined,sub:4}}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:()=>3}, 'foo', 2))
    assert(2, evalMainParamEvent({foo:()=>undefined}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:{value:()=>3,sub:4}}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:()=>{return {value:3,sub:4}}}, 'foo', 2))
    assert(2, evalMainParamEvent({foo:()=>{return {value:undefined,sub:4}}}, 'foo', 2))
    assert(3, evalMainParamEvent({foo:()=>{return {value:()=>3,sub:4}}}, 'foo', 2))

    assert(2, evalSubParamEvent({}, 'foo', 'sub', 2))
    assert(2, evalSubParamEvent({foo:3}, 'foo', 'sub', 2))
    assert(4, evalSubParamEvent({foo:{value:3,sub:4}}, 'foo', 'sub', 2))
    assert('4', evalSubParamEvent({foo:{value:3,sub:'4'}}, 'foo', 'sub', '2'))
    assert(2, evalSubParamEvent({foo:{value:3,sub:undefined}}, 'foo', 'sub', 2))
    assert(2, evalSubParamEvent({foo:()=>3}, 'foo', 'sub', 2))
    assert(4, evalSubParamEvent({foo:{value:()=>3,sub:4}}, 'foo', 'sub', 2))
    assert(4, evalSubParamEvent({foo:()=>{return {value:3,sub:4}}}, 'foo', 'sub', 2))
    assert(2, evalSubParamEvent({foo:()=>{return {value:3,sub:undefined}}}, 'foo', 'sub', 2))
    assert(4, evalSubParamEvent({foo:()=>{return {value:3,sub:()=>4}}}, 'foo', 'sub', 2))
    assert(2, evalSubParamEvent({foo:()=>{return {value:3,sub:()=>undefined}}}, 'foo', 'sub', 2))
  
    // Explicit event argument: node functions read their params out of a raw arg map, which is not
    // an event, so the expression must be evalled against the event that was passed in instead.
    // Without it a timevar sees beat `undefined` and collapses to 0/NaN (the echo{} max bug).
    let getBeat = (e,b) => b
    let getCount = (e,b) => e.count
    assert(7, evalMainParamEvent({foo:getBeat}, 'foo', 0, undefined, {count:7}))
    assert(7, evalMainParamEvent({foo:getCount}, 'foo', 0, undefined, {count:7}))
    assert(0, evalMainParamEvent({foo:getBeat}, 'foo', 0)) // No event given: falls back to the params map (count undefined)
    assert(7, evalSubParamEvent({foo:{value:0,sub:getBeat}}, 'foo', 'sub', 0, undefined, {count:7}))
    assert(0, evalSubParamEvent({foo:{value:0,sub:getBeat}}, 'foo', 'sub', 0))
    // Units still convert when the event comes from the extra arg
    let savedBeatDuration = metronome.beatDuration()
    metronome.beatDuration(2)
    assert(3, evalMainParamEvent({foo:(e,b)=>{return{value:b,_units:'s'}}}, 'foo', 0, 'b', {count:6}))
    assert(6, evalMainParamEvent({foo:(e,b)=>{return{value:b,_units:'b'}}}, 'foo', 0, 'b', {count:6}))
    metronome.beatDuration(savedBeatDuration)
  
    let mockAp = () => {
      let calls = []
      return {
        calls: calls,
        cancelScheduledValues: (...args) => calls.push(['cancelScheduledValues'].concat(args)),
        setValueAtTime: (...args) => calls.push(['setValueAtTime'].concat(args)),
        linearRampToValueAtTime: (...args) => calls.push(['linearRampToValueAtTime'].concat(args)),
        exponentialRampToValueAtTime: (...args) => calls.push(['exponentialRampToValueAtTime'].concat(args)),
        setTargetAtTime: (...args) => calls.push(['setTargetAtTime'].concat(args)),
        setValueCurveAtTime: (...args) => calls.push(['setValueCurveAtTime'].concat(args)),
      }
    }
    let assertApCalls = (expected, ap) => {
      assert(expected.length, ap.calls.length, `Expected ${expected}, but got ${ap.calls}`)
      for (let i = 0; i < expected.length; i++) {
        assert(expected[i], ap.calls[i], `index: ${i}`)
      }
    }
    let p = (params) => { params._time = 1; return params }
    let ap
    let pf
    let f
    let hz = (v) => { return {value:v,_units:'hz'} }
    let s = (v) => { return {value:v,_units:'s'} }
    let oldBeatDuration = metronome.beatDuration()
    metronome.beatDuration(2)

    // const number
    ap = mockAp(); evalMainParamFrame(ap, p({}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:2}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:{value:2,bar:0}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:{value:2,bar:s(0)}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:0}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,bar:2}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:2}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)

    // const number with units
    ap = mockAp(); evalMainParamFrame(ap, p({foo:{value:2,_units:'s'}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:{value:2,_units:'s',bar:s(0)}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:{value:2,_units:'s'}}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)

    // function returns const number
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>undefined}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>2}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>()=>2}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>{return{value:2,bar:0}}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>{return{value:2,bar:s(0)}}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>{return{value:()=>2,bar:s(0)}}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:()=>undefined}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:()=>s(0)}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:()=>undefined}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 6,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:()=>2}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:()=>{return{value:0,bar:()=>2}}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:()=>{return{value:0,_units:'s',bar:()=>2}}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 4,1]], ap)

    // function returns const number with units
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>s(2)}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>()=>s(2)}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>{return{value:2,_units:'s',bar:s(0)}}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalMainParamFrame(ap, p({foo:()=>{return{value:()=>s(2),bar:s(0)}}}), 'foo', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:()=>s(2)}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)
    ap = mockAp(); evalSubParamFrame(ap, p({foo:()=>{return{value:0,_units:'s',bar:()=>s(2)}}}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assertApCalls([['setValueAtTime', 1,1]], ap)

    // function returns segmented value
    let {eventTimeVar} = require('expression/eval-timevars')
    let u2 = [undefined,undefined]
    let e = eventTimeVar([hz(8),hz(9)], u2, u2, 1, true)
    ap = mockAp(); pf = []; evalMainParamFrame(ap, {foo:e, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:10})
    assertApCalls([
      ['setValueAtTime', 16,0], ['setValueAtTime', 16,2],
      ['linearRampToValueAtTime', 18,4], ['setValueAtTime',18,4]
    ], ap)
    ap = mockAp(); pf = []; evalMainParamFrame(ap, {foo:{value:e,poles:4}, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:10})
    assertApCalls([
      ['setValueAtTime', 16,0], ['setValueAtTime', 16,2],
      ['linearRampToValueAtTime', 18,4], ['setValueAtTime',18,4]
    ], ap)
    ap = mockAp(); pf = []; evalSubParamFrame(ap, {foo:{value:0,_units:'hz',bar:e}, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 'bar', 3, 'hz', (v) => v * 2)
    pf[0]({time:10})
    assertApCalls([
      ['setValueAtTime', 16,0], ['setValueAtTime', 16,2],
      ['linearRampToValueAtTime', 18,4], ['setValueAtTime',18,4]
    ], ap)

    // persistent fx chain: event-relative segments restart on each new player event
    let chainEvs = []
    pf = []
    let chainEv = {foo:e, _perFrame:pf, count:1, dur:4, _time:2, endTime:10, chainEndTime:1e10, beat:{count:1,time:2,duration:2},
      _chainEventsFrom:(t) => chainEvs.filter(ev => ev._time > t)}
    ap = mockAp(); evalMainParamFrame(ap, chainEv, 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:3})
    assertApCalls([ ['setValueAtTime', 16,0], ['setValueAtTime', 16,2], ['linearRampToValueAtTime', 18,4] ], ap)
    chainEvs.push({count:5, dur:4, _time:10, endTime:18, beat:{count:5,time:10,duration:2}})
    ap.calls.length = 0
    pf[0]({time:5}) // E2 known ahead of its start
    assertApCalls([ ['setValueAtTime', 18,4], ['cancelScheduledValues', 10], ['linearRampToValueAtTime', 18,10], ['setValueAtTime', 16,10] ], ap)
    ap.calls.length = 0
    pf[0]({time:20})
    assertApCalls([ ['setValueAtTime', 16,10], ['linearRampToValueAtTime', 18,12], ['setValueAtTime', 18,12] ], ap)
    // evaluating a modified function param writes event.count on the retriggered view
    let ew = Object.assign((ev,...args) => { ev.count = ev.count; return e(ev,...args) }, e)
    chainEvs = []
    pf = []
    chainEv = Object.assign({}, chainEv, {foo:ew, _perFrame:pf, _chainEventsFrom:(t) => chainEvs.filter(ev => ev._time > t)})
    ap = mockAp(); evalMainParamFrame(ap, chainEv, 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:3})
    chainEvs.push({count:5, dur:4, _time:10, endTime:18, beat:{count:5,time:10,duration:2}})
    ap.calls.length = 0
    pf[0]({time:20})
    assertApCalls([ ['setValueAtTime', 18,4], ['cancelScheduledValues', 10], ['linearRampToValueAtTime', 18,10], ['setValueAtTime', 16,10], ['setValueAtTime', 16,10], ['linearRampToValueAtTime', 18,12], ['setValueAtTime', 18,12] ], ap)

    // a whole beat of events arrives at once: steps between them are kept, and a step landing on an event jumps
    let held = (ev,b) => { let i = Math.floor(b+1e-9); return {value:i, _nextSegment:i+1, _segmentPower:0} }
    chainEvs = []
    pf = []
    chainEv = Object.assign({}, chainEv, {foo:held, _perFrame:pf, _chainEventsFrom:(t) => chainEvs.filter(ev => ev._time > t)})
    ap = mockAp(); evalMainParamFrame(ap, chainEv, 'foo', 3, 'hz')
    chainEvs.push({count:5, dur:2, _time:10, endTime:14, beat:{count:5,time:10,duration:2}})
    chainEvs.push({count:7, dur:2, _time:14, endTime:18, beat:{count:5,time:10,duration:2}})
    ap.calls.length = 0
    pf[0]({time:9.5})
    assertApCalls([
      ['setValueAtTime', 2,4], ['setValueAtTime', 3,6], ['setValueAtTime', 4,8], ['setValueAtTime', 5,10],
      ['cancelScheduledValues', 10], ['linearRampToValueAtTime', 4,10], ['setValueAtTime', 5,10],
      ['setValueAtTime', 5,10], ['setValueAtTime', 6,12], ['setValueAtTime', 7,14],
      ['cancelScheduledValues', 14], ['linearRampToValueAtTime', 6,14], ['setValueAtTime', 7,14],
    ], ap)

    // function returns segmented value with units
    e = eventTimeVar([s(8),s(9)], u2, u2, 1, true)
    ap = mockAp(); pf = []; evalMainParamFrame(ap, {foo:e, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:10})
    assertApCalls([
      ['setValueAtTime', 1/4,0], ['setValueAtTime', 1/4,2],
      ['linearRampToValueAtTime', 2/9,4], ["setValueAtTime",2/9,4]
    ], ap)
    ap = mockAp(); pf = []; evalSubParamFrame(ap, {foo:{value:0,_units:'hz',bar:e}, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 'bar', 3, 'hz', (v) => v * 2)
    pf[0]({time:10})
    assertApCalls([
      ['setValueAtTime', 1/4,0], ['setValueAtTime', 1/4,2],
      ['linearRampToValueAtTime', 2/9,4], ["setValueAtTime",2/9,4]
    ], ap)

    // function returns per frame value
    f = () => 2
    f.interval = 'frame'
    ap = mockAp(); pf = []; evalMainParamFrame(ap, p({foo:f,_perFrame:pf}), 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:61/60}); assertApCalls([ ['setValueAtTime', 4,1], ['setTargetAtTime', 4,61/60,1/240] ], ap)
    ap = mockAp(); pf = []; evalSubParamFrame(ap, p({foo:f,_perFrame:pf}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assert(0, pf.length); assertApCalls([ ['setValueAtTime', 6,1] ], ap)
    ap = mockAp(); pf = []; evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:f},_perFrame:pf}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    pf[0]({time:61/60}); assertApCalls([ ['setValueAtTime', 4,1], ['setTargetAtTime', 4,61/60,1/240] ], ap)

    // function returns per frame value with units
    f = () => s(2)
    f.interval = 'frame'
    ap = mockAp(); pf = []; evalMainParamFrame(ap, p({foo:f,_perFrame:pf}), 'foo', 3, 'hz', (v) => v * 2)
    pf[0]({time:61/60}); assertApCalls([ ['setValueAtTime', 1,1], ['setTargetAtTime', 1,61/60,1/240] ], ap)
    ap = mockAp(); pf = []; evalSubParamFrame(ap, p({foo:{value:0,_units:'s',bar:f},_perFrame:pf}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    pf[0]({time:61/60}); assertApCalls([ ['setValueAtTime', 1,1], ['setTargetAtTime', 1,61/60,1/240] ], ap)

    // per frame function returns param
    f = () => { return {value:0,_units:'s',bar:2} }
    f.interval = 'frame'
    ap = mockAp(); pf = []; evalSubParamFrame(ap, p({foo:f,_perFrame:pf}), 'foo', 'bar', 3, 'hz', (v) => v * 2)
    assert(0, pf.length); assertApCalls([ ['setValueAtTime', 4,1] ], ap)

    // mixing @s and @f (eg lpf=[..]e@s+[]l@f): the summed value carries both _nextSegment and
    // interval:'frame', so it must go down the per-frame branch (whole expression re-evaluated
    // each frame) rather than the segment scheduler which would freeze the @f term when the @s
    // envelope ends. See intervals.js combine (frame > segment) and the guard in evalParamPerFrame.
    let operator = require('expression/eval-operator')
    let add = (l,r) => l + r
    let seg = eventTimeVar([hz(8),hz(9)], u2, u2, 1, true) // @s side
    seg.interval = 'segment'
    let frm = () => 2 // @f side
    frm.interval = 'frame'
    let mixed = operator(add, seg, frm)
    // the merged value is tagged 'frame' (not 'segment') and still carries segment data
    let mv = evalParamFrame(mixed, {count:1,_time:2,dur:4}, 1, {withInterval:true})
    assert('frame', mv.interval)
    assert(true, mv._nextSegment !== undefined)
    // and it is routed through the per-frame branch, not the segment scheduler
    ap = mockAp(); pf = []; evalMainParamFrame(ap, {foo:mixed, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 3, 'hz', (v) => v * 2)
    assert(1, ap.calls.length) // per-frame branch: only the initial value set, no pre-built segments
    assert('setValueAtTime', ap.calls[0][0])
    let stillRunning = pf[0]({time:3}) // a frame within the event, after the @s envelope's segments
    assert(true, stillRunning) // the @f term keeps updating
    assert(true, ap.calls.some(c => c[0] === 'setTargetAtTime')) // per-frame scheduling, not segment ramps

    // nested @f inside @s (eg lpf=[8:!1,[]l@f]e@s): the segmented event timevar is tagged 'frame'
    // (parse upgrades it), so wrapWithInterval stamps the frame interval onto the segment wrapper
    // and it routes through the per-frame branch rather than freezing when the @s envelope ends.
    let nested = eventTimeVar([hz(8),hz(9)], u2, u2, 1, true) // carries segment data
    nested.interval = 'frame' // as the parser sets it when a value nested in the @s is @f
    ap = mockAp(); pf = []; evalMainParamFrame(ap, {foo:nested, _perFrame:pf, count:1, dur:4, _time:2, endTime:10}, 'foo', 3, 'hz', (v) => v * 2)
    assert(1, ap.calls.length) // per-frame branch: only the initial value set, no pre-built segments
    assert('setValueAtTime', ap.calls[0][0])
    assert(true, pf[0]({time:3})) // keeps updating
    assert(true, ap.calls.some(c => c[0] === 'setTargetAtTime')) // per-frame scheduling, not segment ramps

    // user functions that require a call tree to be saved - tested in parse-expression tests

    // connectables - tested in parse-expression tests

    metronome.beatDuration(oldBeatDuration)
    console.log('Eval audio param tests complete')
  }

  return {
    evalMainParamEvent: evalMainParamEvent,
    evalSubParamEvent: evalSubParamEvent,
    evalMainParamFrame: evalMainParamFrame,
    evalSubParamFrame: evalSubParamFrame,
    fixedPerFrame: fixedPerFrame,
  }
})
