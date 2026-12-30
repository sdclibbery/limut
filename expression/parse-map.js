define(function(require) {
  let eatWhitespace = require('expression/eat-whitespace')
  let parseString = require('expression/parse-string')

  let key = (state) => {
    if (state.str.charAt(state.idx) === '\'') { // String quoted key
      state.idx += 1
      return parseString(state)
    }
    let char
    let result = ''
    while (char = state.str.charAt(state.idx).toLowerCase()) {
      if ((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '_' || char === '#' || char === '.' || char === '/') {
        result += char
        state.idx += 1
        continue
      }
      break
    }
    return result
  }

  // `{t+:x}` keys the entry 't+': a user function combines it with t's default (parse-var.js).
  // '/' needs no handling here: it is already a key character.
  let argOperator = (state) => {
    let str = state.str, idx = state.idx
    for (let op of ['>>','+','-','*','%','^']) {
      if (str.startsWith(op, idx) && str.charAt(idx+op.length) === ':') {
        state.idx += op.length
        return op
      }
    }
    return ''
  }

  let parseMapEntry = (state, _mapValueIndex, keys, values) => {
    eatWhitespace(state)
    let tryState = Object.assign({}, state)
    let k = key(tryState)
    if (k !== '') { k += argOperator(tryState) }
    eatWhitespace(tryState)
    if (k === '' || tryState.str.charAt(tryState.idx) !== ':') {
      // Try parse as keyless value instead
      let v = state.expression(state)
      eatWhitespace(state)
      if (v !== undefined) {
        if (_mapValueIndex === 0) {
          keys.push('value')
        } else {
          keys.push('value'+_mapValueIndex)
        }
        _mapValueIndex++
        values.push(v)
      }
      return _mapValueIndex
    }
    Object.assign(state, tryState)
    state.idx += 1
    eatWhitespace(state)
    let start = state.idx
    let v = state.expression(state)
    if (typeof v === 'function' && /^fx\W*$/.test(k)) { v._fxSource = state.str.slice(start, state.idx).trim() } // Identifies the fx chain (player/override-params.js)
    eatWhitespace(state)
    keys.push(k)
    values.push(v)
    return _mapValueIndex
  }

  let buildMap = (vs, keys) => {
    let result = {}
    for (let i=0; i<vs.length; i++) {
      result[keys[i]] = vs[i]
    }
    return result
  }

  let parseMap = (state) => {
    let keys = []
    let values = []
    let char
    eatWhitespace(state)
    if (state.str.charAt(state.idx) !== '{') { return }
    let _mapValueIndex = 0
    while (char = state.str.charAt(state.idx)) {
      if (char == '{' || char == ',') {
        state.idx += 1
        _mapValueIndex = parseMapEntry(state, _mapValueIndex, keys, values)
      } else if (char == '}') {
        state.idx += 1
        break
      } else {
        return undefined
      }
    }
    return buildMap(values, keys)
  }

  // TESTS
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let number = require('expression/parse-number') // Expressions should only be numbers in these tests for simplicity

  assert(undefined, parseMap({str:'',idx:0,expression:number}))
  assert(undefined, parseMap({str:'ff',idx:0,expression:number}))
  assert(undefined, parseMap({str:'k:v',idx:0,expression:number}))
  assert(undefined, parseMap({str:'(k:v)',idx:0,expression:number}))
  assert({}, parseMap({str:'{}',idx:0,expression:number}))
  assert({foo:0.5}, parseMap({str:'{foo:1/2}',idx:0,expression:number}))
  assert({foo:0.5}, parseMap({str:'{foo:1/2}',idx:0,expression:number}))
  assert({foo:0.5,bar:-1.5}, parseMap({str:'{foo:1/2,bar:-3/2}',idx:0,expression:number}))
  assert({foo:0.5,bar:-1.5}, parseMap({str:' \t{ \tfoo \t: \t1/2 \t, \tbar \t: \t-3/2 \t} \t',idx:0,expression:number}))
  assert({value:0.5}, parseMap({str:'{1/2}',idx:0,expression:number}))
  assert({value:0.5}, parseMap({str:' \t{ \t1/2 \t} \t',idx:0,expression:number}))
  assert({value:0.5,foo:2}, parseMap({str:'{1/2,foo:2}',idx:0,expression:number}))
  assert({value:0.5,foo:2}, parseMap({str:'{ \t1/2 \t, \tfoo \t: \t2 \t}',idx:0,expression:number}))
  assert({foo:2,value:0.5}, parseMap({str:'{foo:2,1/2}',idx:0,expression:number}))
  assert({value:1,value1:2,foo:2,value2:3}, parseMap({str:'{1,2,foo:2,3}',idx:0,expression:number}))
  assert(false, parseMap({str:'{}',idx:0,expression:()=>undefined}).hasOwnProperty('value'))
  assert({value:1,value1:2}, parseMap({str:'{1,2}',idx:0,expression:number}))
  assert({value:1,value1:2,value2:3}, parseMap({str:'{1,2,3}',idx:0,expression:number}))
  assert({value:0,'#':1}, parseMap({str:'{0,#:1}',idx:0,expression:number}))
  assert({'0':1}, parseMap({str:'{0:1}',idx:0,expression:number}))
  assert({'1':1}, parseMap({str:'{1:1}',idx:0,expression:number}))
  assert({'0.5':1}, parseMap({str:'{0.5:1}',idx:0,expression:number}))
  assert({'1/2':1}, parseMap({str:'{1/2:1}',idx:0,expression:number}))
  assert({'-':1}, parseMap({str:"{'-':1}",idx:0,expression:number}))
  assert({'a+':1,'b>>':2,'c/':3,'d':4}, parseMap({str:'{a+:1, b>>:2, c/:3, d:4}',idx:0,expression:number}))
  
  console.log('Parse map tests complete')
  }
    
  return parseMap
})