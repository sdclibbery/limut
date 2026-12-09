'use strict'
define(function(require) {
  let {combineOverrides} = require('player/override-params')

  let players = {
    instances: {},
    overrides: {},
    updating: false, // True while updateCode is parsing; continuous players must not latch their overrides yet
  }

  players.gc_reset = () => {
    for (let id in players.instances) {
      players.instances[id].marked = false
    }
  }
  players.gc_mark = (id) => {
    players.instances[id].marked = true
  }
  players.gc_sweep = () => {
    for (let id in players.instances) {
      if (!players.instances[id].marked) {
        if (players.instances[id].destroy) { players.instances[id].destroy() }
        if (players.instances[id]._fx && players.instances[id]._fx.destroy) { players.instances[id]._fx.destroy() }
        delete players.instances[id]
      }
    }
  }

  let reservedBuses = ['main', 'silent'] // Always-present buses (see play/main-bus.js); preserved across stops and not matched by override wildcards
  let isReservedBus = o => reservedBuses.includes(o)

  players.stopAll = () => {
    for (let id in players.instances) {
      if (isReservedBus(id)) { continue } // Preserve reserved buses so reverb tails keep playing
      if (players.instances[id].destroy) { players.instances[id].destroy() }
      if (players.instances[id]._fx && players.instances[id]._fx.destroy) { players.instances[id]._fx.destroy() }
    }
    let preserved = {}
    reservedBuses.forEach(id => { if (players.instances[id]) { preserved[id] = players.instances[id] } }) // Preserve reserved buses so they can be cleaned up when recreated on code update
    players.instances = preserved
    // A preserved bus that never took a beat must not start now: overrides are about to be cleared, so it
    // would latch a params set with no fx and mix dry to the output for the rest of the run
    Object.values(preserved).forEach(p => { if (p.cancelStart) { p.cancelStart() } })
    players.overrides = {}
  }

  players.getById = (id) => {
    if (!id) { return }
    return players.instances[id.toLowerCase()]
  }

  let isMain = o => isReservedBus(o) // Reserved buses; we don't apply wildcards to them

  players.isMatcher = (pattern) => pattern[0] === '!' || pattern.includes('*')

  players.matchIds = (pattern) => {
    let invert = false
    let oid = pattern
    if (pattern[0] === '!') {
      invert = true
      oid = pattern.substring(1)
    }
    let matches
    if (oid.includes('*')) {
      let re = new RegExp('^'+oid.replaceAll('*','.*')+'$')
      matches = Object.keys(players.instances).filter(id => id.match(re) && !isMain(id))
    } else {
      matches = [oid]
    }
    if (invert) {
      matches = Object.keys(players.instances).filter(id => !matches.includes(id) && !isMain(id))
    }
    return matches
  }

  players.expandOverrides = () => {
    let newOverrides = {}
    for (let k in players.overrides) {
      let matches = players.matchIds(k)
      matches.forEach(m => {
        newOverrides[m] = combineOverrides(newOverrides[m] || {}, players.overrides[k])
      })
    }
    players.overrides = newOverrides
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual) => {
      let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
      let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }

    let testOverrideWildcard = (instances, before, after) => {
      players.instances = {}
      instances.forEach(i => players.instances[i] = {})
      players.overrides = before
      players.expandOverrides()
      assert(after, players.overrides)
      players.instances = {}
      players.overrides = {}
    }

    testOverrideWildcard(['p1'], {'p*':{foo:1}}, {p1:{foo:1}})
    testOverrideWildcard(['p1','q1'], {'p*':{foo:1},q1:{bar:1}}, {p1:{foo:1},q1:{bar:1}})
    testOverrideWildcard(['p1','q1'], {'*':{foo:1}}, {p1:{foo:1},q1:{foo:1}})
    testOverrideWildcard(['p1','qp1'], {'p*':{foo:1}}, {p1:{foo:1}})
    testOverrideWildcard(['p1','p2'], {'p*':{foo:1}}, {p1:{foo:1},p2:{foo:1}})
    testOverrideWildcard(['p','qp'], {'*p':{foo:1}}, {p:{foo:1},qp:{foo:1}})
    testOverrideWildcard(['p','q'], {'*':{foo:1}}, {p:{foo:1},q:{foo:1}})
    testOverrideWildcard(['p1a','p2a','q1b'], {'p*a':{foo:1}}, {p1a:{foo:1},p2a:{foo:1}})
    testOverrideWildcard(['p1a','p2a','q1b'], {'*1*':{foo:1}}, {p1a:{foo:1},q1b:{foo:1}})

    testOverrideWildcard(['p1'], {p1:{bar:1},'*':{foo:1}}, {p1:{bar:1,foo:1}})
    testOverrideWildcard(['p1'], {'*':{foo:1},p1:{bar:1}}, {p1:{foo:1,bar:1}})

    testOverrideWildcard(['p1'], {'!p1':{foo:1}}, {})
    testOverrideWildcard(['p1'], {'!q1':{foo:1}}, {p1:{foo:1}})
    testOverrideWildcard(['p1','p2'], {'!q':{foo:1}}, {p1:{foo:1},p2:{foo:1}})
    testOverrideWildcard(['p1','p2'], {'!p1':{foo:1}}, {p2:{foo:1}})
    testOverrideWildcard(['p1','p2','q1'], {'!p*':{foo:1}}, {q1:{foo:1}})
    testOverrideWildcard(['p1','p2','q1'], {'!*1':{foo:1}}, {p2:{foo:1}})

    testOverrideWildcard(['p1','p2','r1','main'], {'!p*':{foo:1}}, {r1:{foo:1}})
    testOverrideWildcard(['p1','p2','r1','main'], {'!p1':{foo:1}}, {p2:{foo:1},r1:{foo:1}})
    testOverrideWildcard(['p1','p2','r1','main'], {'m*':{foo:1}}, {})
    testOverrideWildcard(['p1','p2','r1','main'], {'main':{foo:1}}, {main:{foo:1}})
    testOverrideWildcard(['p1','silent'], {'*':{foo:1}}, {p1:{foo:1}}) // silent is a reserved bus, excluded from wildcards
    testOverrideWildcard(['p1','silent'], {'silent':{foo:1}}, {silent:{foo:1}}) // but an explicit override still applies

    players.instances = {p1:{}, p2:{}, q1:{}, main:{}}
    assert(['p1','p2'], players.matchIds('p*'))
    assert(['q1'], players.matchIds('!p*'))
    assert(['x'], players.matchIds('x'))
    assert(true, players.isMatcher('!p1'))
    assert(false, players.isMatcher('p1'))
    players.instances = {}

    // stopAll destroys ordinary players, preserves the reserved buses, and cancels any start they
    // hadn't taken yet - otherwise a preserved bus latches the just-cleared overrides on the next beat
    let stopCalls = []
    players.instances = {
      p1: { destroy: () => stopCalls.push('p1 destroyed') },
      main: { cancelStart: () => stopCalls.push('main cancelled') },
    }
    players.overrides = { main: {fx:1} }
    players.stopAll()
    assert(['p1 destroyed','main cancelled'], stopCalls)
    assert(['main'], Object.keys(players.instances))
    assert({}, players.overrides)
    assert(false, players.updating)
    players.instances = {}

    players.instances = { pp: 5 }
    assert(5, players.getById('pp'))
    assert(5, players.getById('pP'))
    assert(undefined, players.getById('pO'))
    players.instances = {}

    console.log('Players tests complete')
  }
  
  return players
})
