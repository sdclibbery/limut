'use strict';
define(function(require) {
  let number = require('expression/parse-number')
  let parseMap = require('expression/parse-map')
  let parseArray = require('expression/parse-array')
  let eatWhitespace = require('expression/eat-whitespace')
  let operatorTree = require('expression/parse-operator')
  let {operators} = require('expression/operators')
  let evalOperator = require('expression/eval-operator')
  let {parseVar,varLookup} = require('expression/parse-var')
  let {hoistInterval,parseInterval} = require('expression/intervals')
  let addModifiers = require('expression/time-modifiers').addModifiers
  let {evalParamFrame} = require('player/eval-param')
  let parseColour = require('expression/parse-colour')
  let parseString = require('expression/parse-string')
  let parsePiecewise = require('expression/parse-piecewise')
  let parseUnits = require('expression/parse-units')
  let {pushCallContext,popCallContext} = require('player/callstack')
  let parseWarnings = require('expression/parse-warnings')
  require('play/nodes/nodes') // Side-effect: register node functions (gain, idnode, parallel, mockaudionode...). The inline tests below use them, so this guarantees they are registered before this module's test block runs, rather than relying on async module load order.

  // Two operands with no operator between them: the later one replaces the earlier. Recorded on the
  // state, not reported here, so that a speculative parse that gets abandoned takes its record with it.
  // Never mutate state.dropped: states are copied shallowly.
  let recordDropped = (state, start, at) => {
    let dropped = state.dropped || []
    if (dropped.some(d => d.at === at)) { return } // Reparsed after a rollback
    state.dropped = dropped.concat({at, dropped:state.str.slice(start, at), next:state.str.slice(at)})
  }

  let expression = (state) => {
    let result
    let operandStart
    let startOperand = (at) => {
      if (result !== undefined) { recordDropped(state, operandStart, at) }
      operandStart = at
    }
    let operatorList = []
    let char
    while (char = state.str.charAt(state.idx)) {
      if (char === '') { break }
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') { state.idx += 1; continue }
      // piecewise
      if (char == '[') {
        startOperand(state.idx)
        result = parsePiecewise(state)
        continue
      }
      // chord
      if (char == '(') {
        startOperand(state.idx)
        let vs = parseArray(state, '(', ')')
        eatWhitespace(state)
        if (vs.length == 1) {
          result = vs[0]
          let interval = parseInterval(state)
          result = addModifiers(result, parseMap(state))
          interval = interval || parseInterval(state)
          if (interval && typeof result === 'function') { result.interval = interval }
        } else if (Array.isArray(vs)) {
          result = vs
          let interval = parseInterval(state)
          result = addModifiers(result, parseMap(state))
          result.interval = interval || parseInterval(state) || hoistInterval(undefined, vs)
        } else {
          result = vs
        }
        continue
      }
      // map (object) or user defined function
      if (char == '{') {
        startOperand(state.idx)
        let map = parseMap(state)
        eatWhitespace(state)
        if (state.str.charAt(state.idx) === '-' && state.str.charAt(state.idx+1) === '>') { // user defined function definition
          state.idx+=2
          eatWhitespace(state)
          let oldArgs = state.userFunctionArgs
          let oldInherited = state.inheritedArgs
          state.userFunctionArgs = {} // Own args (used for positional numbering)
          // Inherited args: outer lambdas' own args plus whatever they inherited.
          // Looked up by name only at runtime (no positional fallback).
          state.inheritedArgs = Object.assign({}, oldInherited || {}, oldArgs || {})
          Object.keys(map).forEach((k) =>{
            if (k.startsWith('value')) {
              let v = map[k]
              if (typeof v._name === 'string') { v = v._name }
              if (typeof v === 'string') {
                state.userFunctionArgs[v] = false // Arg has no default value
                delete state.inheritedArgs[v] // own arg shadows inherited
              }
            } else if (state.userFunctionArgs[k] === undefined) {
              state.userFunctionArgs[k] = map[k] // Arg includes default value
              delete state.inheritedArgs[k] // own arg shadows inherited
            }
          })
          let body = state.expression(state)
          // Precomputed at parse time so the wrapper has zero per-call allocations.
          let argNames = Object.keys(state.userFunctionArgs)
          let argSlots = argNames.map((_, i) => 'value' + (i || ''))
          state.userFunctionArgs = oldArgs
          state.inheritedArgs = oldInherited
          let userDefinedFunctionWrapper = (e,b,er,args) => {
            // Alias keyless slots to declared names in place. Safe because all
            // current callers (chord, stutter, parse-var modifier chain) pass a
            // fresh args object per invocation.
            if (args !== undefined) {
              for (let i = 0; i < argNames.length; i++) {
                let name = argNames[i]
                if (args[name] === undefined) {
                  let v = args[argSlots[i]]
                  if (v !== undefined) { args[name] = v }
                }
              }
            }
            pushCallContext(args)
            let r = er(body,e,b)
            popCallContext()
            return r
          }
          result = userDefinedFunctionWrapper
          result.isVarFunction = true
          result.isUserFunction = true
          result.isNormalCallFunction = true
          result.passCallsiteId = true
          result.dontEvalArgs = true
          // Which positional slot a piped value (`x>>foo{...}`) lands in. By convention that is the
          // arg called `in`, so a function can declare something else first and have it be the
          // default positional arg: `set kal = {shape:0, in:id, ...}` makes `kal{5}` mean
          // `kal{shape:5}` while `rot2{1/8}>>kal{5}` still pipes into `in`. Functions with no `in`
          // (and every builtin) keep the first slot. See shiftPositionalArgs in parse-var.js.
          let pipeSlot = argNames.indexOf('in')
          if (pipeSlot > 0) { result._pipeSlot = pipeSlot }
          result.interval = parseInterval(state) || body.interval
          continue
        }
        parseInterval(state) // Ignore
        result = addModifiers(map, parseMap(state)) // A map can still have modifiers
        parseInterval(state) // Ignore
        continue
      }
      // operator
      if (result !== undefined) {
        let nextChar = state.str.charAt(state.idx+1)
        if (operators.hasOwnProperty(char+nextChar)) { // Two char operators
          state.idx += 2
          operatorList.push(result)
          result = undefined
          operatorList.push(char+nextChar)
          continue
        }
        if (operators.hasOwnProperty(char)) { // Single char operators
          state.idx += 1
          operatorList.push(result)
          result = undefined
          operatorList.push(char)
          continue
        }
      }
      // unary minus operator
      let digitChar = (char) => (char >= '0' && char <= '9') || char == '.' || char == 'e'
      if (char === '-' && !digitChar(state.str.charAt(state.idx+1)) ) {
        state.idx += 1
        operatorList.push(-1)
        result = undefined
        operatorList.push('*')
        continue
      }
      // number
      let at = state.idx
      let n = number(state)
      if (n !== undefined) {
        startOperand(at)
        n = parseUnits(n, state)
        result = addModifiers(n, parseMap(state))
        continue
      }
      // string
      if (char == '\'') {
        startOperand(at)
        state.idx += 1
        result = addModifiers(parseString(state), parseMap(state))
        continue
      }
      // pattern string; backticks are equivalent to quotes, but read better for pattern params eg pattern=`0123`
      if (char == '`') {
        startOperand(at)
        state.idx += 1
        result = addModifiers(parseString(state, '`'), parseMap(state))
        continue
      }
      // colour
      if (char == '#') {
        startOperand(at)
        state.idx += 1
        result = addModifiers(parseColour(state), parseMap(state))
        continue
      }
      // vars
      let parsed = parseVar(state)
      let interval = parseInterval(state)
      let modifiers = parseMap(state)
      interval = interval || parseInterval(state)
      let v = varLookup(parsed, modifiers, state.context, interval, state.userFunctionArgs, state.inheritedArgs, state)
      if (v !== undefined) {
        startOperand(at)
        result = addModifiers(v, modifiers)
        result.interval = hoistInterval(interval || result.interval, typeof modifiers === 'object' ? Object.values(modifiers) : undefined)
        continue
      }
      break
    }
    if (operatorList.length > 0) {
      operatorList.push(result)
      result = operatorTree(operatorList)
    }
    return result
  }

  let argOperator = (op, l, r) => evalOperator(operators[op], l, r)

  let parseExpression = (v, context) => {
    if (v == '' || v == undefined) { return }
    v = v.trim()
    let state = {
      str: v,
      idx: 0,
      expression: expression, // Must make this available through state to avoid circular dependencies
      argOperator: argOperator,
      context: context,
    }
    let result = expression(state)
    if (state.dropped !== undefined) {
      state.dropped.forEach(({dropped, next}) => parseWarnings.warn(parseWarnings.droppedMessage(context, dropped, next)))
    }
    return result
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let vars = require('vars').all()
  
  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let assertNotEqual = (expected, actual) => {
    if (actual === expected) { console.trace(`Assertion failed.\n>>Expected ${expected}\n to be different than actual: ${actual}`) }
  }
  let assertApprox = (expected, actual, msg) => {
    let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(3) : v)
    let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(3) : v)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`+(msg?'\n'+msg:'')) }
  }
  let assertNumber = (v) => {
    if (typeof v !== 'number') { console.trace(`Assertion failed.\n>>Expected ${v} to be a number but was ${typeof v}`) }
  }
  let assertIn = (lo, hi, actual) => {
    assertNumber(actual)
    if (actual < lo-0.0001 || actual > hi+0.0001) { console.trace(`Assertion failed.\n>>Expected ${lo} - ${hi}\n>>Actual: ${actual}`) }
  }
  let assertInteger = (v) => {
    assertNumber(v)
    if (!Number.isInteger(v)) { console.trace(`Assertion failed.\n>>Expected ${v} to be an Integer`) }
  }
  let assertNotInteger = (v) => {
    assertNumber(v)
    if (Number.isInteger(v)) { console.trace(`Assertion failed.\n>>Expected ${v} not to be an Integer`) }
  }
  let assertOneOf = (vs, actual) => {
    if (!vs.includes(actual)) { console.trace(`Assertion failed.\n>>Expected one of ${vs}\n>>Actual: ${actual}`) }
  }
  let assertIsSameEveryTime = (getter) => {
    let x = getter(0)
    for (let i=0; i<20; i++) {
        assert(x, getter(i/20), `Index: ${i} x: ${i/20}`)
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
  let assertThrows = async (expected, code) => {
    let got
    try {await code()}
    catch (e) { if (e.includes(expected)) {got=true} else {console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: ${e}`)} }
    finally { if (!got) console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: none` ) }
  }

  require('predefined-vars').apply(require('vars').all())
  let {evalParamFrame} = require('player/eval-param')
  let ev = (i,c,d) => {return{idx:i||0, count:c||0, dur:d||1, _time:c||0, endTime:(c+d)||1, countToTime:x=>x}}
  let evd = (i,c,d) => { let e = ev(i,c,d); e._destructor = require('play/destructor')(); return e }
  let e, v

  assert(undefined, parseExpression())
  assert(undefined, parseExpression(''))
  assert(1, parseExpression('1'))
  assert(123, parseExpression('123'))
  assert(1.1, parseExpression('1.1'))
  assert(.123, parseExpression('.123'))
  assert(-1, parseExpression('-1'))
  assert(1e9, parseExpression('1e9'))
  
  assert(1, evalParamFrame(parseExpression('[1,2]'),ev(0),0))
  assert(2, evalParamFrame(parseExpression('[1,2]'),ev(1),0))
  assert(1, evalParamFrame(parseExpression('[1,2]'),ev(2),0))
  assert(1, evalParamFrame(parseExpression('[[1,2]]'),ev(0),0))
  assert(2, evalParamFrame(parseExpression('[[1,2]]'),ev(1),0))
  assert(1, evalParamFrame(parseExpression('[[1,2]]'),ev(2),0))
  assert(1, evalParamFrame(parseExpression('[1:3]'),ev(0),0))
  assert(3, evalParamFrame(parseExpression('[1:3]'),ev(1),0))

  assert(1, parseExpression('(1)'))

  let p
  p = parseExpression('(1,2)')
  assert([1,2], p)

  p = parseExpression('[1,2]')
  assert(1, evalParamFrame(p,ev(0,0),0))
  assert(2, evalParamFrame(p,ev(1,1),1))
  assert(1, evalParamFrame(p,ev(2,2),2))

  p = parseExpression('[1,(2,3)]')
  assert(1, evalParamFrame(p,ev(0,0),0))
  assert([2,3], evalParamFrame(p,ev(1,1),1))

  p = parseExpression('[(1,2,3),4,(5,6)]')
  assert([1,2,3], evalParamFrame(p,ev(0,0),0))
  assert(4, evalParamFrame(p,ev(1,1),1))
  assert([5,6], evalParamFrame(p,ev(2,2),2))
  assert([1,2,3], evalParamFrame(p,ev(3,3),3))

  assert(3, parseExpression('1+2'))
  assert(6, parseExpression('1+2+3'))

  p = parseExpression('[1,2]T1@f')
  assert(1, evalParamFrame(p,ev(0),0))
  assert(1, evalParamFrame(p,ev(0),1/2))
  assert(2, evalParamFrame(p,ev(0),1))
  assert(2, evalParamFrame(p,ev(0),3/2))
  assert(1, evalParamFrame(p,ev(0),2))

  p = parseExpression('[1,2]T@f')
  assert(1, evalParamFrame(p,ev(0),0))
  assert(1, evalParamFrame(p,ev(0),3.9))
  assert(2, evalParamFrame(p,ev(0),4))

  p = parseExpression('[1,2,3]t[1,2]@f')
  assert(1, evalParamFrame(p,ev(0),0))
  assert(2, evalParamFrame(p,ev(0),1))
  assert(2, evalParamFrame(p,ev(0),2))
  assert(3, evalParamFrame(p,ev(0),3))
  assert(1, evalParamFrame(p,ev(0),4))

  p = parseExpression('[0:2]t1')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(2, evalParamFrame(p,ev(2,2),2))
  assert(0, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0:2]t1@s')
  assert({"value":0,"_nextSegment":1,"_segmentPower":0}, evalParamFrame(p,ev(0,0),0))
  assert({"value":1,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p,ev(1,1),1))
  assert({"value":2,"_nextSegment":3,"_segmentPower":0}, evalParamFrame(p,ev(2,2),2))
  assert({"value":0,"_nextSegment":4,"_segmentPower":0}, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0,2]l1@s')
  assert({"value":0,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p,ev(0,0),0))
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p,ev(0,0),1/2))
  assert({"value":2,"_nextSegment":2,"_segmentPower":1}, evalParamFrame(p,ev(0,0),1))
  assert({"value":1,"_nextSegment":2,"_segmentPower":1}, evalParamFrame(p,ev(0,0),3/2))
  assert({"value":0,"_nextSegment":3,"_segmentPower":1}, evalParamFrame(p,ev(0,0),2))

  p = parseExpression('[0,2]s1@s')
  assert({"value":0,"_nextSegment":1,"_segmentPower":3}, evalParamFrame(p,ev(0,0),0))
  assert({"value":1,"_nextSegment":1,"_segmentPower":3}, evalParamFrame(p,ev(0,0),1/2))
  assert({"value":2,"_nextSegment":2,"_segmentPower":3}, evalParamFrame(p,ev(0,0),1))

  // a per-frame (@f) value nested inside an @s timevar upgrades the whole timevar to 'frame', so
  // it is evaluated per frame (the nested @f keeps updating) instead of frozen at the segment end
  assert('segment', parseExpression('[0,2]l1@s').interval) // pure @s stays segment-scheduled
  assert('frame', parseExpression('[0,[1,2]t1@f]l1@s').interval) // nested @f upgrades it to frame
  assert('frame', parseExpression('[10:!1,[1,2]l1@f]e@s').interval) // the reported e@s form

  { // Section-relative timevars: the 'x' suffix (either side of the type letter) indexes from the
    // start of the current section run (sections.runStartBeat) instead of from metronome time zero.
    let sections = require('section/sections')
    let savedStart = sections.runStartBeat
    sections.runStartBeat = 4
    // [10,20]tx at the section start (beat 4) reads like plain [10,20]t at beat 0, and beat 5 like beat 1
    assert(evalParamFrame(parseExpression('[10,20]t1@f'),ev(0),0), evalParamFrame(parseExpression('[10,20]tx1@f'),ev(0),4))
    assert(evalParamFrame(parseExpression('[10,20]t1@f'),ev(0),1), evalParamFrame(parseExpression('[10,20]tx1@f'),ev(0),5))
    // tx and xt are equivalent
    assert(evalParamFrame(parseExpression('[10,20]tx1@f'),ev(0),5), evalParamFrame(parseExpression('[10,20]xt1@f'),ev(0),5))
    // l and s honour x too
    assert(evalParamFrame(parseExpression('[10,20]l1@f'),ev(0),1/2), evalParamFrame(parseExpression('[10,20]lx1@f'),ev(0),9/2))
    assert(evalParamFrame(parseExpression('[10,20]s1@f'),ev(0),1/2), evalParamFrame(parseExpression('[10,20]sx1@f'),ev(0),9/2))
    // ranged t honours x
    assert(evalParamFrame(parseExpression('[0:3]t1@f'),ev(0),1), evalParamFrame(parseExpression('[0:3]tx1@f'),ev(0),5))
    // random and noise, seeded: x shifts the sequence so it restarts at the section start
    let rnd = parseExpression('[1,5,7]r@f'); rnd.modifiers = {seed:1}
    let rndx = parseExpression('[1,5,7]rx@f'); rndx.modifiers = {seed:1}
    assert(evalParamFrame(rnd,ev(0),0), evalParamFrame(rndx,ev(0),4))
    let nz = parseExpression('[1,2]n1'); nz.modifiers = {seed:1}
    let nzx = parseExpression('[1,2]nx1'); nzx.modifiers = {seed:1}
    assert(evalParamFrame(nz,ev(0),0), evalParamFrame(nzx,ev(0),4))
    sections.runStartBeat = savedStart
  }

  p = parseExpression('[-1:1]t1')
  assert(-1, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  assert(1, evalParamFrame(p,ev(2,2),2))
  assert(-1, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0:[1,2]]t1')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(0, evalParamFrame(p,ev(2,2),2))
  assert(0, evalParamFrame(p,ev(3,3),3))
  assert(0, evalParamFrame(p,ev(4,4),4))
  assert(2, evalParamFrame(p,ev(5,5),5))
  assert(0, evalParamFrame(p,ev(6,6),6))

  p = parseExpression('[0:[1,2]]t[1,2]')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(1, evalParamFrame(p,ev(2,2),2))
  assert(2, evalParamFrame(p,ev(3,3),3))
  assert(1, evalParamFrame(p,ev(4,4),4))
  assert(1, evalParamFrame(p,ev(5,5),5))
  assert(0, evalParamFrame(p,ev(6,6),6))
  assert(2, evalParamFrame(p,ev(7,7),7))
  assert(1, evalParamFrame(p,ev(8,8),8))

  p = parseExpression('[(0,2),(1,3)]')
  assert([0,2], evalParamFrame(p,ev(0,0),0))
  assert([1,3], evalParamFrame(p,ev(1,1),1))

  p = parseExpression('[(0,2),(1,3)]T@f')
  assert([0,2], evalParamFrame(p,ev(0,0),0))
  assert([1,3], evalParamFrame(p,ev(4,4),4))

  p = parseExpression('[(0,2),(1,3)]l2@f')
  assert([0,2], evalParamFrame(p,ev(0,0),0))
  assert([0.5,2.5], evalParamFrame(p,ev(1,1),1))
  assert([1,3], evalParamFrame(p,ev(2,2),2))

  p = parseExpression('[0,(1,2)]l2@f')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert([0.5,1], evalParamFrame(p,ev(1,1),1))
  assert([1,2], evalParamFrame(p,ev(2,2),2))

  p = parseExpression('[(0,2),(1,3)]s2@f')
  assert([0,2], evalParamFrame(p,ev(0,0),0))
  assert([0.5,2.5], evalParamFrame(p,ev(1,1),1))
  assert([1,3], evalParamFrame(p,ev(2,2),2))

  vars.foo = 'bar'
  p = parseExpression('foo')
  vars.foo = 'baz'
  assert('baz', p({},0,(v)=>v))
  delete vars.foo

  vars['foo'] = 'bar'
  p = parseExpression('FoO')
  assert('bar', p({},0,(v)=>v))
  vars['foo'] = undefined

  vars.foo = 2
  p = parseExpression('[1,foo]')
  vars.foo = 3
  assert(1, evalParamFrame(p, ev(0),0))
  assert(3, evalParamFrame(p, ev(1),1))
  delete vars.foo

  p = parseExpression('-[1,2] ')
  assert(-1, p(ev(0),0, evalParamFrame))
  assert(-2, p(ev(1),1, evalParamFrame))

  p = parseExpression('-(1,2) ')(ev(0),0, evalParamFrame)
  assert([-1,-2], p)

  assert(-1, parseExpression('-(1)'))

  p = parseExpression('[1,2]+[3,4] ')
  assert(4, evalParamFrame(p,ev(0),0))
  assert(6, evalParamFrame(p,ev(1),1))
  assert(4, evalParamFrame(p,ev(2),2))

  p = parseExpression(' [ 1 , 2 ] + 3 ')
  assert(4, evalParamFrame(p,ev(0),0))
  assert(5, evalParamFrame(p,ev(1),1))
  assert(4, evalParamFrame(p,ev(2),2))

  p = parseExpression('1+[2,3]')
  assert(3, evalParamFrame(p,ev(0),0))
  assert(4, evalParamFrame(p,ev(1),1))
  assert(3, evalParamFrame(p,ev(2),2))

  p = parseExpression('[1,2,3]+[4,5] ')
  assert(5, evalParamFrame(p,ev(0),0))
  assert(7, evalParamFrame(p,ev(1),1))
  assert(7, evalParamFrame(p,ev(2),2))
  assert(6, evalParamFrame(p,ev(3),3))

  p = parseExpression('[1,2]t1@f+3 ')
  assert(4, evalParamFrame(p,ev(0),0))
  assert(5, evalParamFrame(p,ev(0),1))
  assert(4, evalParamFrame(p,ev(0),2))

  p = parseExpression('3+[1,2]t1@f ')
  assert(4, evalParamFrame(p,ev(0),0))
  assert(5, evalParamFrame(p,ev(0),1))
  assert(4, evalParamFrame(p,ev(0),2))

  p = parseExpression('[1,2]t1@f+[3,4]t1@f')
  assert(4, evalParamFrame(p,ev(0),0))
  assert(6, evalParamFrame(p,ev(0),1))
  assert(4, evalParamFrame(p,ev(0),2))

  p = parseExpression('2+foo+2')
  vars.foo = parseExpression('[1,2]t1@f')
  assert(5, evalParamFrame(p,ev(0),0))
  assert(6, evalParamFrame(p,ev(0),1))
  assert(5, evalParamFrame(p,ev(0),2))
  vars.foo = parseExpression('5')
  assert(9, evalParamFrame(p,ev(0),3))
  delete vars.foo

  p = parseExpression('[1,[2,3]t2@e]t1@f')
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(2, evalParamFrame(p,ev(0,0),1,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),2,evalParamFrame))
  assert(2, evalParamFrame(p,ev(0,0),3,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1),1,evalParamFrame))
  assert(1, evalParamFrame(p,ev(2,2),2,evalParamFrame))
  assert(3, evalParamFrame(p,ev(3,3),3,evalParamFrame))
  
  p = parseExpression('[1,[2,3]t2@f]t1@e')
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),1,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),2,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),3,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1),0,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1),1,evalParamFrame))
  assert(3, evalParamFrame(p,ev(1,1),2,evalParamFrame))
  assert(3, evalParamFrame(p,ev(1,1),3,evalParamFrame))
  
  p = parseExpression('[1,[2,3]t2@e]l1@f')
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(2, evalParamFrame(p,ev(0,0),1,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),2,evalParamFrame))
  assert(2, evalParamFrame(p,ev(0,0),3,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1),1,evalParamFrame))
  assert(1, evalParamFrame(p,ev(2,2),2,evalParamFrame))
  assert(3, evalParamFrame(p,ev(3,3),3,evalParamFrame))

  p = parseExpression('[1,[2,3]l1@f]t2@e')
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),1,evalParamFrame))
  assert(2, evalParamFrame(p,ev(2,2),2,evalParamFrame))
  assert(3, evalParamFrame(p,ev(2,2),3,evalParamFrame))
  
  p = parseExpression('[1,[2,3]l1@f]t2@e')
  assert(1, evalParamFrame(p,ev(0,0),0,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0),1,evalParamFrame))
  assert(2, evalParamFrame(p,ev(2,2),2,evalParamFrame))
  assert(2.5, evalParamFrame(p,ev(2,2),2.5,evalParamFrame))
  assert(3, evalParamFrame(p,ev(2,2),3,evalParamFrame))
  
  assert([4,5], parseExpression('(1,2)+3')(ev(0),0, evalParamFrame))
  assert([4,5], parseExpression('3+(1,2)')(ev(0),0, evalParamFrame))
  assert([8,9], parseExpression('(1,2)+3+4 ')(ev(0),0, evalParamFrame))
  assert([11,12], parseExpression('1+2+(1,2)+3+4 ')(ev(0),0, evalParamFrame))
  assert([4,6], parseExpression('(1,2)+(3,4) ')(ev(0),0, evalParamFrame))
  assert([5,7,7], parseExpression('(1,2,3)+(4,5) ')(ev(0),0, evalParamFrame))
  assert([4,6,6], parseExpression('(1,2)+(3,4,5) ')(ev(0),0, evalParamFrame))
  assert(3, parseExpression('(1)+2'))
  assert(3, parseExpression('(1+2)'))
  assert(6, parseExpression('(1+2)+3'))

  p = parseExpression('[1,2]t1@f+(3,4) ')
  assert([4,5], evalParamFrame(p,ev(0),0))
  assert([5,6], evalParamFrame(p,ev(0),1))
  assert([4,5], evalParamFrame(p,ev(0),2))

  p = parseExpression('foo + (0,2)')
  vars.foo = parseExpression('[1,2]t1@f')
  assert([1,3], evalParamFrame(p,ev(0),0))
  assert([2,4], evalParamFrame(p,ev(0),1))
  delete vars.foo

  p = parseExpression('foo + (0,2)')
  vars.foo = parseExpression('[1,2]t1@f')
  e = ev(0)
  assert([1,3], evalParamFrame(p,e,0))
  assert([2,4], evalParamFrame(p,e,1))
  delete vars.foo

  p = parseExpression('foo + (0,2)')
  vars.foo = parseExpression('[1,2]t1@e')
  assert([1,3], evalParamFrame(p,ev(0),0))
  assert([1,3], evalParamFrame(p,ev(0),1))
  delete vars.foo

  p = parseExpression('(foo,[3,4]t1@f)')
  vars.foo = parseExpression('1')
  assert([1,3], evalParamFrame(p,ev(0),0))
  assert([1,4], evalParamFrame(p,ev(0),1))
  delete vars.foo

  p = parseExpression('[2:8]l[1,0]@f')
  assert(2, evalParamFrame(p,ev(0,0,1),0,evalParamFrame))
  assert(5, evalParamFrame(p,ev(0,0,1),0.5,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1,1),1,evalParamFrame))
  assert(5, evalParamFrame(p,ev(1,1,1),1.5,evalParamFrame))
  
  p = parseExpression('[1:[2:8]l[1,0]@f]l1@e')
  assert(1, evalParamFrame(p,ev(0,0,1),0,evalParamFrame))
  assert(1, evalParamFrame(p,ev(0,0,1),0.5,evalParamFrame))
  assert(2, evalParamFrame(p,ev(1,1,1),1,evalParamFrame))
  assert(5, evalParamFrame(p,ev(1,1,1),1.5,evalParamFrame))
  
  p = parseExpression('[1,2]+(3,4) ')
  assert([4,5], p(ev(0),0,evalParamFrame))
  assert([5,6], p(ev(1),1,evalParamFrame))
  assert([4,5], p(ev(2),2,evalParamFrame))

  assert(1/2, parseExpression('1/2'))
  assert(1/2, parseExpression('(1/2)'))
  assert([1,2], parseExpression('(2,4)/2')(ev(0),0,evalParamFrame))
  assert(1, parseExpression('[2,4]/2')(ev(0),0,evalParamFrame))
  assert(2, parseExpression('[2,4]/2')(ev(1),1,evalParamFrame))

  assert(4, parseExpression('2+4/2'))
  assert(3, parseExpression('(2+4)/2'))
  assert(4, parseExpression('4/2+2'))
  assert(1, parseExpression('4/(2+2)'))

  assert(10, parseExpression('2+4*2'))
  assert(12, parseExpression('(2+4)*2'))
  assert(16, parseExpression('4*(2+2)'))
  assert(10, parseExpression('4*2+2'))
  assert(33, parseExpression('1+2*3+4*5+6'))
  assert(77, parseExpression('1+2*(3+4)*5+6'))
  assert(157, parseExpression('1+(2*3+4*5)*6'))

  assert(4, parseExpression('2*2'))
  assert([2,4], parseExpression('(1,2)*2')(ev(0),0,evalParamFrame))
  assert(100, parseExpression('[1,2]*100')(ev(0),0,evalParamFrame))
  assert(200, parseExpression('[1,2]*100')(ev(1),1,evalParamFrame))

  assert(1, parseExpression('3%2'))
  assert([1,0], parseExpression('(5,6)%2')(ev(0),0,evalParamFrame))
  assert(2, parseExpression('[5,6]%3')(ev(0),0,evalParamFrame))
  assert(0, parseExpression('[5,6]%3')(ev(1),1,evalParamFrame))

  p = parseExpression('[1,5,7]r')
  for (let i = 0; i<20; i+=1) {
    let v = evalParamFrame(p,ev(0),0)
    assertOneOf([1,5,7], v)
    assertInteger(v, 'v:'+v)
  }

  p = parseExpression('[0:9]r')
  for (let i = 0; i<20; i+=1) {
    assertIn(0, 9, evalParamFrame(p,ev(0),0))
    assertNotInteger(evalParamFrame(p,ev(0),0))
  }

  p = parseExpression('[[0,10]:[9,19]]r')
  for (let i = 0; i<20; i+=1) {
    assertIn(0, 9, evalParamFrame(p,ev(0),0))
    assertNotInteger(evalParamFrame(p,ev(0),0))
  }
  for (let i = 0; i<20; i+=1) {
    assertIn(10, 19, evalParamFrame(p,ev(1),1))
    assertNotInteger(evalParamFrame(p,ev(1),1))
  }

  p = parseExpression('[:9]r')
  for (let i = 0; i<20; i+=1) {
    assertIn(0, 9, evalParamFrame(p,ev(0,0),0))
    assertNotInteger(evalParamFrame(p,ev(0,0),0))
  }

  p = parseExpression('[9]r')
  for (let i = 0; i<20; i+=1) {
    assert(9, evalParamFrame(p,ev(0,0),0))
  }

  p = parseExpression('[0.1:9]r')
  for (let i = 0; i<20; i+=1) {
    assertIn(0.1, 9, evalParamFrame(p,ev(0,0),0))
    assertNotInteger(evalParamFrame(p,ev(0,0),0))
  }

  assert(1, parseExpression('2-1'))

  p = parseExpression('[0,2]l2@f')
  assert(0, evalParamFrame(p,ev(0),0))
  assert(1/2, evalParamFrame(p,ev(1/2),1/2))
  assert(1, evalParamFrame(p,ev(1),1))
  assert(2, evalParamFrame(p,ev(2),2))
  assert(1, evalParamFrame(p,ev(3),3))
  assert(0, evalParamFrame(p,ev(4),4))

  p = parseExpression('[0:2]l2@f')
  assert(0, evalParamFrame(p,ev(0),0))
  assert(1, evalParamFrame(p,ev(1),1))
  assert(2, evalParamFrame(p,ev(2),2))
  assert(1, evalParamFrame(p,ev(3),3))
  assert(0, evalParamFrame(p,ev(4),4))

  p = parseExpression('[0,1]s1@f')
  assert(0, p(ev(0),0,evalParamFrame))
  assertIn(0.1, 0.4, p(ev(1/4),1/4,evalParamFrame))
  assert(1/2, p(ev(1/2),1/2,evalParamFrame))
  assertIn(0.6, 0.9, p(ev(3/4),3/4,evalParamFrame))
  assert(1, p(ev(1),1,evalParamFrame))
  assertIn(0.6, 0.9, p(ev(5/4),5/4,evalParamFrame))
  assert(1/2, p(ev(3/2),3/2,evalParamFrame))
  assertIn(0.1, 0.4, p(ev(7/4),7/4,evalParamFrame))
  assert(0, p(ev(2),2,evalParamFrame))

  p = parseExpression('[1,2]T0.5@f')
  assert(1, evalParamFrame(p,ev(0),0))
  assert(2, evalParamFrame(p,ev(1/2),1/2))
  assert(1, evalParamFrame(p,ev(1),1))

  p = parseExpression('[1,2]T1/2@f')
  assert(1, evalParamFrame(p,ev(0),0))
  assert(2, evalParamFrame(p,ev(1/2),1/2))
  assert(1, evalParamFrame(p,ev(1),1))

  assert({x:0}, parseExpression('{x:0}'))
  assert({x:0}, parseExpression(' { x : 0 } '))
  assert({x:0}, parseExpression('{X:0}'))
  assert({x:1,y:2}, parseExpression('{x:1,y:2}'))
  assert({x:1/2}, parseExpression('{x:1/2}'))
  assert({x:2}, parseExpression('{x:1+1}'))

  p = parseExpression('{x:[1,2]}')
  assert(1, p.x(ev(0),0,evalParamFrame))
  assert(2, p.x(ev(1),1,evalParamFrame))
  assert(undefined, p.x[2])

  assert('a', parseExpression("'a'"))
  assert(' a B c ', parseExpression("' a B c '"))

  // Backticks are an equivalent string literal, used for pattern params eg pattern=`0123`
  assert('0123', parseExpression('`0123`'))
  assert('0 [12] 3', parseExpression('`0 [12] 3`'))
  assert('0123 crop 3', parseExpression('`0123 crop 3`'))
  assert('"0 1" "2 3"', parseExpression('`"0 1" "2 3"`'))
  assert('ab', parseExpression('`a`+`b`'))
  assert(undefined, parseExpression('`0123')) // Unterminated, does not parse
  p = parseExpression('[`12`,`34`]t8@f')
  assert('12', evalParamFrame(p,ev(0),0))
  assert('12', evalParamFrame(p,ev(4),4))
  assert('34', evalParamFrame(p,ev(8),8))
  assert('12', evalParamFrame(p,ev(16),16))

  assert({r:0,g:0.2,b:0.4,a:1}, parseExpression("#036f"))
  assert({r:0,g:0.2,b:0.4,a:1}, parseExpression("#003366ff"))
  assert({g:1,a:1}, parseExpression("#.f.")) // Absent channels are left off, so they keep their existing value
  assert({b:0,a:1}, parseExpression("#..0f"))
  assert({g:1,a:1}, parseExpression("#..ff.."))
  assert(0.9333333333333333, evalParamFrame(parseExpression("#e000.r"),ev(0),0)) // The dot is still a lookup

  assert({r:2}, parseExpression("{r:1}*2")(ev(0,0),0,evalParamFrame))

  p = parseExpression("[1,2]t2/2@f")
  assert(1, evalParamFrame(p,ev(0),0))
  assert(2, evalParamFrame(p,ev(1),1))
  assert(1, evalParamFrame(p,ev(2),2))

  p = parseExpression("[0,1]t1/4@f")
  assert(0, evalParamFrame(p,ev(0),0/4))
  assert(1, evalParamFrame(p,ev(0),1/4))
  assert(0, evalParamFrame(p,ev(0),2/4))

  p = parseExpression("[1,2]t2@f*2")
  assert(2, evalParamFrame(p,ev(0),0))
  assert(2, evalParamFrame(p,ev(1),1))
  assert(4, evalParamFrame(p,ev(2),2))
  assert(4, evalParamFrame(p,ev(3),3))
  assert(2, evalParamFrame(p,ev(4),4))

  assert('http://a.com/Bc.mp3', parseExpression("'http://a.com/Bc.mp3'"))

  assert(2, parseExpression("[1]+1")(ev(0),0,evalParamFrame))

  p = parseExpression("[#f00f,#00ff]t1@f")
  assert({r:1,g:0,b:0,a:1}, evalParamFrame(p,ev(0),0))
  assert({r:0,g:0,b:1,a:1}, evalParamFrame(p,ev(1),1))

  p = parseExpression('[1,2]r1@f')
  let v0 = evalParamFrame(p,ev(0,0),0)
  for (let i = 0; i<20; i+=1) { assert(v0, evalParamFrame(p,ev(0),0)) }
  let v1 = evalParamFrame(p,ev(1),1)
  for (let i = 0; i<20; i+=1) { assert(v1, evalParamFrame(p,ev(1),1)) }

  assert('ab', parseExpression("'a'+'b'"))

  assert('a\nb', parseExpression("'a\\nb'"))

  assert('event', parseExpression("[0,1]r").interval)
  assert('event', parseExpression("[0:1]r").interval)
  assert('event', parseExpression("[0,1]r4").interval)
  assert('frame', parseExpression("[0,1]r@f").interval)
  assert('frame', parseExpression("[0,1]r @f").interval)
  assert('event', parseExpression("[0,1]r@e").interval)
  assert('event', parseExpression("[0:1]r@e").interval)

  assert(undefined, parseExpression("[0,1]").interval)
  assert('event', parseExpression("[0,1]t4").interval)
  assert('frame', parseExpression("[0,1]t4@f").interval)
  assert('frame', parseExpression("[0,1]t1/4@f").interval)
  assert('event', parseExpression("[0,1]@e").interval)
  assert('event', parseExpression("[0,1]t@e").interval)
  assert('event', parseExpression("[0,1]t4@e").interval)

  assert('event', parseExpression("[0,1]l4").interval)
  assert('frame', parseExpression("[0,1]l4@f").interval)
  assert('event', parseExpression("[0,1]l4@e").interval)

  assert('event', parseExpression("[0,1]s4").interval)
  assert('frame', parseExpression("[0,1]s4@f").interval)
  assert('event', parseExpression("[0,1]s4@e").interval)

  assert(undefined, parseExpression("(0,1)").interval)
  assert(undefined, parseExpression("(0,[0:1]r@f)")[0].interval)
  assert('frame', parseExpression("(0,[0:1]r@f)").interval)
  assert('frame', parseExpression("(0,[0:1]r@f)")[1].interval)

  assert(undefined, parseExpression("{a:0}").interval)
  assert(undefined, parseExpression("{a:0}@e").interval)
  assert(undefined, parseExpression("{a:0}@f").interval)
  assert(undefined, parseExpression("{a:[0,1]l@e}").interval)
  assert(undefined, parseExpression("{a:[0,1]l@f}").interval)

  p = parseExpression('foo')
  vars.foo = parseExpression('0')
  assert(undefined, p.interval)
  delete vars.foo

  p = parseExpression('foo@e')
  vars.foo = parseExpression('0')
  assert('event', p.interval)
  delete vars.foo

  p = parseExpression('foo@f')
  vars.foo = parseExpression('0')
  assert('frame', p.interval)
  delete vars.foo

  assertApprox(0, evalParamFrame(parseExpression("[0,1]l0.1@f"),ev(0,0),0))
  assertApprox(1, evalParamFrame(parseExpression("[0,1]l0.1@f"),ev(0,0),0.1))
  assertApprox(0, evalParamFrame(parseExpression("[0,1]l0.1@f"),ev(0,0),1))

  assert(0, evalParamFrame(parseExpression("[0,1]t1@e"),ev(0,0),1))
  assert(1, evalParamFrame(parseExpression("[0,1]t1@f"),ev(0,0),1))
  assert(0, evalParamFrame(parseExpression("[0,1]l1@e"),ev(0,0),1))
  assert(1, evalParamFrame(parseExpression("[0,1]l1@f"),ev(0,0),1))
  assert(0, evalParamFrame(parseExpression("[0,1]s1@e"),ev(0,0),1))
  assert(1, evalParamFrame(parseExpression("[0,1]s1@f"),ev(0,0),1))

  let r
  p = parseExpression("[0:1]r1")
  r = evalParamFrame(p,ev(0,0),0)
  for (let i=0; i<20; i++) { assert(r, evalParamFrame(p,ev(0,0),i/20)) }
  assertNotEqual(r, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[0:1]r1@e")
  r = evalParamFrame(p,ev(0,0),0)
  for (let i=0; i<20; i++) { assert(r, evalParamFrame(p,ev(0,0),i/20)) }
  assertNotEqual(r, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[0:1]r1@f")
  e = ev(0,0)
  r = evalParamFrame(p,e,0)
  for (let i=0; i<20; i++) { assert(r, evalParamFrame(p,e,i/20)) }
  assertNotEqual(r, evalParamFrame(p,e,1))

  p = parseExpression("[0:1]e")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,6))
  assert(0, evalParamFrame(p,e,7))
  assert(0.5, evalParamFrame(p,e,7.5))
  assertApprox(1, evalParamFrame(p,e,8))
  assertApprox(1, evalParamFrame(p,e,9))

  p = parseExpression("[0:1]e2")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,6))
  assert(0, evalParamFrame(p,e,7))
  assert(0.5, evalParamFrame(p,e,8))
  assert(1, evalParamFrame(p,e,9))
  assert(1, evalParamFrame(p,e,10))

  p = parseExpression("[0,1,0]e")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,6))
  assert(0, evalParamFrame(p,e,7))
  assert(1, evalParamFrame(p,e,7.5))
  assertApprox(0, evalParamFrame(p,e,8))
  assertApprox(0, evalParamFrame(p,e,9))

  p = parseExpression("[0:1]e")
  e = { idx:0, count:7, countToTime:b=>b, dur:2 }
  assert(0, evalParamFrame(p,e,7))
  assert(0.5, evalParamFrame(p,e,8))
  assertApprox(1, evalParamFrame(p,e,9))

  p = parseExpression("[0,1,0]e")
  e = { idx:0, count:1, countToTime:b=>b, dur:2 }
  assert(0, evalParamFrame(p,e,1))
  assert(1, evalParamFrame(p,e,2))
  assertApprox(0, evalParamFrame(p,e,3))

  p = parseExpression("[1]e")
  e = { idx:0, count:1, countToTime:b=>b, dur:1 }
  assert(1, evalParamFrame(p,e,0))
  assert(1, evalParamFrame(p,e,1))
  assert(1, evalParamFrame(p,e,2))
  assert(1, evalParamFrame(p,e,3))

  p = parseExpression("[]e")
  e = { idx:0, count:1, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,0))
  assert(0, evalParamFrame(p,e,1))
  assert(0.5, evalParamFrame(p,e,1.5))
  assert(1, evalParamFrame(p,e,2))
  assert(1, evalParamFrame(p,e,3))

  p = parseExpression("[0:1]e1/2")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,6))
  assert(0, evalParamFrame(p,e,7))
  assert(0.5, evalParamFrame(p,e,7.25))
  assert(1, evalParamFrame(p,e,7.5))
  assert(1, evalParamFrame(p,e,8))
  assert(1, evalParamFrame(p,e,9))

  p = parseExpression("[0,1,2]e[2,1]")
  e = { idx:0, count:0, countToTime:b=>b, dur:3 }
  assert(0, evalParamFrame(p,e,0))
  assert(0.5, evalParamFrame(p,e,1))
  assert(1, evalParamFrame(p,e,2))
  assert(2, evalParamFrame(p,e,3))
  assert(2, evalParamFrame(p,e,4))

  p = parseExpression('[(0,2),(1,3)]e')
  e = { idx:0, count:0, countToTime:b=>b, dur:1 }
  assert([0,2], evalParamFrame(p,e,0))
  assert([0.5,2.5], evalParamFrame(p,e,1/2))
  assert([1,3], evalParamFrame(p,e,2))

  p = parseExpression("[0:1]e")
  let e1 = { idx:0, count:7, countToTime:b=>b, dur:63 }
  let e2 = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assertApprox(0.015873015873015872, evalParamFrame(p,e1,8))
  assertApprox(1, evalParamFrame(p,e2,8))

  assert(1, parseExpression("[1,0]t1")(ev(0,0),0,evalParamFrame))
  assert(0, parseExpression("[1,0]t1")(ev(1,1),1,evalParamFrame))
  assert(1, parseExpression("[1,0]l1")(ev(0,0),0,evalParamFrame))
  assert(0, parseExpression("[1,0]l1")(ev(1,1),1,evalParamFrame))

  p = parseExpression("[1000:100]e")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(550, evalParamFrame(p,e,7.5))

  let last, min, max
  p = parseExpression("[]n")
  e = ev(0,0)
  last = undefined
  for (let b= 0; b<1; b+=0.01) {
    let current = p(e,b,evalParamFrame)
    if (last === undefined) { last = current-0.01 }
    assertIn(0, 1, current)
    assertNotEqual(last, current)
    assertIn(last-0.1, last+0.1, current)
    last = current
  }
  min=1
  max=-1
  for (let b= 0; b<200; b+=0.2) {
    let current = p(e,b,evalParamFrame)
    min = Math.min(min, current)
    max = Math.max(max, current)
  }
  assertIn(0, 0.11, min)
  assertIn(0.89, 1, max)

  p = parseExpression("[-1/8:5/8]n")
  e = ev(0,0)
  last = undefined
  for (let b= 0; b<1; b+=0.01) {
    let current = p(e,b,evalParamFrame)
    if (last === undefined) { last = current-0.01 }
    assertIn(-1/8,5/8, current)
    assertNotEqual(last, current)
    assertIn(last-0.05, last+0.05, current)
    last = current
  }

  assertIn(3/8,5/8, parseExpression("[3/8:5/8]n4")(ev(0,0),0,evalParamFrame))

  p = parseExpression("[[1,5]t1:[2,6]t1]n")
  assertIn(1, 2, evalParamFrame(p,ev(0,0),0))
  assertIn(5, 6, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[1:1]r-[0:2]e")
  e = { idx:0, count:7, countToTime:b=>b, dur:1 }
  assert(1, evalParamFrame(p,e,7))
  assert(0, evalParamFrame(p,e,7.5))
  assertApprox(-1, evalParamFrame(p,e,8))

  p = parseExpression("[]r")
  for (let i=0; i<20; i++) { assertIn(0,1, p(ev(0,0),0,evalParamFrame)) }

  assert(8, parseExpression('2^3'))
  assert(18, parseExpression('2*3^2'))
  assert(36, parseExpression('(2*3)^2'))
  assert(2, parseExpression('4^1/2'))
  assert(0, parseExpression('-1^1/2'))

  vars.foo = () => 5
  vars.foo.isVarFunction = true
  assert(5, evalParamFrame(parseExpression('foo'),ev(0,0),0))
  delete vars.foo

  vars.foo = () => 5
  vars.foo.isVarFunction = true
  assert(5, evalParamFrame(parseExpression('foo{}'),ev(0,0),0))
  delete vars.foo

  vars.foo = ({value}) => value
  vars.foo.isVarFunction = true
  assert(5, evalParamFrame(parseExpression('foo{5}'),ev(0,0),0))
  delete vars.foo

  vars.foo = ({value}) => value
  vars.foo.isVarFunction = true
  assert(7, parseExpression('foo{5}+2')(ev(0,0),0,evalParamFrame))
  delete vars.foo

  vars.foo = ({value}) => value
  vars.foo.isVarFunction = true
  assert(6, evalParamFrame(parseExpression('  foo  {  x:3, 6 }  '),ev(0,0),0))
  delete vars.foo

  assert('event', parseExpression("[0,24]r").interval)
  assert('event', parseExpression("[0:24]r").interval)
  assert('frame', parseExpression("[0,24]e").interval)
  assert('frame', parseExpression("[0,[0,24]e]r").interval)
  assert('frame', parseExpression("[0,[0,24]e]r1").interval)
  assert('frame', parseExpression("[0,[0:24]e]r").interval)
  assert('frame', parseExpression("[0,[0:24]e]r1").interval)
  assert('frame', parseExpression("[0:[0,24]e]r").interval)
  assert('frame', parseExpression("[0:[0,24]e]r1").interval)
  assert('frame', parseExpression("[0:[0:24]e]r").interval)
  assert('frame', parseExpression("[0:[0:24]e]r1").interval)
  assert('frame', parseExpression("[[0:24]e:0]r").interval)
  assert('frame', parseExpression("[[0:24]e:0]r1").interval)
  assert('frame', parseExpression("[0,[0,24]r]e").interval)
  assert('event', parseExpression("[0,[0,24]r]e@e").interval)
  assert('event', parseExpression("[0,[0,24]e]r@e").interval)
  assert('frame', parseExpression("[0,[0,24]r@e]e").interval)
  assert('event', parseExpression("[0,[0,24]e@e]r").interval)
  assert('frame', parseExpression("[0,24]r@f").interval)
  assert('frame', parseExpression("[0,[0,24]e]n").interval)
  assert('frame', parseExpression("[0,[0,24]n]e").interval)
  assert('event', parseExpression("[0,[0,24]e]n@e").interval)
  assert('event', parseExpression("[0,[0,24]n]e@e").interval)
  assert('frame', parseExpression("[0,[0,24]e]t").interval)
  assert('frame', parseExpression("[0,[0,24]t]e").interval)
  assert('event', parseExpression("[0,[0,24]e]t@e").interval)
  assert('event', parseExpression("[0,[0,24]t]e@e").interval)
  assert('frame', parseExpression("[0,[0,24]e]l").interval)
  assert('frame', parseExpression("[0,[0,24]l]e").interval)
  assert('event', parseExpression("[0,[0,24]e]l@e").interval)
  assert('event', parseExpression("[0,[0,24]l]e@e").interval)
  assert('frame', parseExpression("[0,[0,24]e]s").interval)
  assert('frame', parseExpression("[0,[0,24]s]e").interval)
  assert('event', parseExpression("[0,[0,24]e]s@e").interval)
  assert('event', parseExpression("[0,[0,24]s]e@e").interval)
  assert(undefined, parseExpression("[0,[0,24]e]").interval)
  assert('frame', parseExpression("[0,[0,24]]e").interval)
  assert('event', parseExpression("[0,[0,24]e]@e").interval)
  assert('frame', parseExpression("[0,[0,24]e]@f").interval)
  assert('frame', parseExpression("[0.1,(0.1,5)]t1/4@f").interval)
  assert('frame', parseExpression("[0.1,(0.1,5)]l1/4@f").interval)
  assert('frame', parseExpression("[0.1,(0.1,5)]s1/4@f").interval)
  assert('frame', parseExpression("[0.1,(0.1,5)]e").interval)
  assert('frame', parseExpression("[]r@f").interval)
  assert('event', parseExpression("[]r").interval)
  assert('event', parseExpression("[]r1").interval)
  assert('event', parseExpression("[]r{seed:1}").interval)
  assert('event', parseExpression("[]r{seed:1+2}").interval)
  assert('event', parseExpression("[]r{seed:[]r}").interval)
  assert('frame', parseExpression("[]r{seed:[]e}").interval)
  assert('event', parseExpression("[]r{seed:1,per:1}").interval)
  assert('frame', parseExpression("[]r{seed:1,per:[]e}").interval)

  assert([0,0], evalParamFrame(parseExpression("[0,(0,0)]n@f"),ev(0,0),0,evalParamFrame))
  assert('frame', parseExpression("[0.1,(0.1,5)]n@f").interval)

  assert([0,0], evalParamFrame(parseExpression("[(0,0),(0,0)]r@f"), ev(0,0),0,evalParamFrame))
  assert('frame', parseExpression("[0.1,(0.1,5)]r@f").interval)

  assert({x:[1,2]}, parseExpression("{x:(1,2)}"))

  assert([1,2], parseExpression("((1,2))"))
  assert([1,[2,3]], parseExpression("(1,(2,3))"))
  assert([[1,2],3], parseExpression("((1,2),3))"))

  assert([{x:0},{x:[1,2]}], parseExpression("({x:0},{x:(1,2)})"))
  assert([{x:1},{x:2}], evalParamFrame(parseExpression("{x:(1,2)}"), ev(0,0),0))
  assert([{x:0},{x:1},{x:2}], evalParamFrame(parseExpression("({x:0},{x:(1,2)})"), ev(0,0),0))


  vars['green'] = parseExpression('{r:0,g:0.8,b:0,a:1}')
  vars['blue'] = parseExpression('{r:0,g:0.6,b:1,a:1}')
  p = parseExpression("[green:blue]r")
  r = evalParamFrame(p,ev(0,0),0)
  assert(0, r.r)
  assertIn(0, 1, r.g)
  assertIn(0, 1, r.b)
  assert(1, r.a)

  vars.foo = parseExpression("1")
  p = parseExpression("[]r{seed:foo}")
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  delete vars.foo

  p = parseExpression("[]r{seed:[1]r4,per:1}")
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  assert(0.3853306171949953, evalParamFrame(p,ev(1,1),1))
  assert(0.3853306171949953, evalParamFrame(p,ev(2,2),2))

  vars.red = parseExpression("{r:1}")
  vars.green = parseExpression("{g:1}")
  p = parseExpression("[red,green]l1")
  assert({g:1}, evalParamFrame(p,ev(1,1),1))
  assert({r:1/2,g:1/2}, evalParamFrame(p,ev(1,1/2),1/2))
  delete vars.red
  delete vars.green

  p = parseExpression("[0,1]t1{per:1}")
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[0,1]l1{per:1}")
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[0,1]s1{per:1}")
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))

  p = parseExpression("[0:1]e{per:1/2}")
  e = { idx:0, count:0, countToTime:b=>b, dur:1 }
  assert(0, evalParamFrame(p,e,0))
  assert(1/4, evalParamFrame(p,e,1/4))
  assert(0, evalParamFrame(p,e,1/2))
  assert(1/4, evalParamFrame(p,e,3/4))

  p = parseExpression("[0,1]{per:1}")
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1)) // idx not affected by per

  p = parseExpression('(1,2){per:1}')
  assert([1,2], evalParamFrame(p,ev(0,0),0))

  p = parseExpression('{foo:2}{per:1}')
  assert({foo:2}, evalParamFrame(p,ev(0,0),0))

  p = parseExpression('5{per:1}')
  assert(5, evalParamFrame(p,ev(0,0),0))

  p = parseExpression("'foo'{per:1}")
  assert('foo', evalParamFrame(p,ev(0,0),0))

  vars.foo = parseExpression('[0,1]t1@f')
  p = parseExpression('foo{per:1}')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  delete vars.foo

  p = parseExpression('[0,1]t1{per:1}@e')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))

  vars.foo = parseExpression('[0,1]t1{per:1}@e')
  p = parseExpression('foo')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  delete vars.foo

  vars.foo = parseExpression('[0,1]t1@e')
  p = parseExpression('foo{per:1}')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  delete vars.foo

  p = parseExpression('5{per:2,0:1}')
  assert(1, evalParamFrame(p,ev(0,0),0))
  assert(5, evalParamFrame(p,ev(1,1),1))
  assert(1, evalParamFrame(p,ev(2,2),2))
  assert(5, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0:1]r{seed:1,per:2}')
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  assert(0.8534541970584542, evalParamFrame(p,ev(1,1),1))
  assert(0.3853306171949953, evalParamFrame(p,ev(2,2),2))
  assert(0.8534541970584542, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0:1]r{seed:[1,100],per:1}')
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  assert(0.19610000611282885, evalParamFrame(p,ev(1,1),1))
  assert(0.3853306171949953, evalParamFrame(p,ev(2,2),2))
  assert(0.19610000611282885, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('rand')
  assertNumber(evalParamFrame(p,ev(0,0),0))

  p = parseExpression('rand{seed:[1,100]t1,per:1}')
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  assert(0.19610000611282885, evalParamFrame(p,ev(1,1),1))
  assert(0.3853306171949953, evalParamFrame(p,ev(2,2),2))
  assert(0.19610000611282885, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[0:1]r{seed:[1,100]t1,per:1}')
  assert(0.3853306171949953, evalParamFrame(p,ev(0,0),0))
  assert(0.19610000611282885, evalParamFrame(p,ev(1,1),1))
  assert(0.3853306171949953, evalParamFrame(p,ev(2,2),2))
  assert(0.19610000611282885, evalParamFrame(p,ev(3,3),3))

  assert(1, evalParamFrame(parseExpression('(1,2).0'),ev(0,0),0))
  assert(2, evalParamFrame(parseExpression('(1,2).1'),ev(0,0),0))
  assert(1, evalParamFrame(parseExpression('(1,2).2'),ev(0,0),0))
  assert(1, evalParamFrame(parseExpression('(1,2).(0.8)'),ev(0,0),0))
  assert(1, evalParamFrame(parseExpression(' ( 1 , 2 )  . 0  @e'),ev(0,0),0))

  p = parseExpression('([3,4]t1,2).0')
  assert(3, evalParamFrame(p,ev(0,0),0))
  assert(4, evalParamFrame(p,ev(1,1),1))

  p = parseExpression('(1,2).[0,1]t1')
  assert(1, evalParamFrame(p,ev(0,0),0))
  assert(2, evalParamFrame(p,ev(1,1),1))

  p = parseExpression('(1,2){per:2,0:5}@f.0')
  assert(5, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(5, evalParamFrame(p,ev(2,2),2))
  assert(1, evalParamFrame(p,ev(3,3),3))

  p = parseExpression('[[1,2]t2]r{seed:0,per:1}')
  assert(1, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(2, evalParamFrame(p,ev(2,2),2))
  assert(2, evalParamFrame(p,ev(3,3),3))
  assert(1, evalParamFrame(p,ev(4,4),4))

  p = parseExpression('[0,[2,4,7]t4]l2{per:4}')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(1, evalParamFrame(p,ev(1,1),1))
  assert(2, evalParamFrame(p,ev(2,2),2))
  assert(1, evalParamFrame(p,ev(3,3),3))
  assert(0, evalParamFrame(p,ev(4,4),4))
  assert(4, evalParamFrame(p,ev(6,6),6))
  assert(0, evalParamFrame(p,ev(8,8),8))
  assert(7, evalParamFrame(p,ev(10,10),10))

  assert(1, evalParamFrame(parseExpression('[1]r{}'),ev(0,0),0))

  assert(0, evalParamFrame(parseExpression('().max'),ev(0,0),0))
  assert(3, evalParamFrame(parseExpression('(1,2,3).max'),ev(0,0),0))
  assert(3, evalParamFrame(parseExpression('(1,2,[3,4]t1).max'),ev(0,0),0))
  assert(4, evalParamFrame(parseExpression('(1,2,[3,4]t1).max'),ev(1,1),1))
  assert(3, evalParamFrame(parseExpression('(1,(2,3)).max'),ev(0,0),0))

  assert('frame', parseExpression('(0,[1,2]l1/2@f)').interval)
  assert('frame', parseExpression('(0,[1,2]l1/2@f).max').interval)

  assert('foo', evalParamFrame(parseExpression('foo'),ev(0,0),0))
  assert('max', evalParamFrame(parseExpression('max'),ev(0,0),0))
  assert('min', evalParamFrame(parseExpression('min'),ev(0,0),0))

  assert(1, evalParamFrame(parseExpression('[(1,2),(3,4)]t1 .0'),ev(0,0),0))
  assert(3, evalParamFrame(parseExpression('[(1,2),(3,4)]t1 .0'),ev(1,1),1))
  assert(2, evalParamFrame(parseExpression('[(1,2),(3,4)]t1 .1'),ev(0,0),0))
  assert(4, evalParamFrame(parseExpression('[(1,2),(3,4)]t1 .1'),ev(1,1),1))
 
  vars.foo = parseExpression('3')
  p = parseExpression('(1,(2,foo))')
  assert([1,2,3], evalParamFrame(p,ev(0,0),0))
  delete vars.foo

  assert(2, evalParamFrame(parseExpression("{foo:2}.foo"),ev(0,0),0))
  assert(3, evalParamFrame(parseExpression("{foo:[2:3]t1}.foo"),ev(1,1),1))
  assert(2, evalParamFrame(parseExpression("{foo:2,bar:3}.['foo','bar']t1"),ev(0,0),0))
  assert(3, evalParamFrame(parseExpression("{foo:2,bar:3}.['foo','bar']t1"),ev(1,1),1))

  assert({foo:2,bar:3}, evalParamFrame(parseExpression("{foo:2,bar:3}.max"),ev(0,0),0))

  vars.e = 1
  p = parseExpression('e')
  assert(1, p({},0,(v)=>v))
  delete vars.e

  assert(0, evalParamFrame(parseExpression("[0,1]t1/4{per:1}@f"),ev(0,0,1),0))
  assert(1, evalParamFrame(parseExpression("[0,1]t1/4{per:1}@f"),ev(0,0,1),1/4))
  assert(0, evalParamFrame(parseExpression("[0,1]t1/4{per:1}@f"),ev(0,0,1),1/2))
  assert(1, evalParamFrame(parseExpression("[0,1]t1/4{per:1}@f"),ev(0,1,1),3/4))

  assert(0, evalParamFrame(parseExpression("[0,1]e"),ev(0,0,1),0))
  assert(1/4, evalParamFrame(parseExpression("[0,1]e"),ev(0,0,1),1/4))
  assert(1/2, evalParamFrame(parseExpression("[0,1]e"),ev(0,0,1),1/2))
  assert(3/4, evalParamFrame(parseExpression("[0,1]e"),ev(0,0,1),3/4))
  assert(0, evalParamFrame(parseExpression("[0,1]e"),ev(0,1,1),1))

  assert(0, evalParamFrame(parseExpression("[0,1]e{per:1}"),ev(0,0,1),0))
  assert(1/4, evalParamFrame(parseExpression("[0,1]e{per:1}"),ev(0,0,1),1/4))
  assert(1/2, evalParamFrame(parseExpression("[0,1]e{per:1}"),ev(0,0,1),1/2))
  assert(3/4, evalParamFrame(parseExpression("[0,1]e{per:1}"),ev(0,0,1),3/4))
  assert(0, evalParamFrame(parseExpression("[0,1]e{per:1}"),ev(0,1,1),1))

  assert([0,0], evalParamFrame(parseExpression("[0,2,3]t1{per:(1,2)}"),ev(0,0,1),0))
  assert([0,2], evalParamFrame(parseExpression("[0,2,3]t1{per:(1,2)}"),ev(0,1,1),1))
  assert([0,0], evalParamFrame(parseExpression("[0,2,3]t1{per:(1,2)}"),ev(0,2,1),2))

  assert(0.8534541970584542, evalParamFrame(parseExpression("[0:1]r{per:1,seed:0}"),ev(0,0,1),0))
  assert(0.24364092224277556, evalParamFrame(parseExpression("[0:1]r{per:1,seed:10}"),ev(0,0,1),0))
  assert([0.8534541970584542, 0.24364092224277556], evalParamFrame(parseExpression("[0:1]r{per:1,seed:(0,10)}"),ev(0,0,1),0))

  assert(0.1989616905192142, evalParamFrame(parseExpression("[0:1]n{per:2,seed:0}"),ev(0,1,1),1))
  assert(0.31159096606000625, evalParamFrame(parseExpression("[0:1]n{per:2,seed:10}"),ev(0,1,1),1))
  assert([0.1989616905192142, 0.31159096606000625], evalParamFrame(parseExpression("[0:1]n{per:2,seed:(0,10)}"),ev(0,1,1),1))

  p = parseExpression('([0:1]l4@f){per:1}')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  assert(0, evalParamFrame(p,ev(2,2),2))

  assert(100, evalParamFrame(parseExpression("[0:1]l4{per:4,0:100}@f"),ev(0,0,4),0))
  assert(1/4, evalParamFrame(parseExpression("[0:1]l4{per:4,0:100}@f"),ev(0,0,4),1))

  assert(64, evalParamFrame(parseExpression("2^3^2"),ev(0,0,0),0))
  assert(2, evalParamFrame(parseExpression("{a:{b:2}}.a.b"),ev(0,0,0),0))
  assert(2, evalParamFrame(parseExpression("{a:2} . a"),ev(0,0,0),0))
  assert([1,2], evalParamFrame(parseExpression('(1,2,3,4).(0,1)'),ev(0,0),0))

  p = parseExpression('(1,2,3).( 0, [1,2]t1 )')
  assert([1,2], evalParamFrame(p,ev(0,0),0))
  assert([1,3], evalParamFrame(p,ev(1,1),1))

  p = parseExpression('[0:1]l4{per:1}@f')
  assert(0, evalParamFrame(p,ev(0,0),0))
  assert(0, evalParamFrame(p,ev(1,1),1))
  assert(0, evalParamFrame(p,ev(2,2),2))

  assert(2, evalParamFrame(parseExpression("max{2}"),ev(0,0,0),0))
  assert(2, evalParamFrame(parseExpression("2 .max"),ev(0,0,0),0))
  assert(2, evalParamFrame(parseExpression("(1,2).max"),ev(0,0,0),0))
  assert(2, evalParamFrame(parseExpression("max{1,2}"),ev(0,0,0),0))
  assert([1,2], evalParamFrame(parseExpression("max{(1,2)}"),ev(0,0,0),0))

  assert({value:{a:1},b:2}, evalParamFrame(parseExpression("{{a:1},b:2}"),ev(0,0,0),0))
  assert({value:440,q:50}, evalParamFrame(parseExpression("{max{440},q:50}"),ev(0,0,0),0))

  assert({value:4,rotate:1}, evalParamFrame(parseExpression("{4,rotate:1}"),ev(0,0,0),0))
  assert({value:4,rotate:2}, evalParamFrame(parseExpression("{4,rotate:max{1,2}}"),ev(0,0,0),0))

  vars._time = (args,e,b)=>b
  vars._time.isVarFunction = true
  assert(1, evalParamFrame(parseExpression("_time"),ev(0,0,4),1))
  assert(2, evalParamFrame(parseExpression("[0:4,4:4]{2}"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("[0:4,4:4]{_time}"),ev(2,2,4),2))
  assert(0, evalParamFrame(parseExpression("[0:4,4:4]{_time,per:1}"),ev(2,2,4),2))
  assert(0, evalParamFrame(parseExpression("[0:4,4:4]{_time{per:1}}"),ev(2,2,4),2))
  assert(0, evalParamFrame(parseExpression("[0:4]l4{per:1}@f"),ev(2,2,4),2))
  delete vars._time

  p = parseExpression("[1:2]e")
  assert(1, evalParamFrame(p,ev(0,0,1),0))
  assert(3/2, evalParamFrame(p,ev(0,0,1),1/2))

  p = parseExpression("[1:2]e@e")
  assert(1, evalParamFrame(p,ev(0,0,1),0))
  assert(1, evalParamFrame(p,ev(0,0,1),1/2))

  p = parseExpression("([1:2]e)@e")
  assert(1, evalParamFrame(p,ev(0,0,1),0))
  assert(1, evalParamFrame(p,ev(0,0,1),1/2))

  let evt = (t,c,d) => {return{idx:0,count:c||0,dur:d||1,_time:t||1,voice:0,beat:{duration:(t||1)/(c||1)}}}
  assertIsDifferentEveryTime(() => evalParamFrame(parseExpression("rand"), ev(), 0))

  p = parseExpression("rand{seed:1}")
  assertApprox(0.385, evalParamFrame(p, evt(), 0))
  assertIsSameEveryTime(() => evalParamFrame(p, evt(), 0))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, evt(), i/1200))

  p = parseExpression("rand{seed:2}")
  assertApprox(0.385, evalParamFrame(p, evt(), 1))

  p = parseExpression("rand{step:1}")
  e = evt()
  assertIsSameEveryTime((x) => evalParamFrame(p, e, 0+x))
  assertIsSameEveryTime((x) => evalParamFrame(p, e, 1+x))
  assertIsSameEveryTime((x) => evalParamFrame(p, e, 2+x))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, e, i))

  p = parseExpression("rand@e")
  e = evt()
  assertIsSameEveryTime((x) => evalParamFrame(p, e, 0+x))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, evt(i,i,1), i))

  p = parseExpression("rand{step:2}@e")
  e = evt()
  assertIsSameEveryTime((x) => evalParamFrame(p, e, 0+x))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, evt(i*2,i*2,1), i*2))

  p = parseExpression("rand{seed:1}@e")
  assertApprox(0.385, evalParamFrame(p, evt(), 0))
  assertIsSameEveryTime((x) => evalParamFrame(p, evt(0,0,1), 0+x))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, evt(i*2,i*2,1), i*2))

  p = parseExpression("rand{per:1}")
  e = evt()
  assertIsDifferentEveryTime((i) => evalParamFrame(p, e, i/1200))
  assert(evalParamFrame(p, e, 0), evalParamFrame(p, e, 1))
  assert(evalParamFrame(p, e, 1), evalParamFrame(p, e, 2))

  e = ev(0,0)
  p = parseExpression("[]r")
  r = evalParamFrame(p,e,0)
  assert(r, evalParamFrame(p,e,Math.random()))
  assertNotEqual(r, evalParamFrame(p,ev(0,0),0)) // different values for new events

  p = parseExpression("[]r2")
  assertIsSameEveryTime((x) => evalParamFrame(p, evt(0,0,1), 0+x*2))
  assertIsDifferentEveryTime((i) => evalParamFrame(p, evt(i*2,i*2,1), i*2))
  
  assert(1/2, evalParamFrame(parseExpression("[0:/1,1]{1/2}"), evt(), 0))
  assert(1/2, evalParamFrame(parseExpression("[0:/,1]{1/2}"), evt(), 0))
  assert(1/2, evalParamFrame(parseExpression("[0:/4,1]{2}"), evt(), 0))
  assert(1/2, evalParamFrame(parseExpression(" [ 0 :/ 4, 1 ] { 2 } "), evt(), 0))

  // Bracket-level default interpolator/size: [1,2]:iN applies to every segment that doesn't set its own.
  // Step interpolator (_) holds at the segment's start value, so it distinguishes a defaulted interpolator
  // from the function form's built-in linear fallback.
  assert(0, evalParamFrame(parseExpression("[0,4]:_4{2}"), evt(), 0)) // == [0:_4,4:_4]; p=2 in seg0 (step) => 0
  assert(4, evalParamFrame(parseExpression("[0,4]:_4{5}"), evt(), 0)) // p=5 in seg1 (step) => 4
  assert(0, evalParamFrame(parseExpression("[0:_4,4:_4]{2}"), evt(), 0)) // explicit equivalent
  assert(4, evalParamFrame(parseExpression("[0:_4,4:_4]{5}"), evt(), 0))
  // Per-field merge: [0,4:2]:_4 == [0:_4,4:_2] (seg1 keeps its size 2 but still inherits the '_' interpolator)
  assert(0, evalParamFrame(parseExpression("[0,4:2]:_4{2}"), evt(), 0)) // seg0 step => 0
  assert(4, evalParamFrame(parseExpression("[0,4:2]:_4{5}"), evt(), 0)) // p=5 in seg1 [4,6) step => 4
  assert(4, evalParamFrame(parseExpression("[0:_4,4:_2]{5}"), evt(), 0)) // explicit equivalent
  // Per-segment override wins: [0,4:/1]:_4 == [0:_4,4:/1] (seg1's own linear + size 1 beats the default)
  assert(0, evalParamFrame(parseExpression("[0,4:/1]:_4{2}"), evt(), 0)) // seg0 step => 0
  assert(2, evalParamFrame(parseExpression("[0,4:/1]:_4{4.5}"), evt(), 0)) // seg1 linear 4->0 over size 1, half way => 2
  assert(2, evalParamFrame(parseExpression("[0:_4,4:/1]{4.5}"), evt(), 0)) // explicit equivalent
  // Regression: nested-array range endpoints still parse (the ':' is the range separator, not a default)
  assertIn(10, 19, evalParamFrame(parseExpression("[[0,10]:[9,19]]r"), ev(1), 1))

  p = parseExpression("[1:/4,2]{2}")
  assert(3/2, evalParamFrame(p, evt(), 0))
  assertIsSameEveryTime((x) => evalParamFrame(p, evt(), 0+x*2))

  p = parseExpression("[ (1,2).1 ]{0}")
  assert(2, evalParamFrame(p, evt(0,0,1), 0))
  assert(2, evalParamFrame(p, evt(1,1,1), 1))

  p = parseExpression("[ [1,2]t1 ]{0}")
  assert(1, evalParamFrame(p, evt(0,0,1), 0))
  assert(2, evalParamFrame(p, evt(1,1,1), 1))
  assert(1, evalParamFrame(p, evt(2,2,1), 2))

  p = parseExpression("[ [1,2]t1/4@f ]{0}")
  assert(1, evalParamFrame(p, evt(0,0,1), 0))
  assert(2, evalParamFrame(p, evt(0,0,1), 1/4))
  assert(1, evalParamFrame(p, evt(0,0,1), 1/2))
  assert(1, evalParamFrame(p, evt(1,1,1), 1))
  
  p = parseExpression("[2,3]{ (0,1).3 }")
  assert(3, evalParamFrame(p, evt(0,0,1), 0))
  assert(3, evalParamFrame(p, evt(1,1,1), 1))
  
  p = parseExpression("[2,3]{ [0,1]t1 }")
  assert(2, evalParamFrame(p, evt(0,0,1), 0))
  assert(3, evalParamFrame(p, evt(1,1,1), 1))
  assert(2, evalParamFrame(p, evt(2,2,1), 2))
  
  p = parseExpression("[2,3]{ [0,1]t1/4@f }")
  assert(2, evalParamFrame(p, evt(0,0,1), 0))
  assert(3, evalParamFrame(p, evt(0,0,1), 1/4))
  assert(2, evalParamFrame(p, evt(0,0,1), 1/2))
  assert(2, evalParamFrame(p, evt(1,1,1), 1))
  
  p = parseExpression("[0:/3,3:\\1]t")
  assert(0, evalParamFrame(p, evt(0,0,1), 0))
  assert(1, evalParamFrame(p, evt(1,1,1), 1))
  assert(2, evalParamFrame(p, evt(2,2,1), 2))
  assert(3, evalParamFrame(p, evt(3,3,1), 3))
  assert(0, evalParamFrame(p, evt(4,4,1), 4))

  p = parseExpression("[0:!1,1:!1]l@f")
  assert(0, evalParamFrame(p, evt(0,0,2), 0))
  assertApprox(0.982, evalParamFrame(p, evt(0,0,2), 1/2))
  assert(1, evalParamFrame(p, evt(0,0,2), 1))
  assertApprox(0.018, evalParamFrame(p, evt(0,0,2), 3/2))

  p = parseExpression("[0:^,1:^]t1@f")
  assert(0, evalParamFrame(p, evt(0,0,2), 0))
  assertApprox(1/4, evalParamFrame(p, evt(0,0,2), 1/2))
  assert(1, evalParamFrame(p, evt(0,0,2), 1))
  assertApprox(3/4, evalParamFrame(p, evt(0,0,2), 3/2))

  p = parseExpression("[0:^3:1,1:^3:1]t@f")
  assert(0, evalParamFrame(p, evt(0,0,2), 0))
  assertApprox(1/8, evalParamFrame(p, evt(0,0,2), 1/2))
  assert(1, evalParamFrame(p, evt(0,0,2), 1))
  assertApprox(7/8, evalParamFrame(p, evt(0,0,2), 3/2))

  p = parseExpression("[0:3,3:1]l")
  assert(0, evalParamFrame(p, evt(0,0,1), 0))
  assert(1, evalParamFrame(p, evt(1,1,1), 1))
  assert(2, evalParamFrame(p, evt(2,2,1), 2))
  assert(3, evalParamFrame(p, evt(3,3,1), 3))
  assert(0, evalParamFrame(p, evt(4,4,1), 4))

  p = parseExpression("[0:/3,3:1]s")
  assert(0, evalParamFrame(p, evt(0,0,1), 0))
  assert(1, evalParamFrame(p, evt(1,1,1), 1))
  assert(2, evalParamFrame(p, evt(2,2,1), 2))
  assert(3, evalParamFrame(p, evt(3,3,1), 3))
  assert(0, evalParamFrame(p, evt(4,4,1), 4))

  p = parseExpression("[0:3,3]e")
  e = ev(0,0,4)
  assert(0, evalParamFrame(p, e, 0))
  assert(1, evalParamFrame(p, e, 1))
  assert(2, evalParamFrame(p, e, 2))
  assert(3, evalParamFrame(p, e, 3))
  assert(3, evalParamFrame(p, e, 4))

  p = parseExpression("[0:0,0:0,0:0,0:0,0:0,1:1]r")
  assertNotEqual(0, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("[(),2]t1")
  assert([], evalParamFrame(p, ev(0,0,1), 0))
  assert(2, evalParamFrame(p, ev(1,1,1), 1))

  p = parseExpression("(1,2).time")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(1, evalParamFrame(p, ev(0,0,1), 0.1))
  assert(2, evalParamFrame(p, ev(1,1,1), 1))
  assert(2, evalParamFrame(p, ev(1,1,1), 1.1))
  assert(1, evalParamFrame(p, ev(2,2,1), 2))

  p = parseExpression("(1,2).time{per:1}")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(1, evalParamFrame(p, ev(1,1,1), 1))
 
  p = parseExpression("(1,1).(rand*999)")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("(1,2,3).rand")
  assertIn(1,3, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("(1,2,3,4).rand{seed:1}")
  assert(2, evalParamFrame(p, ev(0,0,1), 0))
  assert(4, evalParamFrame(p, ev(0,0,1), 1))
  assert(2, evalParamFrame(p, ev(0,0,1), 2))
  assert(1, evalParamFrame(p, ev(0,0,1), 3))

  p = parseExpression("rand{1,2,3}")
  assertIn(1,3, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("rand{1,2,3,4,seed:1}")
  assert(2, evalParamFrame(p, ev(0,0,1), 0))
  assert(4, evalParamFrame(p, ev(0,0,1), 1))
  assert(2, evalParamFrame(p, ev(0,0,1), 2))
  assert(1, evalParamFrame(p, ev(0,0,1), 3))

  p = parseExpression("rand{[2,3]t1/2@f}")
  assert(2, evalParamFrame(p, ev(0,0,1), 0))
  assert(3, evalParamFrame(p, ev(0,0,1), 1/2))
  assert(2, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("(1,2,3).(rand+1)")
  assert(2, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("({g:1}*p.foo.max).g") // player p does not exist, so this should give 0
  assert(0, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("({g:1}*0.max).g")
  assert(0, evalParamFrame(p, ev(0,0,1), 0))

  p = parseExpression("2*[0:/1,1:/4,0:3]e -1")
  assert(-1, evalParamFrame(p, ev(0,0,8), 0))
  assert(1, evalParamFrame(p, ev(0,0,8), 1))
  assert(0, evalParamFrame(p, ev(0,0,8), 3))
  assert(-1, evalParamFrame(p, ev(0,0,8), 5))
  assert(-1, evalParamFrame(p, ev(0,0,8), 7))

  assert({value:0,'#':1}, evalParamFrame(parseExpression("0#"),ev(0,0),0))
  assert({value:2,b:1,_units:'b'}, evalParamFrame(parseExpression("2b"),ev(0,0),0))
  assert({value:0.15,_units:'s'}, evalParamFrame(parseExpression("0.15s"),ev(0,0),0))
  assert({value:0.15,_units:'s'}, evalParamFrame(parseExpression("150ms"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("150hz"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("50hz*3"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("3*50hz"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("[150hz]r"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("3*[50hz]r"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("100+50hz"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("100hz+50"),ev(0,0),0))
  assert({value:150,_units:'hz'}, evalParamFrame(parseExpression("100hz+50hz"),ev(0,0),0))

  assert(1, evalParamFrame(parseExpression("[0:1,1:1]t@f"),ev(0,0),1.1))
  assert(0, evalParamFrame(parseExpression("[0:1s,1:1s]t@f"),ev(0,0),1.1))
  assert(0, evalParamFrame(parseExpression("[0:_0.1s,1:_0.1s,0]e"),ev(0,0),0.09*110/60))
  assert(1, evalParamFrame(parseExpression("[0:_0.1s,1:_0.1s,0]e"),ev(0,0),0.11*110/60))
  assert(1, evalParamFrame(parseExpression("[0:_0.1s,1:_0.1s,0]e"),ev(0,0),0.19*110/60))
  assert(0, evalParamFrame(parseExpression("[0:_0.1s,1:_0.1s,0]e"),ev(0,0),0.21*110/60))

  p = parseExpression("[{10}]t1 * [2]t1@f")
  e = ev(0,0,1)
  assert({value:20}, evalParamFrame(p, e, 0))
  assert({value:20}, evalParamFrame(p, e, 0)) // Should stay the same, obviously, but it didn't :-)

  let sInBeats = (t) => t*110/60
  p = parseExpression("[1,2]t100ms@f")
  assert(1, evalParamFrame(p, ev(0,0,1), sInBeats(0)))
  assert(2, evalParamFrame(p, ev(0,0,1), sInBeats(0.1)))
  assert(1, evalParamFrame(p, ev(0,0,1), sInBeats(0.2)))

  p = parseExpression("[1,2]t[100ms,200ms]@f")
  assert(1, evalParamFrame(p, ev(0,0,1), sInBeats(0)))
  assert(2, evalParamFrame(p, ev(0,0,1), sInBeats(0.1)))
  assert(2, evalParamFrame(p, ev(0,0,1), sInBeats(0.2)))
  assert(1, evalParamFrame(p, ev(0,0,1), sInBeats(0.3)))

  p = parseExpression("[0:1,1:0]l{step:300ms}@f")
  assert(0, evalParamFrame(p, ev(0,0,1), sInBeats(0)))
  assert(0, evalParamFrame(p, ev(0,0,1), sInBeats(0.1)))
  assert(0, evalParamFrame(p, ev(0,0,1), sInBeats(0.2)))
  assert(0.55, evalParamFrame(p, ev(0,0,1), sInBeats(0.3)))

  p = parseExpression("[0:1,1:0]l{per:300ms}@f")
  assert(0, evalParamFrame(p, ev(0,0,1), sInBeats(0)))
  assert(0.55/3, evalParamFrame(p, ev(0,0,1), sInBeats(0.1)))
  assert(0.55*2/3, evalParamFrame(p, ev(0,0,1), sInBeats(0.2)))
  assert(0, evalParamFrame(p, ev(0,0,1), sInBeats(0.3)))

  p = parseExpression("[1,2]{[0,1]t1@f}")
  e = ev(0,0,1)
  assert(1, evalParamFrame(p, e, 0))
  assert(2, evalParamFrame(p, e, 1))

  vars.foo = parseExpression('[0,1]t1@f')
  p = parseExpression("[1,2]{foo}")
  e = ev(0,0,1)
  assert(1, evalParamFrame(p, e, 0))
  assert(2, evalParamFrame(p, e, 1))
  delete vars.foo

  p = parseExpression("[1,2]{time}")
  e = ev(0,0,1)
  assert(1, evalParamFrame(p, e, 0))
  assert(2, evalParamFrame(p, e, 1))

  p = parseExpression("this.time")
  e = ev(0,0,1)
  assert(0, evalParamFrame(p, e, 0))
  assert(1, evalParamFrame(p, e, 1))
  assert(2, evalParamFrame(p, e, 2))

  p = parseExpression("[1,2]{this.time}")
  e = ev(0,0,1)
  assert(1, evalParamFrame(p, e, 0))
  assert(2, evalParamFrame(p, e, 1))
  assert(1, evalParamFrame(p, e, 2))

  p = parseExpression("[1:_[1,2],2:_1]{time}")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(1, evalParamFrame(p, ev(1,0,1), 1))
  assert(1, evalParamFrame(p, ev(2,0,1), 2))
  assert(1, evalParamFrame(p, ev(3,0,1), 3))
  assert(1, evalParamFrame(p, ev(4,0,1), 4))
  assert(2, evalParamFrame(p, ev(5,0,1), 5))
  assert(1, evalParamFrame(p, ev(6,0,1), 6))
  assert(1, evalParamFrame(p, ev(7,0,1), 7))

  p = parseExpression("[1:_[2,1],2:_1]{time}")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(2, evalParamFrame(p, ev(1,0,1), 1))
  assert(2, evalParamFrame(p, ev(2,0,1), 2))
  assert(2, evalParamFrame(p, ev(3,0,1), 3))
  assert(1, evalParamFrame(p, ev(4,0,1), 4))
  assert(2, evalParamFrame(p, ev(5,0,1), 5))
  assert(1, evalParamFrame(p, ev(6,0,1), 6))
  assert(2, evalParamFrame(p, ev(7,0,1), 7))

  p = parseExpression("[1:_[1,2],2:_1]{this.time}")
  assert(1, evalParamFrame(p, ev(0,4,1), 4+0))
  assert(1, evalParamFrame(p, ev(1,4,1), 4+1))
  assert(1, evalParamFrame(p, ev(2,4,1), 4+2))
  assert(1, evalParamFrame(p, ev(3,4,1), 4+3))
  assert(1, evalParamFrame(p, ev(4,4,1), 4+4))
  assert(2, evalParamFrame(p, ev(5,4,1), 4+5))
  assert(1, evalParamFrame(p, ev(6,4,1), 4+6))
  assert(1, evalParamFrame(p, ev(7,4,1), 4+7))

  p = parseExpression("[1:[1,2],2:1]t@f")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(1, evalParamFrame(p, ev(1,0,1), 1))
  assert(1, evalParamFrame(p, ev(2,0,1), 2))
  assert(1, evalParamFrame(p, ev(3,0,1), 3))
  assert(1, evalParamFrame(p, ev(4,0,1), 4))
  assert(2, evalParamFrame(p, ev(5,0,1), 5))
  assert(1, evalParamFrame(p, ev(6,0,1), 6))
  assert(1, evalParamFrame(p, ev(7,0,1), 7))

  p = parseExpression("[1:![500ms:100ms],0]e")
  assertApprox(1, evalParamFrame(p, ev(0,0,1), sInBeats(0)))
  assertApprox(0.202, evalParamFrame(p, ev(0,0,1), sInBeats(0.1)))
  assertApprox(1, evalParamFrame(p, ev(1,0,1), sInBeats(0)))
  assertApprox(0, evalParamFrame(p, ev(1,0,1), sInBeats(0.1)))

  p = parseExpression("[1:1,2:[0,1e10]]r")
  assert(1, evalParamFrame(p, ev(0,0,1), 0))
  assert(2, evalParamFrame(p, ev(1,0,1), 1))

  p = parseExpression("[1,0]e1@s")
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1/2,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":0,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("[1,0]e1@s")
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1/2,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":0,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("[1:^2,0]e1@s")
  assert({"value":1,"_nextSegment":1,"_segmentPower":3}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":3/4,"_nextSegment":1,"_segmentPower":3}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":0,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("2*[1,0]e1@s")
  assert({"value":2,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":0,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("[2]t*[1,0]e1@s")
  assert({"value":2,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":0,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))

  p = parseExpression("[2,0,4,0]e1/4@s*[1:_,0]e1/2@s")
  assert({"value":2,"_nextSegment":1/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1,"_nextSegment":1/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/8))
  assert({"value":0,"_nextSegment":2/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 2/8))
  assert({"value":2,"_nextSegment":2/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 3/8))
  assert({"value":0,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 4/8))
  assert({"value":0,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 5/8))

  p = parseExpression("[0,1]e1@s+[1:!,0]e1@s")
  assert({"value":1,"_nextSegment":1,"_segmentPower":2}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":0.5183156388887342,"_nextSegment":1,"_segmentPower":2}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":1,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))
  assert(1, evalParamFrame(p, ev(0,0,1), 2))

  p = parseExpression("[0,1]e1@s")
  assert({"value":0,"_nextSegment":1,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))
  assert(1, evalParamFrame(p, ev(0,0,1), 2))

  p = parseExpression("[[2:_,0]e1/2@s,0,[4:_,0]e1/2@s,0]e1/4@s")
  assert({"value":2,"_nextSegment":1/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":1,"_nextSegment":1/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/8))
  assert({"value":0,"_nextSegment":2/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 2/8))
  assert({"value":2,"_nextSegment":2/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 3/8))
  assert({"value":0,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 4/8))
  assert({"value":0,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 5/8))

  // Segmented random and noise follow the same values as @f, with boundaries that always move forward
  {
    let sections = require('section/sections')
    let savedStart = sections.runStartBeat
    sections.runStartBeat = 2
    let compare = (segSrc, frameSrc) => {
      let seg = parseExpression(segSrc), frm = parseExpression(frameSrc)
      assert('segment', seg.interval)
      let e2 = ev(0,0,1)
      for (let i=0; i<80; i++) {
        let b = i*0.13 + 0.01
        let s = evalParamFrame(seg, e2, b)
        assert(evalParamFrame(frm, e2, b), s.value)
        assert(true, s._nextSegment > b)
        if (s._segmentPower === 0) { assert(s.value, evalParamFrame(seg, e2, s._nextSegment-1e-4).value) }
      }
    }
    compare('[]r1/4{seed:1}@s', '[]r1/4{seed:1}@f')
    compare('[]r@s{seed:1}', '[]r1{seed:1}@f')
    compare('[]r{seed:1,step:1/2}@s', '[]r1/2{seed:1}@f')
    compare('[2:5]r1/3{seed:1}@s', '[2:5]r1/3{seed:1}@f')
    compare('[3,5,9]r1/4{seed:1}@s', '[3,5,9]r1/4{seed:1}@f')
    compare('[]r3/4{seed:1,per:2}@s', '[]r3/4{seed:1,per:2}@f')
    compare('[]rx1/4{seed:1}@s', '[]rx1/4{seed:1}@f')
    compare('[]n{seed:1}@s', '[]n{seed:1}@f')
    compare('[2:5]n3/4{seed:7}@s', '[2:5]n3/4{seed:7}@f')
    compare('[]n{seed:1,per:3/2}@s', '[]n{seed:1,per:3/2}@f')
    compare('[]nx{seed:1}@s', '[]nx{seed:1}@f')
    compare('[1,2]tx1@s', '[1,2]tx1@f')
    compare('[1:3]tx3/4@s', '[1:3]tx3/4@f')
    compare('[0,1]lx3/2@s', '[0,1]lx3/2@f')
    compare('[0,1]sx1@s', '[0,1]sx1@f')
    compare('[]lx1@s', '[]lx1@f')
    assert(5, evalParamFrame(parseExpression('[1,2]tx1@s'), ev(0,4,1), 4.5)._nextSegment)
    assert(3, evalParamFrame(parseExpression('[1,2]tx1@s'), ev(0,1,1), 1)._nextSegment) // Before the section start
    sections.runStartBeat = savedStart

    assert(1/4, evalParamFrame(parseExpression('[]r1/4@s'), ev(0,0,1), 0.1)._nextSegment)
    assert(1, evalParamFrame(parseExpression('[]r@s'), ev(0,0,1), 0.1)._nextSegment)
    assert(2, evalParamFrame(parseExpression('[]r3/4{per:2}@s'), ev(0,0,1), 1.6)._nextSegment) // per wraps part way through a hold
    assert({"value":2,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(parseExpression('[4]r1/4@s*[1,0]e@s'), ev(0,0,1), 0.5))
    assert('frame', parseExpression('[[0,1]l@f,2]r1@s').interval)
    assert('frame', parseExpression('[[0,1]l@f:2]n1@s').interval)
  }

  p = parseExpression("[[1:!,0]e1@s,1+[1:!,0]e1@s]e1@s")
  assert({"value":1,"_nextSegment":1,"_segmentPower":2}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":0.5183156388887342,"_nextSegment":1,"_segmentPower":2}, evalParamFrame(p, ev(0,0,1), 1/2))
  assert({"value":1,"_nextSegment":2,"_segmentPower":0}, evalParamFrame(p, ev(0,0,1), 1))
  assert(1, evalParamFrame(p, ev(0,0,1), 2))

  p = parseExpression("2000*[[1,0,1,0,1]e@s,0]e@s")
  assert({"value":2000,"_nextSegment":1/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 0))
  assert({"value":0,"_nextSegment":2/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 1/4))
  assert({"value":1000,"_nextSegment":3/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 2/4))
  assert({"value":0,"_nextSegment":4/4,"_segmentPower":1}, evalParamFrame(p, ev(0,0,1), 3/4))
  assert(0, evalParamFrame(p, ev(0,0,1), 4/4))

  p = parseExpression("2000*[[1,0,1]e1/2@s:4,0]e@s")
  assert({"value":0,"_nextSegment":2+2/2,"_segmentPower":1}, evalParamFrame(p, ev(0,2,1), 2+2/4))

  p = parseExpression('[0,1]e')
  e = {idx:0, count:0, dur:1, _time:0, endTime:2, countToTime:x=>x*2}
  assert(0, evalParamFrame(p, e,0))
  assert(1/2, evalParamFrame(p, e,1/2))
  assert(3/4, evalParamFrame(p, e,3/4))
  assert(1, evalParamFrame(p, e,1))

  assert(true, evalParamFrame(parseExpression("mockaudionode"), evd(),0) instanceof AudioNode)

  v = evalParamFrame(parseExpression("mockaudionode>>mockaudionode"), evd(),0)
  assert(true, v instanceof AudioNode)
  assert(true, v.l instanceof AudioNode)
  assert(true, v.r instanceof AudioNode)

  v = evalParamFrame(parseExpression("(mockaudionode>>mockaudionode)>>mockaudionode"), evd(),0)
  assert(true, v instanceof AudioNode)
  assert(true, v.l instanceof AudioNode)
  assert(true, v.l.l instanceof AudioNode)
  assert(true, v.l.r instanceof AudioNode)
  assert(true, v.r instanceof AudioNode)

  v = evalParamFrame(parseExpression("mockaudionode>>(mockaudionode>>mockaudionode)"), evd(),0)
  assert(true, v instanceof AudioNode)
  assert(true, v.l instanceof AudioNode)
  assert(true, v.r instanceof AudioNode)
  assert(true, v.r.l instanceof AudioNode)
  assert(true, v.r.r instanceof AudioNode)

  v = evalParamFrame(parseExpression("{mockaudionode,mockaudionode}"), evd(),0)
  assert(true, v.value instanceof AudioNode)
  assert(true, v.value1 instanceof AudioNode)

  v = evalParamFrame(parseExpression("mockaudionode>>{mockaudionode,mockaudionode}"), evd(),0)
  assert(true, v instanceof AudioNode)
  assert(true, v.l instanceof AudioNode)
  assert(true, v.r.value instanceof AudioNode) // array contents is not getting evalled for some reason
  assert(true, v.r.value1 instanceof AudioNode)

  v = evalParamFrame(parseExpression("{mockaudionode,mockaudionode>>mockaudionode}>>mockaudionode"), evd(),0)
  assert(true, v instanceof AudioNode)
  assert(true, v.l.value instanceof AudioNode)
  assert(true, v.l.value1 instanceof AudioNode)
  assert(true, v.l.value1.l instanceof AudioNode)
  assert(true, v.l.value1.r instanceof AudioNode)
  assert(true, v.r instanceof AudioNode)

  vars.foo = parseExpression('{}->1')
  p = parseExpression('foo')
  assert(1, evalParamFrame(p, ev(), 0))
  delete vars.foo

  vars.foo = parseExpression('{value} -> value^2')
  p = parseExpression('foo{3}')
  assert(9, evalParamFrame(p, ev(), 0))
  delete vars.foo

  vars.bar = parseExpression('3')
  vars.foo = parseExpression('{value} -> value*bar')
  p = parseExpression('foo{4}')
  assert(12, evalParamFrame(p, ev(), 0))
  delete vars.foo
  delete vars.bar

  assert(1, evalParamFrame(parseExpression("1?:2"),ev(0,0,4),0))
  assert(0, evalParamFrame(parseExpression("0?:2"),ev(0,0,4),0))
  assert('', evalParamFrame(parseExpression("''?:2"),ev(0,0,4),0))
  assert({}, evalParamFrame(parseExpression("{}?:2"),ev(0,0,4),0))
  assert([], evalParamFrame(parseExpression("()?:2"),ev(0,0,4),0))
  assert(0, evalParamFrame(parseExpression("[]?:2"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("this.foo?:2"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("this.foo ?: 2"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("{a:this.foo}.a?:2"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("{2:3}.foo?:2"),ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression("{}.a ?: [2,3]t1@f"),ev(0,0,4),0))
  assert(3, evalParamFrame(parseExpression("{}.a ?: [2,3]t1@f"),ev(0,0,4),1))
  assert(2, evalParamFrame(parseExpression("[2,{}.a]t1@f ?: 1"),ev(0,0,4),0))
  assert(1, evalParamFrame(parseExpression("[2,{}.a]t1@f ?: 1"),ev(0,0,4),1))
  vars.foo = () => { vars.foo.evalled = true; return 7 }
  assert(1, evalParamFrame(parseExpression("1 ?: foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(7, evalParamFrame(parseExpression("{}.a ?: foo"),ev(0,0,1),0)); assert(true, vars.foo.evalled)
  delete vars.foo

  assert(undefined, evalParamFrame(parseExpression('0??2'), ev(0),0))
  assert(2, evalParamFrame(parseExpression('1??2'), ev(0),0))
  assert(undefined, evalParamFrame(parseExpression("''??2"),ev(0,0,4),0))
  assert(undefined, evalParamFrame(parseExpression('()??2'), ev(0),0))
  assert(undefined, evalParamFrame(parseExpression('[]??2'), ev(0),0))
  assert(2, evalParamFrame(parseExpression('{}??2'), ev(0),0))
  assert(undefined, evalParamFrame(parseExpression("''??2"), ev(0),0))
  assert(2, evalParamFrame(parseExpression('(1)??2'), ev(0),0))
  assert(2, evalParamFrame(parseExpression("'a'??2"), ev(0),0))
  assert(2, evalParamFrame(parseExpression('1??[2,3]t1@f'), ev(0,0,4),0))
  assert(3, evalParamFrame(parseExpression('1??[2,3]t1@f'), ev(0,0,4),1))
  assert(undefined, evalParamFrame(parseExpression('[0,1]t1@f??2'), ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression('[0,1]t1@f??2'), ev(0,0,4),1))
  vars.foo = () => { vars.foo.evalled = true; return 7 }
  assert(undefined, evalParamFrame(parseExpression("0 ?? foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(7, evalParamFrame(parseExpression("1 ?? foo"),ev(0,0,1),0)); assert(true, vars.foo.evalled)
  delete vars.foo

  assert(3, evalParamFrame(parseExpression('0 ?? 2 ?: 3'), ev(0),0))
  assert(2, evalParamFrame(parseExpression('1 ?? 2 ?: 3'), ev(0),0))
  assert(3, evalParamFrame(parseExpression('{}.a ?? 2 ?: 3'), ev(0),0))
  assert(3, evalParamFrame(parseExpression('[0,1]t1@f ?? 2 ?: 3'), ev(0,0,4),0))
  assert(2, evalParamFrame(parseExpression('[0,1]t1@f ?? 2 ?: 3'), ev(0,0,4),1))
  vars.foo = () => { vars.foo.evalled = true; return 7 }
  assert(2, evalParamFrame(parseExpression("1 ?? 2 ?: foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(7, evalParamFrame(parseExpression("0 ?? 2 ?: foo"),ev(0,0,1),0)); assert(true, vars.foo.evalled)
  delete vars.foo
  assert(44, evalParamFrame(parseExpression('0 ?? 22 ?: 0 ?? 33 ?: 44'), ev(0),0))
  assert(33, evalParamFrame(parseExpression('0 ?? 22 ?: 1 ?? 33 ?: 44'), ev(0),0))
  assert(22, evalParamFrame(parseExpression('1 ?? 22 ?: 0 ?? 33 ?: 44'), ev(0),0))
  vars.foo = () => { vars.foo.evalled = true; return 7 }
  assert(44, evalParamFrame(parseExpression("0 ?? foo ?: 0 ?? foo ?: 44"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(44, evalParamFrame(parseExpression("0 ?? foo ?: 1 ?? 44 ?: foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(44, evalParamFrame(parseExpression("1 ?? 44 ?: 0 ?? foo ?: foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  assert(33, evalParamFrame(parseExpression("1 ?? 33 ?: 1 ?? 44 ?: foo"),ev(0,0,1),0)); assert(undefined, vars.foo.evalled)
  delete vars.foo

  assert(1, evalParamFrame(parseExpression("1==1"),ev(),0))
  assert(0, evalParamFrame(parseExpression("2==1"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1!=1"),ev(),0))
  assert(1, evalParamFrame(parseExpression("2!=1"),ev(),0))
  assert(1, evalParamFrame(parseExpression("1<2"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1<1"),ev(),0))
  assert(1, evalParamFrame(parseExpression("2>1"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1>1"),ev(),0))
  assert(1, evalParamFrame(parseExpression("1<=2"),ev(),0))
  assert(1, evalParamFrame(parseExpression("1<=1"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1>=2"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1>=2"),ev(),0))
  assert(1, evalParamFrame(parseExpression("1>=1"),ev(),0))
  assert(1, evalParamFrame(parseExpression("1<=2"),ev(),0))
  assert(0, evalParamFrame(parseExpression("1 < [0,2]t1@f"),ev(0,0,4),0))
  assert(1, evalParamFrame(parseExpression("1 < [0,2]t1@f"),ev(0,0,4),1))
  assert({foo:1,bar:0}, evalParamFrame(parseExpression("{foo:1,bar:3}<2"),ev(),0))
  assert([1,0,0], evalParamFrame(parseExpression("(1,2,3)<2"),ev(),0))
  assert(1, evalParamFrame(parseExpression("'a'=='a'"),ev(),0))
  assert(0, evalParamFrame(parseExpression("'a'=='b'"),ev(),0))
  assert(1, evalParamFrame(parseExpression("a==a"),ev(),0))
  assert(0, evalParamFrame(parseExpression("a==b"),ev(),0))
  assert(2, evalParamFrame(parseExpression('0<1 ?? 2 ?: 3'), ev(0),0))
  assert(3, evalParamFrame(parseExpression('0>1 ?? 2 ?: 3'), ev(0),0))
  e = ev()
  e.foo=2; assert(2, evalParamFrame(parseExpression("this.foo<5 ?? this.foo ?: 17"),e,0))
  e.foo=6; assert(17, evalParamFrame(parseExpression("this.foo<5 ?? this.foo ?: 17"),e,0))
  vars.foo = parseExpression('{bar} -> bar<5 ?? bar ?: 17')
  assert(1, evalParamFrame(parseExpression("foo{1}"),ev(),0))
  assert(17, evalParamFrame(parseExpression("foo{6}"),ev(),0))
  delete vars.foo

  let evalParamFrameWithInterval = (v,e,b) => evalParamFrame(v,e,b, {withInterval:true})
  assert(1, evalParamFrameWithInterval(parseExpression('1'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('1@e'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('1@f'), ev(0),0))
  assert('s', evalParamFrameWithInterval(parseExpression("'s'"), ev(0),0))
  assert([1,2], evalParamFrameWithInterval(parseExpression('(1,2)'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('[1]'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('[1]t'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('[1]t@e'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[[1]t@f]t@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[[1]t@e]t@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]e'), ev(0),0))
  assert(2, evalParamFrameWithInterval(parseExpression('1+1'), ev(0),0))
  assert(2, evalParamFrameWithInterval(parseExpression('1+[1]'), ev(0),0))
  assert(2, evalParamFrameWithInterval(parseExpression('[1]t@e+[1]t@e'), ev(0),0))
  assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('1+[1]t@f'), ev(0),0))
  assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t@f+1'), ev(0),0))
  assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t@e+[1]t@f'), ev(0),0))
  assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t@f+[1]t@e'), ev(0),0))
  assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t@f+[1]t@f'), ev(0),0))
  assert({foo:1}, evalParamFrameWithInterval(parseExpression('{foo:1}'), ev(0),0))
  assert({foo:{value:1,interval:'frame'}}, evalParamFrameWithInterval(parseExpression('{foo:[1]t@f}'), ev(0),0))
  assert({foo:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[{foo:1}]t@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[[1]t@f]t'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[[1]t@f]t@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[[1]t@e]t@f'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('[[1]t@f]t@e'), ev(0),0))
  assert({"value":1,"_nextSegment":1,"_segmentPower":1}, evalParamFrameWithInterval(parseExpression('[1,0]e1@s'), ev(0,0,1),0))
  assert(440, evalParamFrameWithInterval(parseExpression('mockaudionode'), evd(0),0).test.value)
  assert(1, evalParamFrameWithInterval(parseExpression('[1]r'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]r@f'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]r{seed:[1]t@f}'), ev(0),0))
  vars.foo = parseExpression('1'); assert(1, evalParamFrameWithInterval(parseExpression('foo'), ev(), 0)); delete vars.foo
  vars.foo = parseExpression('[1]t@f'); assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo'), ev(), 0)); delete vars.foo
  vars.fooe = parseExpression('[1]t@e'); assert(1, evalParamFrameWithInterval(parseExpression('fooe'), ev(), 0)); delete vars.foo
  vars.foo = parseExpression('[1]t@f'); assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo+1'), ev(), 0)); delete vars.foo
  vars.foo = parseExpression('1'); assert({value:2,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo+[1]t@f'), ev(), 0)); delete vars.foo
  vars.foo = parseExpression('[1]t@f'); assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[foo]t@f'), ev(), 0)); delete vars.foo
  vars.foo = parseExpression('[1]t@f'); assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[foo]t'), ev(), 0)); delete vars.foo
  vars.fooe = parseExpression('[1]t@e'); assert(1, evalParamFrameWithInterval(parseExpression('[fooe]t'), ev(), 0)); delete vars.foo
  assert(1, evalParamFrameWithInterval(parseExpression('{foo:1}.foo'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('{foo:[1]t@f}.foo'), ev(0),0))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('time'), ev(0),1))
  assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]{time}'), ev(0),1))

  vars.foo = parseExpression('{value} -> value*2')
  assert(8, evalParamFrameWithInterval(parseExpression('foo{4}'), ev(), 0))
  assert(8, evalParamFrameWithInterval(parseExpression('foo{[4]}'), ev(), 0))
  e = ev(0,0,4)
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{[4,5]t1@f}'), e, 0))
  assert({value:10,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{[4,5]t1@f}'), e, 1))
  delete vars.foo

  vars.foo = parseExpression('{value} -> value*[2,3]t1@f')
  e = ev(0,0,4)
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{4}'), e, 0))
  assert({value:12,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{4}'), e, 1))
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{[4]}'), e, 0))
  e = ev(0,0,4)
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{[4,5]t1@f}'), e, 0))
  assert({value:15,interval:'frame'}, evalParamFrameWithInterval(parseExpression('foo{[4,5]t1@f}'), e, 1))
  delete vars.foo

  e = ev(0,0,4); e.bar = parseExpression('[4,5]t1@f')
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('({v} -> v*2){this.bar}'), e, 0))
  assert({value:10,interval:'frame'}, evalParamFrameWithInterval(parseExpression('({v} -> v*2){this.bar}'), e, 1))

  // The per-frame audio-param tests below drive real audioParam callbacks, which sample the
  // timevar at metronome.beatTime(...) (play/eval-audio-params.js) — i.e. the *live* beat, not
  // the count passed to update(). Pin the beat origin so these are deterministic regardless of
  // ambient metronome state (the metronome's cold-start count is otherwise -1 until a beat fires).
  // CRITICAL: save and restore the count (below) — running the app with ?test executes these
  // tests before live playback begins, so leaving the count mutated would misalign the first
  // beat (and thus every section-relative pattern) in the live session.
  let savedCountForAudioParamTests = require('metronome').getCount()
  require('metronome').setCount(0)
  vars.foo = parseExpression('{value} -> mockaudionode{test:value}')
  p = parseExpression('foo{[4hz,5hz]t1@f}')
  e = evd(0,2,4)
  v = evalParamFrame(p, e,2) // Creates mockaudionode and sets up per-frame callback, which evals the value arg, which is [4,5]t1@f
  assert(4, v.test.value)
  let system = require('play/system')
  assert(1, system.queued.length)
  system.queued[0].update({count:3,time:3}) // Call the per-frame callback; should update mockaudionode test value
  assert(5, v.test.value)
  system.queued = []
  delete vars.foo
  
  assert(1, evalParamFrameWithInterval(parseExpression('[1]r{seed:[1]t@f}@e'), ev(0),0))
  assert(1, evalParamFrameWithInterval(parseExpression('[1]t{per:[1]t@f}@e'), ev(0),0))
  // assert({value:1,interval:'frame'}, evalParamFrameWithInterval(parseExpression('[1]t{per:[1]t@f}'), ev(0),0)) // Probably should hoist interval up from modifiers..?

  e = ev(0,0,4); e.bar = parseExpression('[4,5]t1@f')
  assert({value:8,interval:'frame'}, evalParamFrameWithInterval(parseExpression('({v} -> v*2){this.bar}'), e, 0))
  assert({value:10,interval:'frame'}, evalParamFrameWithInterval(parseExpression('({v} -> v*2){this.bar}'), e, 1))

  { // node-function lambda body must see live event getters (count etc) - regression for NaN audio param
    // The real fx-chain event defines count/_time/... as NON-enumerable getters; a per-copy clone that
    // drops them leaves the copy's chain evaluating against count=undefined, which NaNs noise/timevars.
    let realFxEvent = { dur:1, _time:0, endTime:1, chainEndTime:1e10, _destructor:require('play/destructor')(), countToTime:x=>x }
    Object.defineProperty(realFxEvent, 'count', { get(){ return 7 }, set(c){} }) // mimic player-fx
    let mb = evalParamFrame(parseExpression('parallel{{i}->gain{[]n},2}'), realFxEvent, 7)
    assert(true, mb !== undefined && mb.value !== undefined && mb.value1 !== undefined)
    require('play/system').queued = [] // []n schedules per-frame callbacks; don't leak into later tests
  }

  assert(1, evalParamFrame(parseExpression('{}->1'), ev(), 0))
  assert(1, evalParamFrame(parseExpression('({}->1){}'), ev(), 0))
  assert(9, evalParamFrame(parseExpression('({value} -> value^2){3}'), ev(), 0))
  assert(9, evalParamFrame(parseExpression('({x} -> x^2){x:3}'), ev(), 0))
  assert(12, evalParamFrame(parseExpression('({value,x} -> value*x){3,x:4}'), ev(), 0))
  assert(12, evalParamFrame(parseExpression('({value,value1} -> value*value1){3,4}'), ev(), 0))
  assert(12, evalParamFrame(parseExpression('({x,y} -> x*y){x:3,y:4}'), ev(), 0))
  assert(undefined, parseExpression('{}->1').interval)
  assert('event', parseExpression('{}->[]r@e').interval)
  assert('frame', parseExpression('{}->[]r@f').interval)
  assert([1,2], evalParamFrame(parseExpression('{}->(1,2)'), ev(), 0))
  assert([1,2], evalParamFrame(parseExpression('({}->(1,2)){}'), ev(), 0))

  e = ev()
  assert(2, evalParamFrame(parseExpression('({value}->value*2){[1,3]t1@e}'), e, 0))
  assert(2, evalParamFrame(parseExpression('({value}->value*2){[1,3]t1@e}'), e, 1))
  e = ev()
  assert(2, evalParamFrame(parseExpression('({value}->value*2){[1,3]t1@f}'), e, 0))
  assert(6, evalParamFrame(parseExpression('({value}->value*2){[1,3]t1@f}'), e, 1))

  assert(25, evalParamFrame(parseExpression('({x} -> x^2){x:5}'), ev(), 0))
  assert(9, evalParamFrame(parseExpression('({x:3} -> x^2){}'), ev(), 0))
  assert(25, evalParamFrame(parseExpression('({x:3} -> x^2){x:5}'), ev(), 0))
  assert(9, evalParamFrame(parseExpression('({x} -> x^2){3}'), ev(), 0))
  assert(9, evalParamFrame(parseExpression('({x} -> x^2){3}'), ev(), 0))

  e = ev(); e.foo=3
  assert(6, evalParamFrame(parseExpression('({x}->x*2){this.foo}'), e, 0))
  assert(6, evalParamFrame(parseExpression('({x}->x*this.foo){2}'), e, 0))

  e = evd(); e.bar=3
  vars.foo = parseExpression('{v} -> mockaudionode{test:v}')
  assert(3, evalParamFrame(parseExpression('foo{v:this.bar}'), e, 0).test.value)
  delete vars.foo

  vars.foo = parseExpression('7')
  assert(3, evalParamFrame(parseExpression('({foo}->foo){foo:3}'), e, 0)) // Named function arg should "hide" global var
  delete vars.foo

  vars.foo = parseExpression('7')
  assert(7, evalParamFrame(parseExpression("({foo}->global.foo){foo:3}"), e, 0)) // Use `global` to unhide global var
  delete vars.foo

  vars.foo = parseExpression('{v} -> mockaudionode{test:v}')
  p = parseExpression('foo{v:this.bar}')
  e = evd(0,2,4); e.bar=parseExpression('[4hz,5hz]t1@f')
  v = evalParamFrame(p, e,2)
  assert(4, v.test.value)
  assert(1, system.queued.length)
  system.queued[0].update({count:3,time:3})
  assert(5, v.test.value)
  system.queued = []
  delete vars.foo

  p = parseExpression('mockaudionode{test:[1,10]t1@f*2s}')
  e = evd(0,2,1)
  v = evalParamFrame(p, e,2)
  assert(0.5, v.test.value)
  assert(1, system.queued.length)
  system.queued[0].update({count:3,time:3})
  assert(0.05, v.test.value)
  system.queued = []

  p = parseExpression('mockaudionode{test:[1,10]e@s*2s}')
  e = evd(0,0,1)
  v = evalParamFrame(p, e,0)
  assertApprox(0.5, v.test.value)
  assertApprox(0.05, v.test.target_value)
  system.queued = []

  assert({value:2,_units:'s'}, evalParamFrame(parseExpression('[1]*2s'), evd(0,0,1),0, {withInterval:true}))  

  p = parseExpression('mockaudionode{test:[1]*2s}')
  assert(0.5, evalParamFrame(p, evd(0,0,1),0).test.value)

  p = parseExpression('mockaudionode{test:[1]t@f*2s}')
  assert(0.5, evalParamFrame(p, evd(0,0,1),0).test.value)

  // Calling a lambda held in a function arg must pass the callsite args through to the lambda
  vars.foo = parseExpression('{f} -> f{3}')
  assert(6, evalParamFrame(parseExpression('foo{{x}->x*2}'), ev(), 0))
  delete vars.foo

  // Calling an alias of a user-defined function (set foo2 = foo) must pass the callsite args through
  vars.foo = parseExpression('{x,q:5}->x+q')
  vars.foo2 = parseExpression('foo')
  assert(18, evalParamFrame(parseExpression('foo2{3,q:15}'), ev(), 0))
  assert(8, evalParamFrame(parseExpression('foo2{3}'), ev(), 0)) // default arg still applies
  vars.foo3 = parseExpression('foo2') // alias of an alias
  assert(18, evalParamFrame(parseExpression('foo3{3,q:15}'), ev(), 0))
  delete vars.foo
  delete vars.foo2
  delete vars.foo3

  // key<op>:value combines with the declared default instead of replacing it
  vars.foo = parseExpression('{x,q:5}->x+q')
  assert(9, evalParamFrame(parseExpression('foo{1,q+:3}'), ev(), 0))
  assert(16, evalParamFrame(parseExpression('foo{1,q*:3}'), ev(), 0))
  assert(3, evalParamFrame(parseExpression('foo{1,q-:3}'), ev(), 0))
  assert(11, evalParamFrame(parseExpression('foo{1, q/:1/2}'), ev(), 0))
  assert(26, evalParamFrame(parseExpression('foo{1,q^:2}'), ev(), 0))
  assert(4, evalParamFrame(parseExpression('foo{1,q:3}'), ev(), 0))
  assert(4, evalParamFrame(parseExpression('foo{1,q:3,q+:10}'), ev(), 0)) // plain key wins
  vars.foo2 = parseExpression('foo')
  assert(9, evalParamFrame(parseExpression('foo2{1,q+:3}'), ev(), 0)) // through an alias
  vars.foo = parseExpression('{x,q}->x+q')
  assert(4, evalParamFrame(parseExpression('foo{1,q+:3}'), ev(), 0)) // no default: just the value
  vars.foo = parseExpression('{x,q:5}->({i}->i+q){x}')
  assert(9, evalParamFrame(parseExpression('foo{1,q+:3}'), ev(), 0)) // read as an inherited arg
  vars.foo = parseExpression('{q:5}->q')
  vars.foo2 = parseExpression('{q:2}->foo{q+:q}')
  assert(7, evalParamFrame(parseExpression('foo2{}'), ev(), 0)) // the value reads the caller's scope
  assert(8, evalParamFrame(parseExpression('foo2{q+:1}'), ev(), 0))
  delete vars.foo
  delete vars.foo2

  { // A lambda-valued arg must not be called bare by the eager modifier evaluation: its body should run exactly once, for the real call
    let probeCalls = 0
    vars.probe = (args,e,b) => { probeCalls++; return 1 }
    vars.probe.isVarFunction = true
    vars.foo = parseExpression('{cb} -> cb{3}')
    assert(3, evalParamFrame(parseExpression('foo{{x}->x*probe}'), ev(), 0))
    assert(1, probeCalls)
    delete vars.probe
    delete vars.foo
  }

  // ...with distinct results for calls from different callsites at the same event/beat
  vars.foo = parseExpression('{f} -> f{3}+f{4}')
  assert(14, evalParamFrame(parseExpression('foo{{x}->x*2}'), ev(), 0))
  delete vars.foo

  // ...and when the lambda arg is called from a nested lambda (inherited arg)
  vars.foo = parseExpression('{f} -> ({i}->f{i+1}){2}')
  assert(6, evalParamFrame(parseExpression('foo{{x}->x*2}'), ev(), 0))
  delete vars.foo

  // ...and when the call is nested through the same arg
  vars.foo = parseExpression('{f,x} -> f{f{x}}')
  assert(12, evalParamFrame(parseExpression('foo{{v}->v*2, 3}'), ev(), 0))
  delete vars.foo

  // Higher-order call: a per-frame audio param inside the lambda body must still see the
  // call args on per-frame updates (call tree capture) - regression for parallel{} copies
  // all collapsing to the same frequency when the chain lambda is called via a wrapper function
  vars.foo = parseExpression('{f} -> f{3}')
  p = parseExpression('foo{{x}->mockaudionode{test:[1,2]t1@f*x}}')
  {
    let e2 = evd(0,2,4)
    system.queued = []
    v = evalParamFrame(p, e2,2)
    assert(3, v.test.value)
    system.queued.forEach(q => q.update({count:3,time:3})) // Update all queued callbacks
    assert(6, v.test.value)
    system.queued = []
  }
  delete vars.foo

  vars.foo = parseExpression('{v} -> v+2')
  vars.bar = parseExpression('{v} -> v*3')
  assert(17, evalParamFrame(parseExpression('foo{bar{5}}'), e, 0))
  delete vars.foo
  delete vars.bar

  vars.foo = parseExpression('{y} -> y+2')
  vars.bar = parseExpression('{x} -> foo{y:x*3}')
  assert(17, evalParamFrame(parseExpression('bar{x:5}'), e, 0))
  delete vars.foo
  delete vars.bar

  vars.foo = parseExpression('{v} -> v+2')
  vars.bar = parseExpression('{v} -> foo{v*3}')
  assert(17, evalParamFrame(parseExpression('bar{5}'), e, 0))
  delete vars.foo
  delete vars.bar

  vars.foo = parseExpression('{v} -> v')
  assert(3, evalParamFrame(parseExpression('foo{1}+foo{2}'), e, 0))
  delete vars.foo

  v = evalParamFrame(parseExpression('mockaudionode{test:mockaudionode{test:7hz}}'), evd(), 0)
  assert(1, v.test.connected.length)
  assert(7, v.test.connected[0].test.value)

  v = evalParamFrame(parseExpression('mockaudionode{test:{mockaudionode{test:7},mockaudionode{test:9}}}'), evd(), 0)
  assert(2, v.test.connected.length)
  assert(7, v.test.connected[0].test.value)
  assert(9, v.test.connected[1].test.value)

  v = evalParamFrame(parseExpression('idnode'), evd(), 0)
  assert(0, v.ls.length)
  assert(0, v.rs.length)

  v = evalParamFrame(parseExpression("(mockaudionode>>idnode)>>mockaudionode"), evd(),0)
  assert(true, v.l.l.connected[0] instanceof AudioNode)
  assert(1, v.l.r.ls.length)
  assert(1, v.l.r.ls.length)
  assert(true, v.r.connected[0] instanceof AudioNode)

  evalParamFrame(parseExpression("idnode>>{idnode,idnode}"), evd(),0, {expandingChords:true})
  evalParamFrame(parseExpression("{idnode,idnode}>>idnode"), evd(),0, {expandingChords:true})
  evalParamFrame(parseExpression("{idnode,idnode}>>{idnode,idnode}"), evd(),0, {expandingChords:true})
 
  vars.foo = parseExpression('{x} -> x')
  vars.bar = parseExpression('{y} -> mockaudionode{test:y}')
  assert(2, evalParamFrame(parseExpression('bar{y:foo{x:2}}'), evd(), 0).test.value)
  delete vars.foo
  delete vars.bar

  vars.foo = parseExpression('{x} -> x')
  vars.bar = parseExpression('{y} -> mockaudionode{test:y}')
  vars.baz = parseExpression('{z} -> z')
  assert(2, evalParamFrame(parseExpression('baz{z:bar{y:foo{x:2}}}'), evd(), 0).test.value)
  delete vars.foo
  delete vars.bar

  let oldVarsGain = vars.gain
  vars.gain = vars.mockgainnode // Mock out the gain creator function so these tests don't really create audio nodes
  let oldVarsConst = vars.const
  vars.const = vars.mockconstnode // Mock out the const creator function so these tests don't really create audio nodes
  assert(7, evalParamFrame(parseExpression('mockaudionode{test:7} * 5'), evd(), 0).l.test.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode{test:7} * 5'), evd(), 0).r.gain.value)
  assert(5, evalParamFrame(parseExpression('5 * mockaudionode'), evd(), 0).r.gain.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode * [3,5]'), evd(1), 0).r.gain.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode * [3,5]t1'), evd(1,1,1), 1).r.gain.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode * mockaudionode{test:5}'), evd(), 0).r.gain.connected[0].test.value)
  assert(7, evalParamFrame(parseExpression('mockaudionode{test:7} / 5'), evd(), 0).l.test.value)
  assert(1/5, evalParamFrame(parseExpression('mockaudionode{test:7} / 5'), evd(), 0).r.gain.value)
  assertThrows('Cannot divide', () => evalParamFrame(parseExpression('5 / mockaudionode'), evd(), 0))
  assert(7, evalParamFrame(parseExpression('mockaudionode{test:7} + 5'), evd(), 0).value.test.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode{test:7} + 5'), evd(), 0).value1.offset.value)
  assert(5, evalParamFrame(parseExpression('5 + mockaudionode'), evd(), 0).value.offset.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode + [3,5]'), evd(1), 0).value1.offset.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode + [3,5]t1'), evd(1,1,1), 1).value1.offset.value)
  assert(7, evalParamFrame(parseExpression('mockaudionode{test:7} + mockaudionode{test:5}'), evd(), 0).value.test.value)
  assert(5, evalParamFrame(parseExpression('mockaudionode{test:7} + mockaudionode{test:5}'), evd(), 0).value1.test.value)
  assert(5, evalParamFrame(parseExpression('5 >> mockaudionode'), evd(), 0).l.gain.value)
  assert(5, evalParamFrame(parseExpression('const{5} >> mockaudionode'), evd(), 0).l.offset.value)
  assert(-5, evalParamFrame(parseExpression('mockaudionode - 5'), evd(), 0).value1.offset.value)
  assert(5, evalParamFrame(parseExpression('5 - mockaudionode'), evd(), 0).value.offset.value)
  assert(-1, evalParamFrame(parseExpression('5 - mockaudionode'), evd(), 0).value1.r.gain.value)
  assert(-1, evalParamFrame(parseExpression('mockaudionode - mockaudionode'), evd(), 0).value1.r.gain.value)
  assert(-1, evalParamFrame(parseExpression('-mockaudionode'), evd(), 0).r.gain.value)
  vars.gain = oldVarsGain
  vars.const = oldVarsConst

  assert(0, evalParamFrame(parseExpression("({c,d}->c+d^2){}"), e, 0))
  assert(4, evalParamFrame(parseExpression("({c,d}->c+d^2){c:4}"), e, 0))
  assert(64, evalParamFrame(parseExpression("({c,d}->c+d^2){d:8}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c,d}->c+d^2){c:4,d:8}"), e, 0))
  assert(4, evalParamFrame(parseExpression("({c,d}->c+d^2){4}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c,d}->c+d^2){4,8}"), e, 0))
  assert(24, evalParamFrame(parseExpression("({d,c}->c+d^2){4,8}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c,d}->c+d^2){4,d:8}"), e, 0))
  assert(4, evalParamFrame(parseExpression("({c,d}->c+d^2){c:4,8}"), e, 0))
  assert(5, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){}"), e, 0))
  assert(8, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){c:4}"), e, 0))
  assert(65, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){d:8}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){c:4,d:8}"), e, 0))
  assert(8, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){4}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){4,8}"), e, 0))
  assert(68, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){4,d:8}"), e, 0))
  assert(8, evalParamFrame(parseExpression("({c:1,d:2}->c+d^2){c:4,8}"), e, 0))

  // >> pipes its left side into a call as the first argument, so foo>>bar{3} is bar{foo,3}.
  // `.` does the same thing, and both shift any positional args at the callsite up a slot.
  vars.pipefn = parseExpression("{c,d:1}->c*d")
  assert(20, evalParamFrame(parseExpression("pipefn{4,5}"), e, 0))
  assert(20, evalParamFrame(parseExpression("4>>pipefn{5}"), e, 0))
  assert(20, evalParamFrame(parseExpression("(4).pipefn{5}"), e, 0)) // Same via `.` (bare 4. would parse as a number)
  assert(20, evalParamFrame(parseExpression("4>>pipefn{d:5}"), e, 0))
  assert(4, evalParamFrame(parseExpression("4>>pipefn"), e, 0)) // No args at the callsite
  assert(40, evalParamFrame(parseExpression("4>>pipefn{5}>>pipefn{2}"), e, 0)) // Chained
  assert(60, evalParamFrame(parseExpression("(4>>pipefn{5})+40"), e, 0)) // >> binds looser than arithmetic
  assert(36, evalParamFrame(parseExpression("4>>pipefn{5+4}"), e, 0))
  delete vars.pipefn
  // A function declaring `in` somewhere other than first takes the piped value there, leaving its
  // own first declared arg as the default positional one (lib/visual.limut's kal{shape} works this
  // way). Positional args from that slot on still shift up.
  vars.pipefn = parseExpression("{s:0,in:1,d:1}->in*100+s*10+d")
  assert(101, evalParamFrame(parseExpression("pipefn"), e, 0))
  assert(151, evalParamFrame(parseExpression("pipefn{5}"), e, 0)) // Bare arg is s, not in
  assert(151, evalParamFrame(parseExpression("pipefn{s:5}"), e, 0))
  assert(401, evalParamFrame(parseExpression("4>>pipefn"), e, 0)) // Piped value lands on in
  assert(401, evalParamFrame(parseExpression("pipefn{in:4}"), e, 0))
  assert(453, evalParamFrame(parseExpression("4>>pipefn{5,3}"), e, 0)) // s then d: in is skipped
  assert(453, evalParamFrame(parseExpression("4>>pipefn{5,d:3}"), e, 0))
  assert(403, evalParamFrame(parseExpression("4>>pipefn{d:3}"), e, 0)) // Fewer positionals than the slot
  assert(351, evalParamFrame(parseExpression("pipefn{5,3}"), e, 0)) // Not piped: s,in,d in order
  assert(451, evalParamFrame(parseExpression("(4).pipefn{5}"), e, 0)) // Same via `.`
  delete vars.pipefn
  // Piping into the built in maths functions is tested in functions/maths.js, whose test block
  // applies the predefined vars this one does not have yet

  assert(1/2, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@f"), e, 0))
  assert(1, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@f"), e, 4))
  assert(1/2, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@f"), e, 8))
  assert(0, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@f"), e, 12))
  assert(1/2, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@f"), e, 16))
  assert(1/2, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@e"), e, 0))
  assert(1/2, evalParamFrame(parseExpression("[0,1]l8{time:time+4}@e"), e, 4))

  assert(0, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 0))
  assert(0, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 1))
  assert(1/2, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 3/2))
  assert(1, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 2))
  assert(1, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 2.9))
  assert(1, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 3))
  assert(1, evalParamFrame(parseExpression("[0,1]{time-1,repeat:0}"), e, 4))

  assert(0, evalParamFrame(parseExpression("[0,1]{repeat:0}"), ev(0), 0))
  assert(1, evalParamFrame(parseExpression("[0,1]{repeat:0}"), ev(2), 0))
  assert(0, evalParamFrame(parseExpression("[0,1]t1{repeat:0}@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1]t1{repeat:0}@f"), ev(), 3/2))
  assert(1/2, evalParamFrame(parseExpression("[0,1]l1{repeat:0}@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1]l1{repeat:0}@f"), ev(), 3/2))
  assert(1/2, evalParamFrame(parseExpression("[0,1]s1{repeat:0}@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1]s1{repeat:0}@f"), ev(), 3/2))

  // A bare trailing colon on the last value is shorthand for repeat:0 (hold/clamp the final value)
  assert(0, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 0))
  assert(0, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 1))
  assert(1/2, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 3/2))
  assert(1, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 2))
  assert(1, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 3))
  assert(1, evalParamFrame(parseExpression("[0,1:]{time-1}"), e, 4))
  assert(0, evalParamFrame(parseExpression("[0,1:]"), ev(0), 0))
  assert(1, evalParamFrame(parseExpression("[0,1:]"), ev(2), 0))
  assert(0, evalParamFrame(parseExpression("[0,1:]t1@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1:]t1@f"), ev(), 3/2))
  assert(1/2, evalParamFrame(parseExpression("[0,1:]l1@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1:]l1@f"), ev(), 3/2))
  assert(1/2, evalParamFrame(parseExpression("[0,1:]s1@f"), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression("[0,1:]s1@f"), ev(), 3/2))
  // Headline case: ramp 1->3 over 2 beats then hold 3
  assert(1, evalParamFrame(parseExpression("[1:\\2,3:]{time}"), e, 0))
  assert(2, evalParamFrame(parseExpression("[1:\\2,3:]{time}"), e, 1))
  assert(3, evalParamFrame(parseExpression("[1:\\2,3:]{time}"), e, 2))
  assert(3, evalParamFrame(parseExpression("[1:\\2,3:]{time}"), e, 3))

  vars.foo = () => 3
  vars.foo.isVarfunction = true
  vars.foo.bar = () => 5
  assert(3, evalParamFrame(parseExpression('foo'), ev(), 0))
  assert(5, evalParamFrame(parseExpression('foo.bar'), ev(), 0))
  assert(5, evalParamFrame(parseExpression('foo.bar{}'), ev(), 0))
  assert(3, evalParamFrame(parseExpression('foo{}.bar'), ev(), 0))
  delete vars.foo

  vars.foo = parseExpression('{ bar: {x:1}->x }')
  assert(7, evalParamFrame(parseExpression('foo.bar{7}'), ev(), 0))
  assert(1, evalParamFrame(parseExpression('foo.bar'), ev(), 0))
  delete vars.foo

  assert('frame', parseExpression('[]t{foo:7}@f').interval)
  assert(7, parseExpression('[]t{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]t@f{foo:7}').interval)
  assert(7, parseExpression('[]t@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]l{foo:7}@f').interval)
  assert(7, parseExpression('[]l{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]l@f{foo:7}').interval)
  assert(7, parseExpression('[]l@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]s{foo:7}@f').interval)
  assert(7, parseExpression('[]s{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]s@f{foo:7}').interval)
  assert(7, parseExpression('[]s@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]e{foo:7}@f').interval)
  assert(7, parseExpression('[]e{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]e@f{foo:7}').interval)
  assert(7, parseExpression('[]e@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]r{foo:7}@f').interval)
  assert(7, parseExpression('[]r{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]r@f{foo:7}').interval)
  assert(7, parseExpression('[]r@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]n{foo:7}@f').interval)
  assert(7, parseExpression('[]n{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]n@f{foo:7}').interval)
  assert(7, parseExpression('[]n@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('[]{foo:7}@f').interval)
  assert(7, parseExpression('[]{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('[]@f{foo:7}').interval)
  assert(7, parseExpression('[]@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('(1){foo:7}@f').interval)
  assert(7, parseExpression('(1){foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('(1)@f{foo:7}').interval)
  assert(7, parseExpression('(1)@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('(1,2){foo:7}@f').interval)
  assert(7, parseExpression('(1,2){foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('(1,2)@f{foo:7}').interval)
  assert(7, parseExpression('(1,2)@f{foo:7}').modifiers.foo)

  assert(7, parseExpression('{baz:1}{foo:7}@f').modifiers.foo)
  assert(7, parseExpression('{baz:1}@f{foo:7}').modifiers.foo)

  assert('frame', parseExpression('baz{foo:7}@f').interval)
  assert(7, parseExpression('baz{foo:7}@f').modifiers.foo)
  assert('frame', parseExpression('baz@f{foo:7}').interval)
  assert(7, parseExpression('baz@f{foo:7}').modifiers.foo)

  assert(0, evalParamFrame(parseExpression('[]'), ev(0), 0))
  assert(1, evalParamFrame(parseExpression('[]'), ev(1), 0))
  assert(0, evalParamFrame(parseExpression('[]'), ev(2), 0))

  assert(0, evalParamFrame(parseExpression('[]t1@f'), ev(), 0))
  assert(1, evalParamFrame(parseExpression('[]t1@f'), ev(), 1))
  assert(0, evalParamFrame(parseExpression('[]t1@f'), ev(), 2))

  assert(0, evalParamFrame(parseExpression('[]l1@f'), ev(), 0))
  assert(1/2, evalParamFrame(parseExpression('[]l1@f'), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression('[]l1@f'), ev(), 1))

  assert(0, evalParamFrame(parseExpression('[]s1@f'), ev(), 0))
  assert(1/2, evalParamFrame(parseExpression('[]s1@f'), ev(), 1/2))
  assert(1, evalParamFrame(parseExpression('[]s1@f'), ev(), 1))

  // vars.foo = parseExpression('{v} -> v*3')
  // assert([3,6], evalParamFrame(parseExpression('foo{(1,2)}'), ev(), 0))
  // delete vars.foo
  // Breaks because we expand chords once at play time, then again at eval time? How does it work for this vars?

  // vars.foo = parseExpression('{v} -> mockaudionode{test:v*3}')
  // assert([3,6], evalParamFrame(parseExpression('foo{v:(1,2)}'), evd(), 0).map(v=>v.test.value))
  // delete vars.foo

  // vars.foo = parseExpression('{v} -> v*5')
  // vars.bar = parseExpression('{v} -> v*3')
  // assert([15,30], evalParamFrame(parseExpression('foo{bar{(1,2)}}'), e, 0))
  // delete vars.foo
  // delete vars.bar

  // vars.foo = parseExpression('{v} -> v*(1,2)')
  // assert([3,6], evalParamFrame(parseExpression('foo{3}'), ev(), 0))
  // delete vars.foo

  // vars.foo = parseExpression('mockaudionode{test:(1,2)}')
  // assert([3,6], evalParamFrame(parseExpression('foo'), evd(), 0).map(v=>v.test.value))
  // delete vars.foo
  // !!Eval audio param is not expecting a chord; it should already have been hoisted and expanded but it hasnt been
  // Due to dontEvalArgs??

  // e = ev(); e.foo=parseExpression('{x}->x*2')
  // assert(6, evalParamFrame(parseExpression('(this.foo){3}'), e, 0))

  // Error on line 50: TypeError: WeakMap key undefined must be an object
  // set bar={wow}->wow+2
  // r readout, add=bar{3}
  
  // {value}->value*2{3} : get nasty error not helpful error

  // set countit = {x,acc:0} -> x<=0 ?? acc ?: countit{x:x-1,acc:acc+x}
  // r readout, add=countit{x:2}

  require('metronome').setCount(savedCountForAudioParamTests) // restore cold-start count (see note above) so ?test doesn't misalign live playback

  { // A value followed by another with no operator is reported; valid syntax stays quiet
    let savedWarn = parseWarnings.warn
    let warnings = []
    parseWarnings.warn = (msg) => warnings.push(msg)
    let warningsFor = (str) => { warnings = []; parseExpression(str, 'p.add'); return warnings }
    assert([`p.add: '[1,2]t8' ignored before 'x' (missing operator?). For section timing, put the x before the number: tx8`], warningsFor('[1,2]t8x'))
    assert([`p.add: '(1,2)' ignored before 'r' (missing operator?)`], warningsFor('(1,2)r'))
    assert([`p.add: '0.3' ignored before 'w' (missing operator?)`], warningsFor('1+0.3w'))
    assert([`p.add: 'foo' ignored before '[1]' (missing operator?)`], warningsFor('foo[1]'))
    assert([`p.add: 'abs' ignored before '(3)}' (missing operator?)`], warningsFor('{x:abs(3)}'))
    assert(2, warningsFor('1 2 3').length)
    for (let str of ['[1,2]tx8', '[1,2]xt8@f', '[1,2]r{seed:1}@e', '[1:_[2,1],2:_1]{time}', '[[0,10]:[9,19]]t2', '[1,2]:_8{time}',
      '(1,2)@f', '{r:1,g:2}', '{x,y:2}->x+y', 'foo{1}*-2', '-foo', '1 - 2', '-[1,2]t', '3/4b', '4#', '-6db', '#f00f', `'a b'`, '`0 1`+` on 8`',
      'this.foo>1 ?? 2 ?: 3', '(1,2)|3', '[1:!200ms,0]e@s', 'foo . bar', '']) {
      assert([], warningsFor(str))
    }
    parseWarnings.warn = savedWarn
  }

  console.log('Parse expression tests complete')
  }

  return parseExpression
})
