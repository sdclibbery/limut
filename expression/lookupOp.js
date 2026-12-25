'use strict';
define(function(require) {
  let players = require('player/players')
  let sections = require('section/sections')
  let vars = require('vars')
  let {mainParam} = require('player/sub-param')
  let {evalParamFrame,evalFunctionWithModifiers} = require('player/eval-param')
  let {addVarFunction,remove} = require('predefined-vars')
  let playerPre = require('play/player-pre')
  let playerMeter = require('play/player-meter')
  let {isShaderNode,swizzleShaderNode} = require('draw/visualsynth/shader-node')
  let {noteFieldNode} = require('draw/visualsynth/shader-notes')

  // `x.foo{2}` with foo a var function is a call, not a map key lookup, so its result is the answer
  // (the same pipe as `x>>foo{2}`). A bare `x.foo` still falls through to the lookup below, so
  // map, player and section lookups are untouched. A chord on the left is excluded too: there the
  // RHS is an index into the chord and its args are time modifiers, eg (1,2,3,4).rand{seed:1}.
  let isVarFunctionCall = (l, r) => {
    if (Array.isArray(l)) { return false }
    if (typeof r !== 'function' || !r.isVarLookup || !r.hasOwnArgs) { return false }
    let target = vars.get(r._name)
    return typeof target === 'function' && target.isVarFunction
  }

  // `in.v` reads a channel off a visual node (see swizzleShaderNode). Taken from the name as
  // written, like the global lookup below, so it works even inside a lambda with an arg of the same
  // name. A callsite with its own args (tex{}.floor{1/40}) is a call, and so is a name that is a
  // var function: that is what keeps tex{}.abs the abs function rather than a swizzle of a,b,s.
  let shaderSwizzle = (l, originalR) => {
    if (!isShaderNode(l)) { return undefined }
    if (typeof originalR !== 'function' || !originalR.isVarLookup || originalR.hasOwnArgs) { return undefined }
    if (l._noteRecordBox !== undefined) { // notes{}' arg: n.age etc, ahead of the var function check so a field never becomes a call
      let field = noteFieldNode(l, originalR._name)
      if (field !== undefined) { return field }
    }
    let target = vars.get(originalR._name)
    if (typeof target === 'function' && target.isVarFunction) { return undefined }
    return swizzleShaderNode(l, originalR._name)
  }

  let lookupOp = (l,r, event,b,evalRecurse) => {
    let originalR = r
    if (l === undefined) { return undefined }
    if (r === undefined) { return l }
    if (typeof l === 'function' && typeof l._name === 'string' && typeof r === 'function' && typeof r._name === 'string' && l.modifiers === undefined) {
      let vl = vars.get(l._name) // Namespace type thing; eg osc.sin
      if ((typeof vl === 'object' || typeof vl === 'function') && vl[r._name] !== undefined) {
        r.namespace = l._name
        return r // Call the original RHS parse var function call, but using the LHS namespace the namespace
      }
    }
    l = evalRecurse(l, event,b)
    let swizzled = shaderSwizzle(l, originalR) // Checked before the call below, so a channel read never calls anything with the node as an argument
    if (swizzled !== undefined) { return swizzled }
    let ml = mainParam(l)
    if (typeof r === 'function' && typeof ml !== 'string') { // If LHS is a string, its either a player or 'this' or 'global', so aggregators (or any kind of calling a function on it) dont make sense
      r.args = l
      let v = evalFunctionWithModifiers(r,event,b, evalRecurse)
      if (typeof v === 'object' && v._finalResult) { return v.value } // This is the final result (eg aggregator), no further lookup needed
      if (isVarFunctionCall(l, originalR)) { return v } // An explicit callsite is a call: its result is the answer
      r = v
    }
    if (typeof ml === 'string' && typeof originalR._name === 'string') {
      r = originalR._name // Looked up by name, so don't eval a var of that name: `set key=sx.key` would recurse forever
    } else {
      r = evalRecurse(r, event,b)
    }
    if (Array.isArray(r)) {
      return r.map(rv => lookupOp(l, rv, event,b,evalRecurse)) // If RHS is a chord, map the lookup of each element
    }
    let mr = mainParam(r)
    if (Array.isArray(l)) {
      if (typeof mr === 'number') {
        return l[Math.floor(mr % l.length)] // Chord index
      } else {
        return l.map(lv => lookupOp(lv, mr, event,b,evalRecurse)) // Map lookup over the LHS
      }
    }
    if (typeof ml === 'string') {
      let key = mr
      if (typeof originalR._name == 'string') { key = originalR._name } // Use the string name not the parse-var evalled value for preference for global lookups (so you can use global.foo not global.'foo')
      if (ml.toLowerCase() === 'global') { // lookup on global vars
        return vars.get(key)
      }
      if (ml.toLowerCase() === 'this') { // lookup on this event
        if (key === 'time') { // Special case for per event time
          let eventTime = (me,mb) => mb - me.count
          eventTime.modifiers = originalR.modifiers // Carry over any time modifiers
          return evalFunctionWithModifiers(eventTime, event,b, evalRecurse) // Time relative to the start of this event
        }
        let v = event[key]
        v = evalRecurse(v, event,b) // Eval so that time modifiers get applied
        let lookupOpResult = (e,b,er) => v // Wrap into a function so we can set _chordPlaceholder to prevent doubling up of chords
        lookupOpResult._chordPlaceholder = true
        return lookupOpResult
      }
      if (sections.isKeyword(ml.toLowerCase())) { // lookup a param on the currently active section (section / sx)
        let section = sections.active
        if (sections.hasParam(section, key)) { return evalRecurse(sections.getParam(section, key), event,b) }
        return 0
      }
      let player = players.getById(ml)
      if (key === 'exists') { return (!!player || !!sections.getByName(ml)) ? 1 : 0 }
      if (key === 'pre') { // Tap this player's pre-fx audio output as a connectable node (works even before the player exists)
        let id = ml.toLowerCase()
        let result = (e,b,er) => playerPre.getConsumerTap(id, (e && e._destructor) || (event && event._destructor))
        result._chordPlaceholder = true // Prevent chord expansion building audio nodes
        return result
      }
      if (key === 'level' || key === 'prelevel') { // Measured audio level. Only an fx chain or a bus has a post-fx point of its own
        let id = ml.toLowerCase()
        let post = false
        if (key === 'level' && player) {
          if (player._input !== undefined) { post = true }
          else { // Not player._fx: it outlives removing fx=. Held through rests, when there are no events
            let es = player.events
            if (es && es.length) { player._levelPost = es[es.length-1].fx !== undefined }
            post = !!player._levelPost
          }
        }
        let level = () => playerMeter.playerLevel(id, post)
        level.interval = 'frame'
        return evalRecurse(level, event,b)
      }
      if (player) { // lookup a param on another player's events
        let originalB = evalRecurse((e,originalB) => originalB, event,b)
        let es = player.currentEvent(originalB)
        if (key === 'playing') { return es.length>0 ? 1 : 0 }
        let v = es.map(e => evalRecurse(e[key], e,b)) // Eval so that time modifiers get applied
        if (v.length === 0) { return 0 }
        if (v.length === 1) { return v[0] }
        return v
      } else {
        let section = sections.getByName(ml) // lookup a param on a named section
        if (sections.hasParam(section, key)) { return evalRecurse(sections.getParam(section, key), event,b) }
        return 0 // Not found as a player - should really return undefined now we have '?' operator, but this could be a breaking change
      }
    }
    if (typeof l === 'object' && !(l instanceof AudioNode)) {
      if (typeof mr === 'string') { mr = mr.toLowerCase() } // Case insensitive map lookup
      return l[mr] // Map lookup
    }
    return l // fallback: just return the LHS value
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

    let assert = (expected, actual) => {
      let x = JSON.stringify(expected)
      let a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }
    let er = evalParamFrame

    assert(undefined, lookupOp())
    assert(1, lookupOp(1, undefined))
    assert(undefined, lookupOp(undefined, 1, {},0,er))
    assert(2, lookupOp([1,2], 1, {},0,er))
    assert(2, lookupOp([1,2], 1.5, {},0,er))
    assert(1, lookupOp([1,2], 2, {},0,er))
    assert([2,3], lookupOp([1,[2,3]], 1, {},0,v=>v))

    assert([1,4], lookupOp([1,2,3,4], [0,3], {},0,er))

    assert(1, lookupOp({v:1}, 'v', {},0,er))
    assert({b:1}, lookupOp({a:{b:1}}, 'a', {},0,er))
    assert(1, lookupOp(lookupOp({a:{b:1}}, 'a', {},0,er), 'b', {},0,er))
    assert(undefined, lookupOp({foo:1}, 'bar', {},0,er))
    assert(undefined, lookupOp({foo:1}, 170, {},0,er))
    assert(1, lookupOp({foo:1}, 'Foo', {},0,er))

    players.instances.p1 = { currentEvent:(b)=>{ return []} }
    assert(0, lookupOp('p1', 'foo', {},0,er))
    delete players.instances.p1
  
    players.instances.p1 = { currentEvent:(b)=>{ return [{foo:b}]} }
    assert(0, lookupOp('p1', 'foo', {},0,(v)=>0))
    assert(2, lookupOp('p1', 'foo', {},2,(v)=>2))
    delete players.instances.p1
  
    players.instances.p1 = { currentEvent:(b)=>{ return [{foo:b},{foo:b}]} }
    assert([0,0], lookupOp('p1', 'foo', {},0,er))
    assert([2,2], lookupOp('p1', 'foo', {},2,er))
    delete players.instances.p1
  
    assert(0, lookupOp('p1', 'exists', {},0,er))
    players.instances.p1 = { currentEvent:(b)=>{ return []} }
    assert(1, lookupOp('p1', 'exists', {},0,er))
    delete players.instances.p1
  
    players.instances.p1 = { currentEvent:(b)=>{ return []} }
    assert(0, lookupOp('p1', 'playing', {},0,er))
    delete players.instances.p1
    players.instances.p1 = { currentEvent:(b)=>{ return [{}]} }
    assert(1, lookupOp('p1', 'playing', {},0,er))
    delete players.instances.p1
  
    assert(0, lookupOp('p1', 'foo', {},2,er))

    { // A var can share the name of the param it reads
      let {varLookup} = require('expression/parse-var')
      let key = varLookup('testkey', undefined, {})
      sections.active = { name:'drop', testkey:7 }
      sections.instances.drop = sections.active
      players.instances.p1 = { currentEvent:()=>{ return [{testkey:3}]} }
      vars.all().testkey = (e,b,evalRecurse) => lookupOp('sx', key, e,b,evalRecurse)
      assert(7, er(key, {}, 0))
      vars.all().testkey = (e,b,evalRecurse) => lookupOp('drop', key, e,b,evalRecurse)
      assert(7, er(key, {}, 0))
      vars.all().testkey = (e,b,evalRecurse) => lookupOp('p1', key, e,b,evalRecurse)
      assert(3, er(key, {}, 0))
      vars.all().testkey = (e,b,evalRecurse) => lookupOp('this', key, e,b,evalRecurse)
      assert(5, er(key, {testkey:5}, 0))
      vars.all().testkey = [1,2] // A chord var of that name doesn't duplicate the result
      assert(7, lookupOp('sx', key, {},0,er))
      delete vars.all().testkey
      delete players.instances.p1
      delete sections.instances.drop
      sections.active = undefined
    }

    // A named section counts as existing (even with no matching player)
    sections.instances.verse = { name:'verse' }
    assert(1, lookupOp('verse', 'exists', {},0,er))
    assert(0, lookupOp('nosuchsection', 'exists', {},0,er))
    delete sections.instances.verse

    // Named-section param lookup
    sections.instances.drop = { name:'drop', foo:0.5 }
    assert(0.5, lookupOp('drop', 'foo', {},0,er))
    assert(0, lookupOp('drop', 'nope', {},0,er)) // Unknown param
    assert(0, lookupOp('nosuchsection', 'foo', {},0,er)) // Unknown section
    sections.instances.drop = { name:'drop', foo:(e,b)=>b } // Function-valued param
    assert(2, lookupOp('drop', 'foo', {},2,er))
    delete sections.instances.drop

    // Active-section keyword lookup
    sections.active = { name:'drop', foo:0.5 }
    assert(0.5, lookupOp('section', 'foo', {},0,er))
    assert(0, lookupOp('section', 'nope', {},0,er)) // Unknown param
    assert(0.5, lookupOp('sx', 'foo', {},0,er)) // sx is an alias for section
    assert(0, lookupOp('sx', 'nope', {},0,er))
    sections.active = undefined
    assert(0, lookupOp('section', 'foo', {},0,er)) // No active section

    // `set` overrides on a section are folded into both lookup forms
    sections.instances.drop = { name:'drop', foo:0.5 }
    sections.overrides = { drop: { foo: 2, bar: 3 } }
    assert(2, lookupOp('drop', 'foo', {},0,er))    // overrides the section's own value
    assert(3, lookupOp('drop', 'bar', {},0,er))    // a param that only exists as an override
    assert(0, lookupOp('drop', 'nope', {},0,er))
    sections.active = sections.instances.drop
    assert(2, lookupOp('section', 'foo', {},0,er)) // same via the active-section keyword
    assert(3, lookupOp('sx', 'bar', {},0,er))
    sections.overrides = {}
    sections.activeOverrides = { foo: 7 }          // set section foo=7 targets whichever is active
    assert(7, lookupOp('section', 'foo', {},0,er))
    assert(7, lookupOp('drop', 'foo', {},0,er))    // drop is the active section
    sections.active = undefined
    assert(0.5, lookupOp('drop', 'foo', {},0,er))  // not active: the keyword override doesn't apply
    sections.activeOverrides = undefined
    delete sections.instances.drop

    assert(1, lookupOp('this', 'foo', {foo:1},0,er)())

    { // A live event param (the midi player's press, the gamepad player's lt:/rt:) keeps its frame
      // interval through `this.x` and the arithmetic around it, so a param built on it is
      // re-evaluated every frame rather than being set once when the note starts (eval-audio-params)
      let operator = require('expression/eval-operator')
      let live = () => 0.5
      live.interval = 'frame'
      let event = {press: live}
      let thisPress = (e,b,evalRecurse) => lookupOp('this', 'press', e,b, evalRecurse)
      assert({value:0.5,interval:'frame'}, evalParamFrame(thisPress, event, 0, {withInterval:true}))
      let add = (l,r) => l+r
      assert({value:0.75,interval:'frame'}, evalParamFrame(operator(add, 0.25, thisPress), event, 0, {withInterval:true}))
      let still = () => 0.5 // Without the frame interval it would be read once and left alone
      assert(0.5, evalParamFrame(thisPress, {press: still}, 0, {withInterval:true}))
    }

    addVarFunction('foo', (v)=>mainParam(v))
    assert(1, lookupOp(1, 'foo', {},0,er))
    assert(2, lookupOp(2, {value:'foo'}, {},0,er))
    remove('foo')

    // An explicit callsite on a var function is a call, so its result is the answer: x.foo{3} is foo{x,3}
    let {varLookup} = require('expression/parse-var')
    let mainNum = (v) => typeof mainParam(v) === 'number' ? mainParam(v) : 0
    vars.all().foo = (v) => mainNum(v)*10 + (v.value1||0) // Straight onto vars: varLookup reads it from there
    vars.all().foo.isVarFunction = true
    assert(23, lookupOp(2, varLookup('foo', {value:3}, {}), {},0,er)) // LHS takes the first slot, 3 shifts up
    assert(4, lookupOp([1,2,3,4], varLookup('foo', {value:3}, {}), {},0,er)) // A chord LHS still indexes: 23%4
    delete vars.all().foo

    // Channel reads on a visual node: `.v` is a swizzle, not a map lookup
    let {passthroughShaderNode} = require('draw/visualsynth/shader-node')
    let mockCtx = () => {
      let ctx = { statements: [] }
      ctx.addStatement = (expr) => { ctx.statements.push(expr); return 'v' + ctx.statements.length }
      return ctx
    }
    let channelRead = (name, args) => lookupOp(passthroughShaderNode(), varLookup(name, args, {}), {},0,er)
    let readSource = (name) => { let c = mockCtx(); channelRead(name).build('v0', c); return c.statements }
    assert(true, isShaderNode(channelRead('v')))
    assert(['v0', 'vec4((v1).y)'], readSource('v')) // One channel splats
    assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)'], readSource('vu')) // Several swizzle
    assert(['v0', 'vec4((v1).z, (v1).y, (v1).x, (v1).w)'], readSource('bgr'))
    assert(undefined, channelRead('nope')) // Not a swizzle: falls through to the map lookup

    // A var function whose name is also a valid swizzle stays a call (as abs, ie a,b,s, really is).
    // The shader maths functions answer with a final result, the same as abs does for a visual node
    vars.all().ab = (v) => { return {value:7, _finalResult:true} }
    vars.all().ab.isVarFunction = true
    assert(7, channelRead('ab'))
    delete vars.all().ab
    vars.all().vu = (v) => 9 // And a callsite with its own args is a call whatever the name
    vars.all().vu.isVarFunction = true
    assert(9, channelRead('vu', {value:1}))
    delete vars.all().vu

    players.instances.p1 = { currentEvent:()=>{ return [{foo:1}]} }
    players.instances.p2 = { currentEvent:()=>{ return [{foo:2}]} }
    assert([1,2], lookupOp(['p1','p2'], 'foo', {},0,er))
    delete players.instances.p1
    delete players.instances.p2

    // .pre — tap a player's pre-fx audio as a connectable node (works with no matching player)
    let preP1 = lookupOp('p1', 'pre', {},0,er)
    assert('function', typeof preP1)
    assert(true, !!preP1._chordPlaceholder) // Marked so chord expansion doesn't build nodes
    let nodeP1 = preP1({},0,er) // No _destructor: the shared registry node itself
    assert(true, nodeP1 instanceof AudioNode)
    assert(true, nodeP1 === lookupOp('p1', 'pre', {},0,er)({},0,er)) // Same id -> same registry node
    assert(true, nodeP1 !== lookupOp('p2', 'pre', {},0,er)({},0,er)) // Distinct id -> distinct node
    let registered = []
    let iso = preP1({_destructor:{ disconnect:(n)=>registered.push(n) }},0,er) // With a destructor: per-consumer isolation gain
    assert(true, iso instanceof AudioNode)
    assert(true, iso !== nodeP1) // Isolation gain, not the shared registry node
    assert(1, registered.length) // One teardown shim registered

    console.log('lookupOp tests complete')
  }
  return lookupOp
})