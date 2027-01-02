'use strict';
define(function(require) {
  let eatWhitespace = require('expression/eat-whitespace')
  let {hoistInterval,parseInterval,setInterval} = require('expression/intervals')
  let {parseRandom, parseRangedRandom, simpleNoise, segmented} = require('expression/eval-randoms')
  let {timeVar, rangeTimeVar, eventTimeVar} = require('expression/eval-timevars')
  let addModifiers = require('expression/time-modifiers').addModifiers
  let parseMap = require('expression/parse-map')
  let number = require('expression/parse-number')
  let {piecewise} = require('expression/eval-piecewise')
  let parseArray = require('expression/parse-array')
  let parseUnits = require('expression/parse-units')

  let iOperators = {
    '_': (i) => 0, // step
    '|': (i) => 1, // jump
    '/': (i) => i, // linear
    '\\': (i) => i, // linear
    '~': (i) => i*i*(3-2*i), // smooth bezier ease in/out
    '!': (i) => 1-Math.exp(-8*i), // exponential
    '^': (p) => { // power
      let powerInterpolator = (i) => Math.pow(i, p||2)
      // let powerInterpolator = (i) => { console.log(p, i, Math.pow(i, p||2)); return Math.pow(i, p||2) }
      powerInterpolator.segmentPower = iOperators['^'].segmentPower
      return powerInterpolator
    },
  }
  iOperators['_'].segmentPower = 0
  iOperators['|'].segmentPower = 0
  iOperators['/'].segmentPower = 1
  iOperators['\\'].segmentPower = 1
  iOperators['~'].segmentPower = 3
  iOperators['!'].segmentPower = 2
  iOperators['^'].segmentPower = 3
  iOperators['^'].isParameterised = true

  // Parses a ":<interp?><size?>" spec at the current index (a bare colon leaves both undefined).
  // Shared by per-segment suffixes (parseEntry) and the bracket-level default suffix (parsePiecewise).
  let parseColonSpec = (state) => {
    let n1 = undefined
    let n2 = undefined
    let i = undefined
    let colonSeen = false
    if (state.str.charAt(state.idx) === ':') {
      colonSeen = true
      state.idx+=1
      let char = state.str.charAt(state.idx) // interpolation operator
      if (iOperators[char]) {
        state.idx+=1
        i = char
      }
      eatWhitespace(state)
      n1 = state.expression(state) // Parameter for operator, or, segment size
      eatWhitespace(state)
      if (state.str.charAt(state.idx) === ':') { // Second colon to support parameterised interpolators
        state.idx+=1
        eatWhitespace(state)
        n2 = state.expression(state) // Segment size
        eatWhitespace(state)
      }
    }
    let s = undefined
    if (n2 !== undefined) {
      s = n2
      if (n1 !== undefined) {
        if (typeof n1 !== 'number') { throw `Piecewise interpolator ${i} parameter must be a number, was ${n1}` }
        i += n1
      }
    } else if (n1 !== undefined) {
      if (!!iOperators[i] && iOperators[i].isParameterised) {
        if (typeof n1 !== 'number') { throw `Piecewise interpolator ${i} parameter must be a number, was ${n1}` }
        i += n1
      } else {
        s = n1
      }
    }
    return { i, s, colonSeen }
  }

  let parseEntry = (state, vs, is, ss, hs) => {
    eatWhitespace(state)
    let v = state.expression(state)
    if (v === undefined) { return false }
    eatWhitespace(state)
    let {i, s, colonSeen} = parseColonSpec(state)
    // A bare colon, or a redundant trailing step operator, marks a "hold forever" (no repeat) segment.
    // Step (`_`) on the last value just means "stay here", so it is equivalent to a clamp; other
    // interpolators (eg linear `\`) still repeat, preserving eg [0:_1,1:\].
    let hold = colonSeen && (i === undefined || i === '_') && (s === undefined)
    vs.push(v)
    is.push(i)
    ss.push(s)
    hs.push(hold)
    eatWhitespace(state)
    if (state.str.charAt(state.idx) === ',') { state.idx+=1 }
    return true
  }

  let parsePiecewiseArray = (state) => {
    let char = state.str.charAt(state.idx)
    if (char !== '[') { return undefined }
    state.idx+=1
    let vs = []
    let is = []
    let ss = []
    let hs = []
    while (parseEntry(state, vs, is, ss, hs)) {}
    if (state.str.charAt(state.idx) === ']') { state.idx+=1 }
    let ret = {vs:vs,is:is,ss:ss}
    if (hs.length && hs[hs.length-1]) { ret.hold = true } // Trailing colon on the last value => hold/clamp (see maybeClamp)
    return ret
  }

  let numberOrArray = (state) => {
    let n = number(state)
    if (n !== undefined) {
      n = parseUnits(n, state)
      return n
    } else {
      if (state.str.charAt(state.idx) == '[') {
        let ds = parseArray(state, '[', ']')
        return ds
      } else {
        return
      }
    }
  }

  let numberOrArrayOrFour = (state) => {
    let n = numberOrArray(state)
    return (n !== undefined) ? n : 4
  }

  let parseRangeArray = (state) => {
    let result = []
    let char
    let colons = 0
    if (state.str.charAt(state.idx) !== '[') { return undefined }
    state.idx += 1
    let v = state.expression(state)
    if (v !== undefined) { result.push(v) }
    while (char = state.str.charAt(state.idx)) {
      if (char == ':') {
        if (result.length > 2) { return undefined }
        state.idx += 1
        let v = state.expression(state)
        if (v !== undefined) { result.push(v) }
        colons += 1
      } else if (char == ']') {
        state.idx += 1
        break
      } else {
        return undefined
      }
    }
    if (colons === 0) { return undefined } // Must have had a colon for it to be a ranged array
    return result
  }

  let maybeClamp = (modifiers, ss, hold, options) => {
    let noRepeat = hold || (!!modifiers && modifiers.repeat !== undefined && !modifiers.repeat) // Trailing-colon "hold" or repeat:0 both clamp
    if (noRepeat) {
      if (options === undefined) { options = {} }
      options.clamp = true
      if (ss[ss.length-1] === undefined) { ss[ss.length-1] = 0 } // If not repeating, last segment should end at zero unless specified otherwise
    }
    return options
  }

  let maybeAddSegmentData = (options, interval) => {
    if (interval !== 'segment') { return options }
    if (options === undefined) { options = {} }
    options.addSegmentData = true
    return options
  }

  // A per-frame (@f) value nested inside a segmented (@s) timevar forces the whole timevar to be
  // evaluated per frame (so the @f keeps updating). Segment data is still attached; the
  // eval-audio-params routing guard then keeps it off the segment scheduler. (frame > segment.)
  let frameIfNestedFrame = (interval, addSegmentData, vs) =>
    (addSegmentData && hoistInterval(undefined, vs) === 'frame') ? 'frame' : interval

  let getOperator = (i) => {
    if (i === undefined) { return undefined }
    let op = iOperators[i.charAt(0)]
    if (!op) { return undefined }
    if (!op.isParameterised) { return op }
    return op(parseFloat(i.slice(1)))
  }

  let parsePiecewise = (state) => {
    if (state.str.charAt(state.idx) !== '[') { return undefined }
    let rState = Object.assign({}, state)
    let rvs = parseRangeArray(rState)
    let {vs,is,ss,hold} = parsePiecewiseArray(state)
    let ranged = rvs !== undefined
    if (ranged) { // Use parseRangeArray to keep old style [1:4] range syntax going
      Object.assign(state, rState)
      vs = rvs
      is = rvs.map(() => undefined)
      ss = rvs.map(() => undefined)
      hold = false // Range-sweep path doesn't support the trailing-colon hold marker
    }
    // Optional bracket-level default suffix, eg [1,2]:_8 gives every segment interpolator '_' size 8.
    // A ':' here can never precede a type letter (t/l/s/e/r/n), so this only applies to the function form.
    let beforeDefault = state.idx
    // The size is a full expression, but the following function param {..} must not be swallowed as a
    // modifier on it (eg the {foo} of [1,2]:_8{foo}), so hide everything from the next '{' while parsing.
    let savedStr = state.str
    let braceIdx = state.str.indexOf('{', state.idx)
    if (braceIdx !== -1) { state.str = state.str.slice(0, braceIdx) }
    let {i: defaultI, s: defaultS} = parseColonSpec(state)
    state.str = savedStr
    // Guard against a range separator: for the inner [0,10] of [[0,10]:[9,19]] the ':' belongs to the
    // enclosing range, not to us, so if the colon-spec is immediately followed by ']' we roll it back.
    if (state.str.charAt(state.idx) === ']') {
      state.idx = beforeDefault
      defaultI = undefined
      defaultS = undefined
    }
    // Optional 'x' suffix (either side of the type letter): index relative to the current
    // section start instead of metronome time zero. A leading 'x' is only consumed when the
    // following char is a type letter that supports it (t/l/s/r/n), so it can't swallow 'e' or
    // the function form.
    let sectionRelative = false
    if (state.str.charAt(state.idx).toLowerCase() == 'x' && ['t','l','s','r','n'].includes(state.str.charAt(state.idx+1).toLowerCase())) {
      sectionRelative = true
      state.idx += 1
    }
    let consumeTrailingX = () => {
      if (state.str.charAt(state.idx).toLowerCase() == 'x') { sectionRelative = true; state.idx += 1 }
    }
    let result
    if (state.str.charAt(state.idx).toLowerCase() == 't') { // timevar; values per time interval
      state.idx += 1
      consumeTrailingX()
      let ds = numberOrArrayOrFour(state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      interval = interval || parseInterval(state) || hoistInterval('event', vs)
      is = is.map(i => getOperator(i))
      let options = maybeAddSegmentData(maybeClamp(modifiers, ss, hold), interval)
      if (ranged) {
        result = rangeTimeVar(vs, ds, options, sectionRelative)
      } else {
        result = timeVar(vs, is, ss, ds, iOperators['_'], options, sectionRelative)
      }
      result = addModifiers(result, modifiers)
      interval = frameIfNestedFrame(interval, options && options.addSegmentData, vs)
      setInterval(result, interval)
    } else if (state.str.charAt(state.idx).toLowerCase() == 'l') { // linearly interpolated timevar
      state.idx += 1
      consumeTrailingX()
      let ds = numberOrArrayOrFour(state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      interval = interval || parseInterval(state) || hoistInterval('event', vs)
      is = is.map(i => getOperator(i))
      let options = maybeAddSegmentData(maybeClamp(modifiers, ss, hold), interval)
      result = timeVar(vs, is, ss, ds, iOperators['/'], options, sectionRelative)
      result = addModifiers(result, modifiers)
      interval = frameIfNestedFrame(interval, options && options.addSegmentData, vs)
      setInterval(result, interval)
    } else if (state.str.charAt(state.idx).toLowerCase() == 's') { // smoothstep interpolated timevar
      state.idx += 1
      consumeTrailingX()
      let ds = numberOrArrayOrFour(state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      is = is.map(i => getOperator(i))
      interval = interval || parseInterval(state) || hoistInterval('event', vs)
      let options = maybeAddSegmentData(maybeClamp(modifiers, ss, hold), interval)
      result = timeVar(vs, is, ss, ds, iOperators['~'], options, sectionRelative)
      result = addModifiers(result, modifiers)
      interval = frameIfNestedFrame(interval, options && options.addSegmentData, vs)
      setInterval(result, interval)
    } else if (state.str.charAt(state.idx).toLowerCase() == 'e') { // interpolate through the event duration
      state.idx += 1
      let addSegmentData = false
      if (state.str.charAt(state.idx).toLowerCase() == 's') { // []e@s segmented event timevar
        state.idx += 1
        addSegmentData = true
      }
      let ds = numberOrArray(state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      interval = interval || parseInterval(state) || hoistInterval('frame', vs)
      if (interval === 'segment')  { // @s: add segment data
        addSegmentData = true
      }
      is = is.map(i => getOperator(i))
      result = eventTimeVar(vs, is, ss, ds, addSegmentData)
      result = addModifiers(result, modifiers)
      interval = frameIfNestedFrame(interval, addSegmentData, vs)
      setInterval(result, interval)
    } else if (state.str.charAt(state.idx).toLowerCase() == 'r') { // random
      state.idx += 1
      consumeTrailingX()
      let hold = number(state)
      hold = parseUnits(hold, state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      interval = interval || parseInterval(state) || hoistInterval('event', vs, modifiers)
      if (interval === 'segment' && hold === undefined && !(modifiers && modifiers.step !== undefined)) { hold = 1 } // Segments need a length
      if (hold !== undefined) {
        if (modifiers === undefined) { modifiers = {} }
        modifiers.step = hold
        if (modifiers.seed === undefined) { modifiers.seed = Math.random()*99999 } // Must set a seed for hold, otherwise every event gets a different seed and the random isn't held across events
      }
      is = is.map(i => getOperator(i))
      if (ranged) {
        result = parseRangedRandom(vs, is, ss, sectionRelative)
      } else {
        result = parseRandom(vs, is, ss, sectionRelative)
      }
      result = addModifiers(result, modifiers)
      if (interval === 'segment') {
        result = segmented(result, modifiers)
        interval = frameIfNestedFrame(interval, true, vs)
      }
      setInterval(result, interval)
    } else if (state.str.charAt(state.idx).toLowerCase() == 'n') { // simple noise
      state.idx += 1
      consumeTrailingX()
      let period = number(state)
      period = parseUnits(period, state)
      if (period === undefined) { period = 1 }
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      result = addModifiers(simpleNoise(vs, period, sectionRelative), modifiers)
      interval = interval || parseInterval(state) || hoistInterval('frame', modifiers)
      if (interval === 'segment') {
        result = segmented(result, modifiers)
        interval = frameIfNestedFrame(interval, true, vs)
      }
      setInterval(result, interval)
    } else { // Piecewise as a function not an expression
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      if (modifiers === undefined) { modifiers = {value: (e,b) => e.idx} } // Default to index with event index
      if (modifiers.value === undefined) { modifiers.value = (e,b) => e.idx } // Default to index with event index
      is = is.map(i => i !== undefined ? i : defaultI) // Fill unspecified interpolators from the bracket default
      ss = ss.map(s => s !== undefined ? s : defaultS) // Fill unspecified sizes from the bracket default
      is = is.map(i => getOperator(i || '/')) // Default to linear interpolation
      let options = maybeClamp(modifiers, ss, hold)
      ss = ss.map(s => s!==undefined ? s : 1) // Default to size 1
      if (vs.length === 0) {
        result = addModifiers(piecewise([0,1], [getOperator('/'),getOperator('/')], [1,1], modifiers.value, options), modifiers)
      } else {
        result = addModifiers(piecewise(vs, is, ss, modifiers.value, options), modifiers)
      }
      setInterval(result, interval || parseInterval(state) || hoistInterval(vs, modifiers))
    }
    return result
  }

  // TESTS
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

    let assert = (expected, actual) => {
      let x = JSON.stringify(expected)
      let a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }
    let assertThrows = async (expected, code) => {
      let got
      try {code()}
      catch (e) { if (e.includes(expected)) {got=true} else {console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: ${e}`)} }
      finally { if (!got) console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: none` ) }
    }
    let number = require('expression/parse-number') // Expressions should only be numbers in these tests for simplicity
    let numberOrFoo = (state) => {
      if (state.str.slice(state.idx, state.idx+3) === 'foo') {
        state.idx += 3
        return 'foo'
      }
      return number(state)
    }
    let st = (str) => { return {str:str, idx:0, expression:numberOrFoo} }
    let s

    assert(undefined, parsePiecewiseArray(st('')))
    assert(undefined, parsePiecewiseArray(st('a')))
    assert(undefined, parsePiecewiseArray(st('()')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[ ]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[,]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[:]')))
    assert({vs:[],is:[],ss:[]}, parsePiecewiseArray(st('[:,]')))

    assert({vs:[5],is:[undefined],ss:[undefined]}, parsePiecewiseArray(st('[5]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5,6]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5,6,]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[ 5 , 6 , ]')))

    assert({vs:[5],is:[undefined],ss:[undefined]}, parsePiecewiseArray(st('[5]')))
    assert({vs:[5],is:[undefined],ss:[undefined]}, parsePiecewiseArray(st('[5')))
    assert({vs:[5],is:[undefined],ss:[undefined]}, parsePiecewiseArray(st('[5]]')))
    assert({vs:[5],is:[undefined],ss:[undefined]}, parsePiecewiseArray(st('[5,]')))
    assert({vs:[5],is:[undefined],ss:[undefined],hold:true}, parsePiecewiseArray(st('[5:]'))) // bare trailing colon => hold/no-repeat marker
    assert({vs:[5],is:[undefined],ss:[undefined],hold:true}, parsePiecewiseArray(st('[5:,]')))
    assert({vs:[5],is:[undefined],ss:[1]}, parsePiecewiseArray(st('[5:1]')))
    assert({vs:[5],is:[undefined],ss:[1]}, parsePiecewiseArray(st('[5:1,]')))
    assert({vs:[5],is:['/'],ss:[undefined]}, parsePiecewiseArray(st('[5:/]')))
    assert({vs:[5],is:['/'],ss:[undefined]}, parsePiecewiseArray(st('[5:/,]')))
    assert({vs:[5],is:['/'],ss:[1]}, parsePiecewiseArray(st('[5:/1]')))
    assert({vs:[5],is:['/'],ss:[1]}, parsePiecewiseArray(st('[5:/1,]')))
    assert({vs:[5],is:['/'],ss:[1]}, parsePiecewiseArray(st('[ 5 :/ 1 , ]')))

    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:1,6]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,1]}, parsePiecewiseArray(st('[5,6:1]')))
    assert({vs:[5,6],is:['/','_'],ss:[undefined,undefined],hold:true}, parsePiecewiseArray(st('[5:/,6:_]'))) // trailing step (no size) => hold
    assert({vs:[5,6],is:['/','_'],ss:[1,2]}, parsePiecewiseArray(st('[5:/1,6:_2]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:1,6,]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,1]}, parsePiecewiseArray(st('[5,6:1,]')))
    assert({vs:[5,6],is:['/','_'],ss:[undefined,undefined],hold:true}, parsePiecewiseArray(st('[5:/,6:_,]')))
    assert({vs:[5,6],is:['/','_'],ss:[1,2]}, parsePiecewiseArray(st('[5:/1,6:_2,]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[1,2]}, parsePiecewiseArray(st('[5:1,6:2,]')))
    assert({vs:[5,6,7],is:['/','_',undefined],ss:[1,2,undefined]}, parsePiecewiseArray(st('[5:/1,6:_2,7]')))

    // Trailing-colon "hold" marker: only a bare colon on the LAST value sets hold
    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined],hold:true}, parsePiecewiseArray(st('[5:1,6:]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5,6]'))) // no colon => no hold
    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:1,6]'))) // no trailing colon => no hold
    assert({vs:[5,6],is:[undefined,undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5:,6]'))) // colon on a middle value => no hold (only last counts)
    assert({vs:[5,6],is:['/','_'],ss:[undefined,undefined],hold:true}, parsePiecewiseArray(st('[5:/,6:_]'))) // trailing step operator (no size) => hold (redundant step == clamp)
    assert({vs:[5,6],is:['_','\\'],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5:_,6:\\]'))) // trailing linear operator (no size) is NOT hold (preserves eg [0:_1,1:\])
    assert({vs:[5,6],is:['/','_'],ss:[undefined,2]}, parsePiecewiseArray(st('[5:/,6:_2]'))) // trailing step WITH size opts out of hold

    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5::1,6]')))
    assert({vs:[5,6],is:[undefined,undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5 : : 1,6]')))
    assert({vs:[5,6],is:['/',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:/:1,6]')))
    assert({vs:[5,6],is:['/',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5 :/ : 1,6]')))
    assert({vs:[5,6],is:['^',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:^:1,6]')))
    assert({vs:[5,6],is:['^',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5 :^ : 1,6]')))
    assert({vs:[5,6],is:['^3',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:^3:1,6]')))
    assert({vs:[5,6],is:['^3',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5 :^ 3 : 1,6]')))
    assert({vs:[5,6],is:['^0.5',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5:^1/2:1,6]')))
    assert({vs:[5,6],is:['^0.5',undefined],ss:[1,undefined]}, parsePiecewiseArray(st('[5 :^ 1/2 : 1,6]')))
    assert({vs:[5,6],is:['^3',undefined],ss:[undefined,undefined]}, parsePiecewiseArray(st('[5:^3,6]')))

    assertThrows('must be a number', () => parsePiecewiseArray(st('[5:^foo,6]')))
    assertThrows('must be a number', () => parsePiecewiseArray(st('[5:^foo:1,6]')))

    // parseColonSpec: the shared ":<interp?><size?>" parser, used for both per-segment and bracket-level defaults
    assert({i:undefined,s:undefined,colonSeen:false}, parseColonSpec(st('')))
    assert({i:undefined,s:undefined,colonSeen:false}, parseColonSpec(st('8'))) // no colon => nothing consumed
    assert({i:'_',s:8,colonSeen:true}, parseColonSpec(st(':_8')))
    assert({i:'/',s:4,colonSeen:true}, parseColonSpec(st(':/4')))
    assert({i:undefined,s:8,colonSeen:true}, parseColonSpec(st(':8'))) // size only
    assert({i:'/',s:undefined,colonSeen:true}, parseColonSpec(st(':/'))) // interp only
    assert({i:undefined,s:undefined,colonSeen:true}, parseColonSpec(st(':'))) // bare colon
    assert({i:'^3',s:undefined,colonSeen:true}, parseColonSpec(st(':^3'))) // parameterised interp, no size
    assert({i:'^3',s:2,colonSeen:true}, parseColonSpec(st(':^3:2'))) // parameterised interp + size
    assertThrows('must be a number', () => parseColonSpec(st(':^foo')))

    console.log('Parse piecewise tests complete')
  }

  return parsePiecewise
})