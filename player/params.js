'use strict';
define(function(require) {
  let parseExpression = require('expression/parse-expression')
  let eatWhitespace = require('expression/eat-whitespace')
  let {operators} = require('expression/operators')
  let {newOverride,combineOverride,applyOverrides} = require('player/override-params')

  let parseName = (state) => {
    let name = ''
    let char
    state.valueless = false
    while (char = state.str.charAt(state.idx)) {
      if (char == '=') {
        state.idx += 1
        let prevChar = state.str.charAt(state.idx - 2)
        let prevPrevChar = state.str.charAt(state.idx - 3)
        let isComment = prevChar == '/' && prevPrevChar == '/'
        if (!isComment && operators.hasOwnProperty(prevChar+prevPrevChar)) { // Two char operators
          return {name:name.slice(0,-2), operator:operators[prevChar+prevPrevChar]}
        }
        if (!isComment && operators.hasOwnProperty(prevChar)) { // Single char operators
          return {name:name.slice(0,-1), operator:operators[prevChar]}
        }
        return {name:name}
      } else if (char == ',') {
        state.valueless = true
        state.idx += 1
        return {name:name}
      } else {
        name = name+char
        state.idx += 1
      }
    }
    state.valueless = true
    return {name:name}
  }

  let brackets = {
    '[': ']',
    '(': ')',
    '{': '}',
  }

  let quotes = { '\'':true, '`':true }

  let parseValue = (state) => {
    let value = ''
    let char
    while (char = state.str.charAt(state.idx)) {
      if (quotes[char]) { // Take quoted strings whole, so a comma inside one doesn't end the param
        let quote = char
        value = value+char
        state.idx += 1
        while (char = state.str.charAt(state.idx)) {
          value = value+char
          state.idx += 1
          if (char === '\\') { // Escaped char; take the next one whatever it is
            value = value+state.str.charAt(state.idx)
            state.idx += 1
          } else if (char === quote) {
            break
          }
        }
      } else if (brackets[char]) {
        value = value+char
        state.bracketStack.push(brackets[char])
        state.idx += 1
      } else if (char == state.bracketStack[state.bracketStack.length-1]) {
        value = value+char
        state.bracketStack.pop()
        state.idx += 1
      } else if (char == ',' && state.bracketStack.length == 0) {
        state.idx += 1
        return value
      } else {
        value = value+char
        state.idx += 1
      }
    }
    return value
  }

  let paramAliases = { env: 'envelope' }

  let parseParam = (state) => {
    eatWhitespace(state)
    if (state.str.charAt(state.idx) === ',') {
      state.idx++
      return true
    }
    let {name, operator} = parseName(state)
    let value
    if (state.valueless) {
      value = '1'
    } else {
      value = parseValue(state).trim()
    }
    name = name.trim().toLowerCase()
    name = paramAliases[name] || name
    if (name) {
      // px is the visual node chain: seed it with the incoming pixel value so a call at the head of
      // the chain has something to consume, ie px=floor{1/40}>>tex{} needs no explicit id. It goes
      // in as source text rather than around the parsed expression because >> is left associative,
      // so this lands at the head of the chain rather than on top of the whole tree. (An implicit
      // seed is offered to that head call, not forced on it: see connectOp.)
      if (name === 'px' && !operator) { value = 'id>>'+value }
      let v = parseExpression(value, (state.context?state.context+'.':'')+name)
      if (operator) { v = newOverride(v, operator, value) }
      else if (name === 'fx') { v = newOverride(v, undefined, value) } // Force override object so that _fxString is correctly set
      state.params[name] = combineOverride(state.params[name], v)
      return true
    }
    return false
  }

  let parseParams = (paramsStr, context) => {
    let state = {
      str: paramsStr,
      idx: 0,
      params: {},
      bracketStack: [],
      context: context,
    }
    while (parseParam(state)) {}
    return state.params
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let {evalParamFrame} = require('player/eval-param')
  let ev = (i,c) => {return{idx:i,count:c}}
  let p
  
  assert({}, parseParams(''))
  assert({}, parseParams('=1'))
  assert({dur:1}, parseParams('dur=1'))
  assert({dur:1}, parseParams('Dur=1'))
  assert({dur:1, oct:4}, parseParams('dur=1, oct=4'))
  assert({dur:4, oct:5, dec:2, att:2}, parseParams('dur=4, oct=5, dec=2, att=2'))
  assert({dur:1/2}, parseParams('dur=1/2'))
  assert({dur:1, oct:4}, parseParams('dur=1,oct=4'))
  assert({dur:1, oct:4}, parseParams(',,dur=1,,,oct=4,,'))
  assert({envelope:'simple'}, parseParams("env='simple'"))
  assert({envelope:'simple'}, parseParams("Env='simple'"))
  assert(['envelope'], Object.keys(parseParams("env=1, envelope=2")))
  assert({t:'a'}, parseParams("t='a'"))
  assert({s:'abc'}, parseParams("s='abc'"))
  assert({s:'a b  c'}, parseParams("s='a b  c'"))
  assert({s:'http://a.com/Bc.mp3'}, parseParams("s='http://a.com/Bc.mp3'"))
  assert({window:1}, parseParams("window"))
  assert({amp:3,window:1,rate:2}, parseParams("amp=3, window, rate=2"))
  assert({amp:3,window:1}, parseParams("amp=3, window"))
  assert({window:1,rate:2}, parseParams("window, rate=2"))
  assert('event', parseParams("fore=[0,1]r").fore.interval)
  assert('event', parseParams("fore=[0,1]r4").fore.interval)
  assert('frame', parseParams("fore=[0,1]r@f").fore.interval)

  let exp = parseParams("amp=[0,1]t4@e+[2:3]l1@f").amp
  assert(2, evalParamFrame(exp, ev(0,0), 0))
  assert(3, evalParamFrame(exp, ev(0,0), 1))
  assert(2, evalParamFrame(exp, ev(0,0), 2))
  assert(3, evalParamFrame(exp, ev(0,0), 3))
  assert(2, evalParamFrame(exp, ev(0,0), 4))
  assert(3, evalParamFrame(exp, ev(0,0), 5))
  assert(3, evalParamFrame(exp, ev(4,4), 4))
  assert(4, evalParamFrame(exp, ev(4,4), 5))

  p = parseParams('add+=2')
  assert(true, Array.isArray(p.add))
  assert(true, p.add._override)
  assert({add:3}, applyOverrides({add:1}, p))
  
  p = parseParams('add += 2')
  assert(true, Array.isArray(p.add))
  assert(true, p.add._override)

  assert({'add+':2}, parseParams('add+ =2'))

  assert({add:2}, applyOverrides({}, parseParams('add+=2')))
  assert({add:3}, applyOverrides({}, parseParams('add=1, add+=2')))
  assert({add:2}, applyOverrides({}, parseParams('add+=1, add=2')))

  let e = ev(); e._destructor = require('play/destructor')()
  assert(true, evalParamFrame(applyOverrides({}, parseParams('chain>>=mockaudionode')).chain, e,0) instanceof AudioNode)

  assert({foo:0,bar:1}, applyOverrides({}, parseParams('foo=1==2, bar=3==3')))
  assert({foo:0,bar:1}, applyOverrides({}, parseParams('foo=1>=2, bar=3>=3')))
  assert({foo:0,bar:2}, applyOverrides({}, parseParams('foo=7<=5, bar=2')))

  assert({_fxString:'2',fx:2}, applyOverrides({}, parseParams('fx=2')))
  assert({_fxString:'3',fx:3}, applyOverrides({}, parseParams('fx=2,fx=3')))
  assert({_fxString:'2',fx:2}, applyOverrides({}, parseParams('fx>>=2')))
  assert({_fxString:'2+3',fx:5}, applyOverrides({}, parseParams('fx=2,fx+=3')))
  e = ev(); e._destructor = require('play/destructor')()
  assert('mockaudionode>>mockaudionode', evalParamFrame(applyOverrides({}, parseParams('fx=mockaudionode,fx>>=mockaudionode'))._fxString, e,0))

  assert({lpf:{value:300,q:10}}, applyOverrides({}, parseParams('lpf=300, lpf.q=10')))
  assert({fore:{h:1,v:0.5}}, applyOverrides({}, parseParams('fore={h:1}, fore.v=1/2')))
  assert({lpf:{value:300,q:15}}, applyOverrides({}, parseParams('lpf={300,q:10}, lpf.q+=5')))
  assert({lpf:{value:300,q:15}}, applyOverrides({}, parseParams('lpf={300,q:10}, lpf.q += 5')))
  assert({lpf:300}, applyOverrides({}, parseParams('lpf.q=10, lpf=300')))
  assert({lpf:{value:300,q:20}}, applyOverrides({lpf:{value:300,q:5}}, parseParams('lpf.q=10, lpf.q*=2')))
  assert({lpf:{value:400,q:5}}, applyOverrides({lpf:{value:300,q:5}}, parseParams('lpf.value+=100')))
  assert({value:300,q:10}, evalParamFrame(applyOverrides({}, parseParams('lpf=[300,400]t1, lpf.q=10')).lpf, ev(0,0), 0))
  assert({value:400,q:10}, evalParamFrame(applyOverrides({}, parseParams('lpf=[300,400]t1, lpf.q=10')).lpf, ev(1,1), 1))

  console.log("Params tests complete")
  }
  
  return parseParams
});
