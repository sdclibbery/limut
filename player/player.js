'use strict'
define((require) => {
  let playerTypes = require('player/player-types')
  let metronome = require('metronome')
  var parseParams = require('player/params')
  var players = require('player/players')
  let standardPlayer = require('player/standard')
  let continuousPlayer = require('player/continuous')
  var followPlayer = require('player/follow')
  var {midiPlayer, avw2Player} = require('player/midi')
  var {gamepadPlayer} = require('player/gamepad')
  var {keyboardPlayer} = require('player/keyboard')
  var expandChords = require('player/expand-chords')
  let {evalParamFrame} = require('player/eval-param')
  let {mainParam,mainParamUnits,subParam} = require('player/sub-param')
  let {applyOverride,applyOverrides,applyOverridesInPlace,combineOverride,newOverride} = require('player/override-params')
  let {operators} = require('expression/operators')
  let {clearCallTree} = require('player/callstack')
  let consoleOut = require('console')
  let {xmur3} = require('functions/rand')

  let swingPushAt = (count, swingPercent, swingPeriod) => {
    let swingBeatFraction = (count % (swingPeriod*2)) / (swingPeriod*2)
    let maxSwingPush = (swingPercent - 50) / 50
    let lerp
    if (swingBeatFraction < 1/2) {
      lerp = swingBeatFraction*2
    } else {
      lerp = (1-swingBeatFraction)*2
    }
    return lerp*maxSwingPush*swingPeriod
  }

  let applySwing = (event, beat) => {
    let swingParam = evalParamFrame(event.swing, event, event.count)
    let swingPercent = mainParam(swingParam, 50)
    if (swingPercent === 50) { return }
    let swingPeriod = subParam(swingParam, 'period', 1/4)
    let swingBeatPushAtStart = swingPushAt(event.count, swingPercent, swingPeriod)
    let swingBeatPushAtEnd = swingPushAt(event.count+event.dur, swingPercent, swingPeriod)
    event._time += swingBeatPushAtStart * beat.duration
    event.count += swingBeatPushAtStart
    event.dur += swingBeatPushAtEnd - swingBeatPushAtStart
  }

  let hashUnit = (seed, stream, x) => xmur3(xmur3(xmur3(seed) + stream) + x) / 4294967296
  let stringSeed = (s) => {
    let h = 0
    for (let i = 0; i < s.length; i++) { h = Math.imul(h ^ s.charCodeAt(i), 2654435761) }
    return h >>> 0
  }
  // Value noise octaves at 1..16 beats approximate 1/f. Each octave's variance is (1/3)*(26/35) for
  // smoothstep-interpolated uniform knots, so five sum to 26/21.
  let humanDrift = (seed, count) => {
    let sum = 0
    for (let k = 0; k < 5; k++) {
      let x = count / (1 << k) + k*0.37
      let i = Math.floor(x)
      let f = x - i
      let s = f*f*(3-2*f)
      let a = hashUnit(seed, k, i)*2-1
      let b = hashUnit(seed, k, i+1)*2-1
      sum += a + (b-a)*s
    }
    return sum / Math.sqrt(26/21)
  }
  let humanJitter = (seed, count) => // Sum of three uniforms in -1..1: unit variance, near Gaussian
    hashUnit(seed, 5, count)*2 + hashUnit(seed, 6, count)*2 + hashUnit(seed, 7, count)*2 - 3
  let humanOffset = (seed, count) => {
    let z = Math.sqrt(0.7)*humanDrift(seed, count) + Math.sqrt(0.3)*humanJitter(seed, count)
    return Math.min(Math.max(z, -2.5), 2.5)
  }

  let applyHuman = (event, beat, playerId) => {
    let hp = evalParamFrame(event.human, event, event.count)
    let amount = mainParam(hp, 0)
    if (!amount) { return }
    let seed = subParam(hp, 'seed', undefined)
    seed = seed === undefined ? stringSeed(String(playerId)) : seed
    let push = Math.max(amount*0.01*humanOffset(seed, event.count) / beat.duration, -0.05) // Early limit stays inside the metronome's 0.1 beat lookahead
    event._time += push * beat.duration
    event.count += push
  }

  let applyQuantise = (event, beat) => {
    let q = evalParamFrame(event.quantise, event, event.count)
    let grid = mainParam(q, 0)
    if (!grid || grid <= 0) { return }
    let newCount = Math.round(event.count / grid) * grid
    if (newCount < beat.count) { newCount = Math.ceil(event.count / grid) * grid }
    let push = newCount - event.count
    event._time += push * beat.duration
    event.count = newCount
  }

  // `{add+:2}` arrives keyed 'add+' (expression/parse-map.js); make it an override as `set p add+=2` would
  let opKeyRegex = /^(.+?)(>>|[-+*\/%^])$/
  let mapToOverrides = (map) => {
    if (typeof map !== 'object') { return map }
    let hasOpKey = false
    for (let k in map) { if (opKeyRegex.test(k)) { hasOpKey = true; break } }
    if (!hasOpKey) { return map }
    let result = {}
    for (let k in map) {
      let match = opKeyRegex.exec(k)
      if (!match) { result[k] = map[k]; continue }
      let name = match[1]
      if (name === 'value' || name === '_time') { continue } // value is the main param here, not an event param
      result[name] = combineOverride(result[name], newOverride(map[k], operators[match[2]]))
    }
    return result
  }

  let applyDelay = (event, beat) => {
    let dp = mapToOverrides(evalParamFrame(event.delay, event, event.count, {evalToObjectOrPrimitive:true}))
    let d = evalParamFrame(mainParamUnits(dp, 'b', 0), event, event.count)
    event._time += d*beat.duration
    event.count += d
    event.delay = undefined // prevent the just-fired delay from re-firing; override map below can set a new value
    applyOverridesInPlace(event, dp)
  }

  let expandSingleStutterEvent = (event) => {
    let sp = mapToOverrides(evalParamFrame(event.stutter, event, event.count, {evalToObjectOrPrimitive:true}))
    let s = Math.max(Math.floor(evalParamFrame(mainParam(sp, 1), event, event.count)), 1)
    if (s == 1) {
      event.stutter = undefined // prevent re-firing on subsequent recursive passes
      return [event]
    }
    let durOverride = undefined
    let lambdas = []
    let overrides = sp
    if (typeof sp === 'object') {
      if (sp.dur !== undefined) {
        let d = evalParamFrame(applyOverride({dur: event.dur / s}, 'dur', sp.dur), event, event.count)
        durOverride = mainParamUnits(d, 'b', 0)
      }
      overrides = {}
      for (let k in sp) {
        let v = sp[k]
        if (typeof v === 'function' && v.isUserFunction) {
          lambdas.push(v)
        } else {
          overrides[k] = v
        }
      }
    }
    let dur = durOverride !== undefined ? durOverride : event.dur / s
    let result = []
    for (let i = 0; i < s; i++) {
      let e = Object.assign({}, event)
      e.stutter = undefined // clear before overrides; an override map / lambda result can then set a new stutter for the next recursive pass
      if (i > 0) {
        if (typeof sp === 'object') {
          for (let n = 0; n < i; n++) { applyOverridesInPlace(e, overrides) } // Repeated so that operators accumulate from copy to copy
        }
        lambdas.forEach(fn => {
          let lambdaResult = fn(e, e.count, evalParamFrame, {value: i})
          if (lambdaResult && typeof lambdaResult === 'object' && !Array.isArray(lambdaResult)) {
            applyOverridesInPlace(e, mapToOverrides(lambdaResult))
          }
        })
      }
      e.dur = dur
      e.count += i*dur
      e._time += i*dur*event.beat.duration
      result.push(e)
    }
    return result
  }

  let MAX_EXPAND_DEPTH = 8
  let processDelayAndStutter = (event, depth) => {
    if (depth > MAX_EXPAND_DEPTH) {
      console.warn('Stutter/delay nesting exceeded depth', MAX_EXPAND_DEPTH)
      return [event]
    }
    applyDelay(event, event.beat)
    let copies = expandSingleStutterEvent(event)
    if (copies.length === 1 && copies[0].stutter === undefined && copies[0].delay === undefined) {
      return copies
    }
    return copies.flatMap(e => processDelayAndStutter(e, depth + 1))
  }

  // _type is a listing category, with an include's name appended for its presets ('visual dmx')
  let isVisualType = (factory) => typeof factory._type === 'string' && factory._type.split(' ')[0] === 'visual'

  let playerNumber = 0
  let player = (playerId, playerType, patternStr, paramsStr, linenum) => {
    if (!patternStr) { patternStr = '' } // Default pattern is applied in the standard player, so an absent pattern is distinguishable there
    if (!paramsStr) { paramsStr = '' } // Default if missing params string
    // Create player
    let playerFactory = playerTypes[playerType.toLowerCase()]
    if (!playerFactory) { throw 'Player type "'+playerType+'" not found' }
    let oldPlayer = players.getById(playerId)
    let transferFxChain = !!oldPlayer ? oldPlayer._fx : undefined
    let transferEvents = !!oldPlayer ? oldPlayer.events : undefined
    // Continuous player, no events
    if (playerFactory.create) {
      let player = continuousPlayer(playerFactory, paramsStr, playerId, playerFactory.baseParams, transferFxChain, transferEvents)
      player.id = playerId
      player.type = playerType
      player.baseType = playerFactory._base || playerType.toLowerCase()
      player.visual = isVisualType(playerFactory)
      player.keepState = {}
      return player
    }
    if (oldPlayer && oldPlayer.destroy) { oldPlayer.destroy(true) } // If new player is not continuous, make sure old one still gets destroyed. Replaced, not gone: it hands its events to the player below, so a keyboard/gamepad/midi note held across the update is not cut
    // Normal player
    let player = {
      id: playerId,
      _num: playerNumber,
      type: playerType,
      baseType: playerFactory._base || playerType.toLowerCase(),
      visual: isVisualType(playerFactory),
      keepState: {},
      _fx: transferFxChain,
      events: transferEvents,
    }
    playerNumber++
    // A player type may declare its own teardown. players.gc_sweep and players.stopAll both call
    // destroy() with no argument, so a removed player tears down synchronously; player.js calls it
    // with `true` above when the player is only being replaced by an edit.
    if (playerFactory.destroy) { player.destroy = (replaced) => playerFactory.destroy(playerId, replaced) }
    player.play = (es) => {
      if (player.events === undefined) { player.events = [] }
      let timeNow = metronome.timeNow()
      player.events = player.events.filter(e => {
        if (e.endTime === undefined) { return timeNow < e._time + 10 } // Filter out events with no endTime but only if they've been hanging around for ages
        return timeNow < e.endTime // Filter out events that are complete
      })
      return es
        .filter(e => e.amp === undefined || typeof e.amp === 'function' || e.amp > 0)
        .forEach(e => {
          e._player = player
          try {
            playerFactory.play(e)
          } catch (err) {
            // Caught per event so one bad note doesn't take the rest of the beat (or of a chord) with
            // it, and because the event never gets registered below: nothing could ever release it, so
            // whatever the synth had already built would render for the life of the page
            consoleOut('🔴 Run Error from player '+player.id+': ' + err)
            console.log(err)
            if (!!e._destructor) { e._destructor.destroy() }
            clearCallTree()
            return
          }
          e.countToTime = (count) => e.beat.time + (count-e.beat.count)*e.beat.duration
          e.pulse = (ev,b, evalRecurse) => {
            let t = e.countToTime(b)
            if (t<e._time || t>e.endTime) { return 0 }
            let endTime = e.endTime
            if (endTime > t+1) { endTime = t+1 } // Limit endTime for pulse calculation
            let l = endTime - e._time
            let x = (t - e._time) / l
            let pulse = Math.pow(x < 1/5 ? x*5 : 1-(x*6/5-1/5), 1/2)
            let vel = evalRecurse(ev.vel, ev,b) || 0
            return pulse*vel
          }
          player.events.push(e)
        })
    }
    player.currentEvent = (b) => {
      let es = player.events
      if (!es) { return [] }
      es = es.filter(e => {
        let t = e.countToTime(b)
        let endTime = e.endTime
        if (!endTime) { endTime = e._time + e.dur*e.beat.duration }
        return (t > e._time-0.0001) && (t < endTime)
      })
      return es
    }
    player.getEventsForBeatBase
    if (patternStr.startsWith('follow')) { // Follow player
      let params = parseParams(paramsStr, playerId)
      player.getEventsForBeatBase = followPlayer(patternStr.slice(6).trim(), params, player, playerFactory.baseParams)
    } else if (patternStr.startsWith('midi')) { // Midi player
      let params = parseParams(paramsStr, playerId)
      player.getEventsForBeatBase = () => [] // Cannot predict events for the next beat so nothing here
      midiPlayer(patternStr.slice(4).trim(), params, player, playerFactory.baseParams)
    } else if (patternStr.startsWith('avw2')) { // Keytar player
      let params = parseParams(paramsStr, playerId)
      player.getEventsForBeatBase = () => [] // Cannot predict events for the next beat so nothing here
      avw2Player(patternStr.slice(4).trim(), params, player, playerFactory.baseParams)
    } else if (patternStr.startsWith('gamepad')) { // Gamepad player
      let params = parseParams(paramsStr, playerId)
      player.getEventsForBeatBase = () => [] // Cannot predict events for the next beat so nothing here
      gamepadPlayer(patternStr.slice(4).trim(), params, player, playerFactory.baseParams)
    } else if (patternStr.startsWith('keyboard')) { // Keyboard player, mainly for testing
      let params = parseParams(paramsStr, playerId)
      player.getEventsForBeatBase = () => [] // Cannot predict events for the next beat so nothing here
      keyboardPlayer(params, player, playerFactory.baseParams)
    } else if (playerFactory.stopped) {
      player.getEventsForBeatBase = () => []
    } else {
      player.getEventsForBeatBase = standardPlayer(patternStr, paramsStr, player, playerFactory.baseParams)
      player._standardPlayer = true
    }
    player.linenum = linenum
    player.getEventsForBeatRaw = (beat) => {
      if (player.lastRawEventCount === beat.count) {
        return player.lastRawEvents // Return previously calculated events (this may happen for a follow player for example)
      }
      let events = player.getEventsForBeatBase(beat)
      player.lastRawEvents = events
      player.lastRawEventCount = beat.count
      return events
    }
    player.processEvents = (events) => {
      events.forEach(e => e.linenum = player.linenum)
      let overrides = players.overrides[player.id] || {}
      if (player._standardPlayer && (overrides.dur !== undefined || overrides.pattern !== undefined)) {
        overrides = Object.assign({}, overrides)
        delete overrides.dur // dur override already applied to pattern timing in standard player
        delete overrides.pattern // pattern override already applied to the pattern itself in standard player
      }
      events = events.map(e => applyOverrides(e, overrides))
      events = expandChords(events)
      events = events.flatMap(e => processDelayAndStutter(e, 0))
      events.forEach(e => applyQuantise(e, e.beat))
      events.forEach(e => applySwing(e, e.beat))
      events.forEach(e => applyHuman(e, e.beat, player.id))
      events.forEach(e => e.player = player.id)
      return events
    }
    player.getEventsForBeat = (beat) => {
      let events = player.getEventsForBeatRaw(beat)
      events = events.map(event => {
        let eventToPlay = Object.assign({}, event)
        eventToPlay.beat = beat
        if (eventToPlay.sound === undefined) {
          eventToPlay.sound = event.value
        }
        eventToPlay._time = beat.time + event._time*beat.duration
        return eventToPlay
      })
      return player.processEvents(events)
    }
    return player
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
  let vars = require('vars').all()

  let assert = (expected, actual, msg) => {
    let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(3) : v)
    let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(3) : v)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}${msg?'\n'+msg:''}`) }
  }
  let assertNotEqual = (expected, actual) => {
    if (actual === expected) { console.trace(`Assertion failed.\n>>Expected ${expected}\n to be different than actual: ${actual}`) }
  }
  let assertHas = (expected, actual) => {
    for (let k in expected) {
      assert(expected[k], actual[k], `for ${k}`)
    }
  }
  let assertNotSame = (vs) => {
    for (let i=0; i<vs.length; i++) {
      for (let j=i+1; j<vs.length; j++) {
        if (vs[i] === vs[j]) {
          console.trace(`Assertion failed.\n>>Expected values to all be different ${vs}}`)
          return
        }
      }
    }
  }
  let p,e,es,p1,p2
  let {evalParamFrame} = require('player/eval-param')
  let ev = (i,c,d) => {return{idx:i,count:c,dur:d}}

  p = player('p', 'play', 'xo', 'amp=2', 0)
  assert('p', p.id)
  assert('function', typeof p.getEventsForBeat)
  assert('function', typeof p.play)
  assert(2, p.getEventsForBeat({count:0})[0].amp)

  p = player('p', 'play', '', '', 0)
  assert('p', p.id)
  assert('function', typeof p.getEventsForBeat)
  assert('function', typeof p.play)
  assert(0, p.getEventsForBeat({count:0})[0].value)

  p = player('p', 'play', '', 'amp=2', 0)
  assert('p', p.id)
  assert('function', typeof p.getEventsForBeat)
  assert('function', typeof p.play)
  assert(2, p.getEventsForBeat({count:0})[0].amp)

  e = player('p', 'play', 'x', 'delay=0').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(0, e._time)
  assert(0, e.count)
  assert(1/2, e.dur)

  e = player('p', 'play', 'x', 'delay=1/2').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(1/2, e._time)
  assert(1/2, e.count)

  e = player('p', 'play', 'x', 'delay=1/2').getEventsForBeat({time:0, count:0, duration:1/2})[0]
  assert(1/4, e._time)
  assert(1/2, e.count)

  es = player('p', 'play', '-', 'dur=1/4').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,1/4,1/2,3/4], es.map(e => e._time))
  assert([0,1/4,1/2,3/4], es.map(e => e.count))
  assert([1/4,1/4,1/4,1/4], es.map(e => e.dur))

  es = player('p', 'play', '-', 'dur=1/4, swing=75').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,3/8,1/2,7/8], es.map(e => e._time))
  assert([0,3/8,1/2,7/8], es.map(e => e.count))
  assert([3/8,1/8,3/8,1/8], es.map(e => e.dur))

  es = player('p', 'play', '-', 'dur=1, swing=75').getEventsForBeat({time:0, count:0, duration:1})
  assert([0], es.map(e => e._time))
  assert([0], es.map(e => e.count))
  assert([1], es.map(e => e.dur))

  es = player('p', 'play', '-', 'dur=1/4, swing=60').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,0.3,1/2,0.8], es.map(e => e._time))

  es = player('p', 'play', '-', 'dur=1/4, delay=1/4, swing=75').getEventsForBeat({time:0, count:0, duration:1})
  assert([3/8,1/2,7/8,1], es.map(e => e._time))

  es = player('p', 'play', '-', 'dur=1/4, swing=75').getEventsForBeat({time:10, count:10, duration:1})
  assert([10,10.375,10.5,10.875], es.map(e => e._time))

  es = player('p', 'play', '[--]', 'dur=1/2, swing=66').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,0.33,0.5,0.83], es.map(e => e._time))

  es = player('p', 'play', '[----]', 'dur=1/2, swing=66').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,0.165,0.33,0.415,0.5,0.665,0.83,0.915], es.map(e => e._time))

  es = player('p', 'play', '-', 'dur=1/4, swing={75,period:1/4}').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,3/8,1/2,7/8], es.map(e => e._time))
  assert([0,3/8,1/2,7/8], es.map(e => e.count))
  assert([3/8,1/8,3/8,1/8], es.map(e => e.dur))

  es = player('p', 'play', '-', 'dur=1/2, swing={75,period:1/2}').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,3/4], es.map(e => e._time))
  assert([0,3/4], es.map(e => e.count))
  assert([3/4,1/4], es.map(e => e.dur))

  es = player('p', 'play', '-', 'dur=1/4, swing={75,period:1/2}').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,3/8,3/4,7/8], es.map(e => e._time))
  assert([0,3/8,3/4,7/8], es.map(e => e.count))
  assert([3/8,3/8,1/8,1/8], es.map(e => e.dur))

  let humanOffsets = (id, params, beats) => {
    let hp = player(id, 'play', '-', params)
    let os = []
    for (let b = 0; b < beats; b++) {
      hp.getEventsForBeat({time:b, count:b, duration:1}).forEach((e,i) => os.push(e._time - b - i*e.dur))
    }
    return os
  }
  let sd = (xs) => { let m = xs.reduce((a,x)=>a+x,0)/xs.length; return Math.sqrt(xs.reduce((a,x)=>a+(x-m)*(x-m),0)/xs.length) }
  let lag1 = (xs) => { let m = xs.reduce((a,x)=>a+x,0)/xs.length; let n=0, d=0; for (let i=0;i<xs.length;i++) { d+=(xs[i]-m)*(xs[i]-m); if (i>0) n+=(xs[i]-m)*(xs[i-1]-m) } return n/d }

  es = player('p', 'play', '-', 'dur=1/4, human=0').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,1/4,1/2,3/4], es.map(e => e._time))

  let hos = humanOffsets('p', 'dur=1/4, human=1', 500)
  assert(true, hos.every(o => Math.abs(o) <= 0.025+1e-9), 'human offsets within 2.5 sigma')
  assert(true, sd(hos) > 0.007 && sd(hos) < 0.013, 'human sd near 10ms '+sd(hos))
  assert(true, lag1(hos) > 0.3, 'human offsets correlated '+lag1(hos))
  es = player('p', 'play', '-', 'dur=1/4, human=1').getEventsForBeat({time:0, count:0, duration:1})
  assert(true, es.every((e,i) => Math.abs((e.count - i/4) - (e._time - i/4)) < 1e-9), 'human moves count with time')

  hos = humanOffsets('p', 'dur=1/4, human=10', 200)
  assert(true, hos.every(o => o >= -0.05-1e-9) && hos.some(o => o < -0.0499), 'human early clamp')

  assert(humanOffsets('p1', 'dur=1/4, human={1,seed:3}', 8), humanOffsets('p2', 'dur=1/4, human={1,seed:3}', 8))
  assertNotSame([humanOffsets('p1', 'dur=1/4, human=1', 1)[0], humanOffsets('p2', 'dur=1/4, human=1', 1)[0]])

  let beat0 = {time:0, count:0, duration:1}
  let hd = player('p', 'play', 'x', 'dur=1, delay=1/2, human={1,seed:3}').getEventsForBeat(beat0)[0]
  let hplain = player('p', 'play', 'xx', 'dur=1/2, human={1,seed:3}').getEventsForBeat(beat0)[1]
  assert(hplain._time, hd._time, 'human offset follows the delayed count')
  assert(hplain.count, hd.count)
  assert(true, Math.abs(hd._time - 1/2) > 0 && Math.abs(hd._time - 1/2) <= 0.025, 'human moves delayed event')

  let sw = player('p', 'play', '-', 'dur=1/4, swing=75').getEventsForBeat(beat0)
  let hsw = player('p', 'play', '-', 'dur=1/4, swing=75, human={1,seed:3}').getEventsForBeat(beat0)
  assert(sw.map(e => e.dur), hsw.map(e => e.dur), 'human keeps swung durations')
  assert(true, hsw.every((e,i) => Math.abs(e._time - sw[i]._time) <= 0.025) && hsw.some((e,i) => e._time !== sw[i]._time), 'human moves swung events a little')
  let hswAt = player('p', 'play', 'xxxxxxxx', 'dur=1/8, human={1,seed:3}').getEventsForBeat(beat0)[3]
  assert(hswAt._time, hsw[1]._time, 'human offset follows the swung count')

  es = player('p', 'play', '(047)', 'dur=1, human=1').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)
  assert(true, es[0]._time !== 0 && es.every(e => e._time === es[0]._time), 'human chord voices move together')

  p = player('p', 'test', 'x(op)', 'dur=1/2, vel=1')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert('x', p.currentEvent(0)[0].value)
  assert('o', p.currentEvent(1/2)[0].value)
  assert('p', p.currentEvent(1/2)[1].value)
  assert(0, p.currentEvent(0)[0].pulse(p.currentEvent(0)[0],0,(v)=>v))
  assert(0.775, p.currentEvent(0)[0].pulse(p.currentEvent(0)[0],1/4,(v)=>v))

  p = player('p', 'test', '0', 'amp=2')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(2, p.currentEvent(0)[0].amp)
  
  p = player('p', 'test', '0' , ' amp = 2 ')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(2, p.currentEvent(0)[0].amp)
  
  p = player('p', 'test', '0', "foo='a b  c'")
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert('a b  c', p.currentEvent(0)[0].foo)
  
  p = player('p', 'grid', '0', 'fore=[{r:[(1,2)]t,g:3}]t')
  es = p.getEventsForBeat({count:0})
  assert({r:1,g:3}, evalParamFrame(es[0].fore,ev(0,0),0))
  assert({r:2,g:3}, evalParamFrame(es[1].fore,ev(0,0),0))

  p = player('p', 'test', '00', 'amp=[1,(2,3)]')
  es = p.getEventsForBeat({count:0})
  assert(1, es.length)
  assert(1,  evalParamFrame(es[0].amp,ev(0,0),0))
  es = p.getEventsForBeat({count:1})
  assert(2, es.length)
  assert(2, evalParamFrame(es[0].amp,ev(1,1),1))
  assert(3, evalParamFrame(es[1].amp,ev(1,1),1))

  p = player('p', 'play', '0', 'amp=[1,(2,3)]l2')
  es = p.getEventsForBeat({count:0})
  assert(1, evalParamFrame(es[0].amp,ev(0,0),0))
  assert(1, evalParamFrame(es[1].amp,ev(0,0),0))
  es = p.getEventsForBeat({count:1})
  assert(1.5, evalParamFrame(es[0].amp,ev(1,1),1))
  assert(2, evalParamFrame(es[1].amp,ev(1,1),1))
  es = p.getEventsForBeat({count:2})
  assert(2, evalParamFrame(es[0].amp,ev(2,2),2))
  assert(3, evalParamFrame(es[1].amp,ev(2,2),2))

  p1 = player('p1', 'kal', '0', 'foo=[1:2]l1')
  players.instances.p1 = p1
  p2 = player('p2', 'kal', '0', 'bar=p1.foo')
  p1.play(p1.getEventsForBeat({count:10,duration:1,time:10}),{count:10})
  assert(1, evalParamFrame(p2.getEventsForBeat({count:10})[0].bar,ev(10,10),10))
  p1.play(p1.getEventsForBeat({count:11,duration:1,time:11}),{count:11})
  assert(2, evalParamFrame(p2.getEventsForBeat({count:11})[0].bar,ev(11,11),11))
  delete players.instances.p1

  p1 = player('p1', 'kal', '0', 'foo=[1:2]l1')
  players.instances.p1 = p1
  p2 = player('p2', 'kal', '0', 'bar=p1.foo{per:2}')
  p1.play(p1.getEventsForBeat({count:10,duration:1,time:10}),{count:10})
  assert(1, evalParamFrame(p2.getEventsForBeat({count:10})[0].bar,ev(10,10),10))
  p1.play(p1.getEventsForBeat({count:11,duration:1,time:11}),{count:11})
  assert(2, evalParamFrame(p2.getEventsForBeat({count:11})[0].bar,ev(11,11),11))
  delete players.instances.p1

  p = player('p', 'kal', '0', 'bar=this.foo, foo=[1,2]t1{per:1}')
  e = p.getEventsForBeat({count:0})[0]; assert(1, evalParamFrame(e.bar,e,0))
  e = p.getEventsForBeat({count:1})[0]; assert(1, evalParamFrame(e.bar,e,1))
  e = p.getEventsForBeat({count:2})[0]; assert(1, evalParamFrame(e.bar,e,2))

  p = player('p', 'kal', '0', 'bar=this.foo{per:1}, foo=[1,2]t1')
  e = p.getEventsForBeat({count:0})[0]; assert(1, evalParamFrame(e.bar,e,0))
  e = p.getEventsForBeat({count:1})[0]; assert(2, evalParamFrame(e.bar,e,1))
  e = p.getEventsForBeat({count:2})[0]; assert(1, evalParamFrame(e.bar,e,2))

  p = player('p', 'kal', '0', 'bar=[0:1]r{per:4,seed:[10]}@e')
  e = p.getEventsForBeat({count:0})[0]; assert(0.244, evalParamFrame(e.bar,e,0))
  e = p.getEventsForBeat({count:1})[0]; assert(0.329, evalParamFrame(e.bar,e,1))
  e = p.getEventsForBeat({count:2})[0]; assert(0.796, evalParamFrame(e.bar,e,2))
  e = p.getEventsForBeat({count:3})[0]; assert(0.029, evalParamFrame(e.bar,e,3))

  p = player('p', 'kal', '0', 'bar=[0:1]r{per:4,seed:this.foo}@e, foo=[10]')
  e = p.getEventsForBeat({count:0})[0]; assert(0.244, evalParamFrame(e.bar,e,0))
  e = p.getEventsForBeat({count:1})[0]; assert(0.329, evalParamFrame(e.bar,e,1))
  e = p.getEventsForBeat({count:2})[0]; assert(0.796, evalParamFrame(e.bar,e,2))
  e = p.getEventsForBeat({count:3})[0]; assert(0.029, evalParamFrame(e.bar,e,3))

  vars.foo = () => 10
  p = player('p', 'kal', '0', 'bar=[0:1]r{per:4,seed:foo}@e')
  e = p.getEventsForBeat({count:0})[0]; assert(0.244, evalParamFrame(e.bar,e,0))
  e = p.getEventsForBeat({count:1})[0]; assert(0.329, evalParamFrame(e.bar,e,1))
  e = p.getEventsForBeat({count:2})[0]; assert(0.796, evalParamFrame(e.bar,e,2))
  e = p.getEventsForBeat({count:3})[0]; assert(0.029, evalParamFrame(e.bar,e,3))
  delete vars.foo

  vars.foo = () => [2,3,4,5]
  p = player('p', 'kal', '0', 'bar=foo.[1,3]t1')
  assert(3, evalParamFrame(p.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  assert(5, evalParamFrame(p.getEventsForBeat({count:1})[0].bar,ev(1,1),1))
  assert(3, evalParamFrame(p.getEventsForBeat({count:2})[0].bar,ev(2,2),2))
  delete vars.foo

  p = player('p', 'kal', '0', 'x={x:this.f}, f=(2,3)')
  es = p.getEventsForBeat({count:0})
  assert(2, es.length)
  assert({x:2}, evalParamFrame(es[0].x,es[0],0))
  assert({x:3}, evalParamFrame(es[1].x,es[1],0))

  p = player('p', 'kal', '0', 'x={x:this.f}+1, f=(2,3)')
  es = p.getEventsForBeat({count:0})
  assert(2, es.length)
  assert({x:3}, evalParamFrame(es[0].x,es[0],0))
  assert({x:4}, evalParamFrame(es[1].x,es[1],0))

  e = player('p', 'play', 'x', 'delay={1,add:2}').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(1, e._time)
  assert(2, e.add)

  e = player('p', 'play', 'x', 'delay={1,add:[0,2]t1/4@f}').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(1, e._time)
  assert(2, evalParamFrame(e.add,e,1.3))

  e = player('p', 'play', 'x', 'delay={1,add:5}').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(1, e._time)
  assert(5, evalParamFrame(e.add,e,1))

  e = player('p', 'play', 'x', 'delay=1|{2,add:5}').getEventsForBeat({time:0, count:0, duration:1})
  assert(1, e[0]._time)
  assert(undefined, e[0].add)
  assert(2, e[1]._time)
  assert(5, e[1].add)

  e = player('p', 'play', 'x', 'delay={[1]}').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(1, e._time)
  
  let assertEvent = (t, c, d, e) => {
    assert(t, e._time, 'Incorrect _time')
    assert(c, e.count, 'Incorrect count')
    assert(d, e.dur, 'Incorrect dur')
  }

  es = player('p', 'test', '0', 'stutter=2').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  assertEvent(0,0,1/2, es[0])
  assertEvent(1/2,1/2,1/2, es[1])

  es = player('p', 'test', '0', 'dur=3, stutter=2').getEventsForBeat({time:0, count:0, duration:2})
  assert(2, es.length)
  assertEvent(0,0,3/2, es[0])
  assertEvent(3,3/2,3/2, es[1])

  es = player('p', 'test', '0', 'stutter=(2,3)').getEventsForBeat({time:0, count:0, duration:1})
  assert(5, es.length)
  assertEvent(0,0,1/2, es[0])
  assertEvent(1/2,1/2,1/2, es[1])
  assertEvent(0,0,1/3, es[2])
  assertEvent(1/3,1/3,1/3, es[3])
  assertEvent(2/3,2/3,1/3, es[4])

  es = player('p', 'test', '0', 'stutter=2, delay=1').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  assertEvent(1,1,1/2, es[0])
  assertEvent(3/2,3/2,1/2, es[1])

  p = player('p', 'test', '0', 'stutter=[1,2]t1@e')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assertEvent(0,0,1, es[0])
  es = p.getEventsForBeat({time:1, count:1, duration:1})
  assert(2, es.length)
  assertEvent(1,1,1/2, es[0])
  assertEvent(3/2,3/2,1/2, es[1])

  p = player('p', 'test', '0', 'stutter=[1,2]t1@f')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assertEvent(0,0,1, es[0])
  es = p.getEventsForBeat({time:1, count:1, duration:1})
  assert(2, es.length)
  assertEvent(1,1,1/2, es[0])
  assertEvent(3/2,3/2,1/2, es[1])

  es = player('p', 'test', '0', 'stutter=[1,10]e').getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assertEvent(0,0,1, es[0])

  es = player('p', 'play', '-', 'dur=1, stutter=4, swing=75').getEventsForBeat({time:0, count:0, duration:1})
  assert([0,3/8,1/2,7/8], es.map(e => e._time))
  assert([0,3/8,1/2,7/8], es.map(e => e.count))
  assert([3/8,1/8,3/8,1/8], es.map(e => e.dur))

  es = player('p', 'test', '0', 'stutter={2,dur:1/4}').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  assertEvent(0,0,1/4, es[0])
  assertEvent(1/4,1/4,1/4, es[1])

  es = player('p', 'test', '0', 'dur=2, stutter={3,dur:1/2}').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)
  assertEvent(0,0,1/2, es[0])
  assertEvent(1/2,1/2,1/2, es[1])
  assertEvent(1,1,1/2, es[2])

  {
    let oldBeatDuration = metronome.beatDuration()
    metronome.beatDuration(1)
    es = player('p', 'test', '0', 'stutter={2,dur:1/4s}').getEventsForBeat({time:0, count:0, duration:1})
    assert(2, es.length)
    assertEvent(0,0,1/4, es[0])
    assertEvent(1/4,1/4,1/4, es[1])
    metronome.beatDuration(1/2)
    es = player('p', 'test', '0', 'stutter={2,dur:1/4s}').getEventsForBeat({time:0, count:0, duration:1})
    assert(2, es.length)
    assertEvent(0,0,1/2, es[0])
    assertEvent(1/2,1/2,1/2, es[1])
    metronome.beatDuration(oldBeatDuration)
  }

  es = player('p', 'test', '0', 'stutter={2,amp:1/4}').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  assertEvent(0,0,1/2, es[0])
  assertEvent(1/2,1/2,1/2, es[1])
  assert(1, es[0].amp) // first event keeps default amp
  assert(1/4, es[1].amp) // only extra stutter events get the subparam

  es = player('p', 'test', '0', 'stutter={1,amp:1/4}').getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assert(1, es[0].amp) // stutter subparams not applied when s==1 (original event unchanged)

  es = player('p', 'test', '0', 'stutter={[1,2]}').getEventsForBeat({time:1, count:1, duration:1})
  assert(2, es.length) // main param as expression evaluates (range at count=1 -> 2)
  assertEvent(1,1,1/2, es[0])
  assertEvent(3/2,3/2,1/2, es[1])

  // Stutter with user-defined function: lambda only applied to extra stutter events (i>0), original event unchanged
  es = player('p', 'test', '0', 'stutter={4,{i}->{oct:2+i}}').getEventsForBeat({time:0, count:0, duration:1})
  assert(4, es.length)
  assertEvent(0,0,1/4, es[0])
  assertEvent(1/4,1/4,1/4, es[1])
  assertEvent(1/2,1/2,1/4, es[2])
  assertEvent(3/4,3/4,1/4, es[3])
  assert(undefined, es[0].oct) // original event unchanged
  assert(3, es[1].oct)
  assert(4, es[2].oct)
  assert(5, es[3].oct)

  // Stutter lambda combined with dur subparam — lambda only applies to i>0
  es = player('p', 'test', '0', 'stutter={3,dur:1/4,{i}->{amp:0.25+i*0.25}}').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)
  assertEvent(0,0,1/4, es[0])
  assertEvent(1/4,1/4,1/4, es[1])
  assertEvent(1/2,1/2,1/4, es[2])
  assert(1, es[0].amp) // original event keeps default amp
  assert(0.50, es[1].amp)
  assert(0.75, es[2].amp)

  // Stutter lambda with s=1 has no effect (no stutter)
  es = player('p', 'test', '0', 'stutter={1,{i}->{oct:2+i}}').getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assert(undefined, es[0].oct) // lambda not applied when s==1

  es = player('p', 'test', '0', 'stutter={2,dur:[0,1]r}').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  {
    let d = es[0].dur
    if (typeof d !== 'number' || d < 0 || d > 1) { console.trace('stutter dur expression did not evaluate to a number in [0,1]: '+d) }
    assertEvent(0, 0, d, es[0])
    assertEvent(d, d, d, es[1])
  }

  p = player('p', 'test', '0', 'delay=({0,stutter:[1,2]})')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assert(1, es.length)
  assertEvent(0,0,1, es[0])
  es = p.getEventsForBeat({time:1, count:1, duration:1})
  assert(2, es.length)
  assertEvent(1,1,1/2, es[0])
  assertEvent(3/2,3/2,1/2, es[1])

  // Nested stutter: outer stutter sets a=2 and inner stutter={2,a:3} on i=1 of outer.
  // Recurse on i=1: inner i=0 keeps a=2, inner i=1 gets a=3. Yields 3 events: a=1, 2, 3.
  es = player('p', 'test', '0', 'a=1, stutter={2, a:2, stutter:{2, a:3}}').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)
  assert([1, 2, 3], es.map(e => e.a))
  assertEvent(0,    0,    1/2, es[0])
  assertEvent(1/2,  1/2,  1/4, es[1])
  assertEvent(3/4,  3/4,  1/4, es[2])

  // Stutter override sets delay on i>0 copies; delay then fires on the new event
  es = player('p', 'test', '0', 'stutter={2, delay:1}').getEventsForBeat({time:0, count:0, duration:1})
  assert(2, es.length)
  assertEvent(0,    0,    1/2, es[0])
  assertEvent(3/2,  3/2,  1/2, es[1])

  // delay nested inside a delay override map: total shift = outer + inner
  e = player('p', 'play', 'x', 'delay={1, delay:1}').getEventsForBeat({time:0, count:0, duration:1})[0]
  assert(2, e._time)

  // Self-perpetuating-looking stutter override terminates because sp=2 is primitive: only i=1 of outer gets stutter=2, inner expansion has no further override
  es = player('p', 'test', '0', 'stutter={2, stutter:2}').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)

  // Operator subparams modify the event's param instead of replacing it
  {
    let beat0 = {time:0, count:0, duration:1}
    let play = (params) => player('p', 'test', '0', params).getEventsForBeat(beat0)
    let vals = (params, k) => play(params).map(e => evalParamFrame(e[k], e, e.count))
    assert([1,3], vals('add=1, delay=(0,{1/2,add+:2})', 'add'))
    assert([0,1/2], play('add=1, delay=(0,{1/2,add+:2})').map(e => e._time))
    assert([undefined,2], vals('delay=(0,{1/2,add+:2})', 'add'))
    assert([3], vals('foo=6, delay={1/2,foo*:1/2}', 'foo'))
    assert([3], vals('foo=6, delay={1/2,foo/:2}', 'foo'))
    assert([4], vals('foo=6, delay={1/2,foo-:2}', 'foo'))
    assert([12,14], vals('foo=[10,20]t1, delay={0,foo+:(2,4)}', 'foo'))
    assert([15], vals('foo=[0,10]l1@f, delay={1/2,foo+:10}', 'foo'))
    assert([{value:300,q:10}], vals('foo={300,q:5}, delay={1/2,foo.q*:2}', 'foo'))
    assert([3], vals('foo=7, delay={1/2,foo:1,foo+:2}', 'foo'))
    assert([1/2], play('delay={1/2,value+:1}').map(e => e._time))
    assert([1/4], play('dur=1/2, delay={0,dur*:1/2}').slice(0,1).map(e => e.dur))

    assert([0,2,4,6], vals('add=0, stutter={4,add+:2}', 'add'))
    assert([1,1/2,1/4], vals('foo=1, stutter={3,foo*:1/2}', 'foo'))
    assert([1,5,5], vals('foo=1, stutter={3,foo:5}', 'foo'))
    assert([1,2,3], vals('foo=1, stutter={3,{i}->{foo+:i}}', 'foo'))
    assert([0,1/8,1/4,3/8], play('stutter={4,dur*:1/2}').map(e => e._time))
    assert([1/8,1/8], play('stutter={2,dur*:1/4}').map(e => e.dur))
    assert([1,11,111], vals('foo=1, stutter={2,foo+:10,stutter:{2,foo+:100}}', 'foo'))
    assert([0,1/3+1/8,2/3+1/4], play('stutter={3,delay+:1/8}').map(e => e._time))

    let op = player('p', 'test', '0', 'foo=1, delay={0,foo+:2}, stutter={2,foo+:10}') // No carry over between beats
    let foos = (count) => op.getEventsForBeat({time:count, count:count, duration:1}).map(e => evalParamFrame(e.foo, e, e.count))
    assert([3,13], foos(0))
    assert([3,13], foos(1))

    let fxp = player('p', 'test', '0', 'fx=lpf{300}, delay=(0,{0,fx>>:hpf{100}},{0,fx>>:hpf{200}},{0,fx:gain{1}},{0,fx:gain{2}})') // The string keys the fx chain
    let fxStrings = (count) => fxp.getEventsForBeat({time:count, count:count, duration:1}).map(e => e._fxString)
    let expectedFx = ['lpf{300}','lpf{300}>>hpf{100}','lpf{300}>>hpf{200}','gain{1}','gain{2}']
    assert(expectedFx, fxStrings(0))
    assert(expectedFx, fxStrings(1))
  }

  // quantise: snap event count to nearest grid point
  es = player('p', 'test', '0', 'delay=0.1, quantise=1/4').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(0, 0, 1, es[0]) // 0.1 rounds back to 0 (still >= beat.count)
  es = player('p', 'test', '0', 'delay=0.2, quantise=1/4').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(1/4, 1/4, 1, es[0]) // 0.2 rounds up to 0.25
  es = player('p', 'test', '0', 'delay=0.4, quantise=1/4').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(1/2, 1/2, 1, es[0]) // 0.4 rounds up to 0.5
  // grid sizes
  es = player('p', 'test', '0', 'delay=0.3, quantise=1/2').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(1/2, 1/2, 1, es[0])
  es = player('p', 'test', '0', 'delay=0.6, quantise=1').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(1, 1, 1, es[0])
  // quantise=0 disables
  es = player('p', 'test', '0', 'delay=0.1, quantise=0').getEventsForBeat({time:0, count:0, duration:1})
  assertEvent(0.1, 0.1, 1, es[0])
  // non-zero beat: _time and count are absolute
  es = player('p', 'test', '0', 'delay=0.2, quantise=1/4').getEventsForBeat({time:10, count:10, duration:1})
  assertEvent(10.25, 10.25, 1, es[0])
  // past-prevention: at beat count=13, grid=4, naive round → 12 (in past); push to 16
  es = player('p', 'test', '0', 'quantise=4').getEventsForBeat({time:13, count:13, duration:1})
  assertEvent(16, 16, 1, es[0])
  es = player('p', 'test', '0', 'delay=0.1, quantise=4').getEventsForBeat({time:13, count:13, duration:1})
  assertEvent(16, 16, 1, es[0])
  // Quantise after stutter: stuttered events get snapped to grid
  es = player('p', 'test', '0', 'stutter=3, quantise=1/4').getEventsForBeat({time:0, count:0, duration:1})
  assert(3, es.length)
  // stutter: dur=1/3 → counts 0, 1/3, 2/3; quantised to 1/4 → 0, 1/4 (round 1.33→1), 3/4 (round 2.67→3)
  assertEvent(0, 0, 1/3, es[0])
  assertEvent(1/4, 1/4, 1/3, es[1])
  assertEvent(3/4, 3/4, 1/3, es[2])

  p = player('p', 'test', 'a', 'add=(1,2)')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assertHas({add:1,voice:0}, es[0])
  assertHas({add:2,voice:1}, es[1])

  p = player('p', 'test', '[aa]', 'add=(1,2)')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assertHas({add:1,voice:0}, es[0])
  assertHas({add:2,voice:1}, es[1])
  assertHas({add:1,voice:0}, es[2])
  assertHas({add:2,voice:1}, es[3])

  p = player('p', 'test', '(ab)', 'add=(1,2)')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assertHas({value:'a',add:1,voice:0}, es[0])
  assertHas({value:'a',add:2,voice:1}, es[1])
  assertHas({value:'b',add:1,voice:2}, es[2])
  assertHas({value:'b',add:2,voice:3}, es[3])

  p = player('p', 'test', '(a(bc))')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assertHas({value:'a',voice:0}, es[0])
  assertHas({value:'b',voice:1}, es[1])
  assertHas({value:'c',voice:2}, es[2])

  p = player('p', 'test', '(a[bc])', 'add=(1,2)')
  es = p.getEventsForBeat({time:0, count:0, duration:1})
  assertHas({value:'a',add:1,voice:0}, es[0])
  assertHas({value:'a',add:2,voice:1}, es[1])
  assertHas({value:'b',add:1,voice:2}, es[2])
  assertHas({value:'b',add:2,voice:3}, es[3])
  assertHas({value:'c',add:1,voice:0}, es[4]) // Voice here (and below) should really be 4 (and 5), but that's a lot more complicated
  assertHas({value:'c',add:2,voice:1}, es[5])

  { // A synth that throws must not take the other events with it, and must not leak the nodes it had built
    let destroyed = 0
    playerTypes.thrower = {play: (e) => {
      if (e.value !== 'x') { return }
      e._destructor = {destroy: () => destroyed++}
      throw 'synth blew up'
    }, baseParams:{}}
    p = player('p', 'thrower', 'xo', 'dur=1/2')
    p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
    assert(1, p.events.length, 'the events after the throwing one still play')
    assert('o', p.events[0].value)
    assert(1, destroyed, 'the throwing events nodes are destroyed')
    delete playerTypes.thrower
  }

  playerTypes.foo = {play:()=>[], baseParams:{bar:3,amp:1}}
  p = player('p', 'foo', '0')
  assert(3, evalParamFrame(p.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  p = player('p', 'foo', '0', 'bar=5')
  assert(5, evalParamFrame(p.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  p = player('p', 'foo', '0', 'bar+=5')
  assert(8, evalParamFrame(p.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  delete playerTypes.foo

  p = player('p', 'test', '(000)', 'add=[-7:7]r')
  assertNotSame(p.getEventsForBeat({count:0}).map(e => evalParamFrame(e.add,ev(0,0),0)))

  p = player('p', 'test', '0', 'foo=(0,0,0), add=[-7:7]r')
  assertNotSame(p.getEventsForBeat({count:0}).map(e => evalParamFrame(e.add,ev(0,0),0)))

  p = player('p', 'test', '12', '')
  assert(1, p.getEventsForBeat({count:0})[0].value)
  assert(1, p.getEventsForBeat({count:0})[0].value) // Same when call again for same beat

  p = player('p', 'test', '0', 'x=this.time')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(-1, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),0))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1))
  assert(1/2, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1.5))
  assert(1, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),2))
  assert(2, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),3))
  p.play(p.getEventsForBeat({time:2, count:2, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(2)[0].x,ev(2,2,1),2))

  p = player('p', 'test', '0', 'x=time')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),0))
  assert(1, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1))
  assert(3/2, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1.5))
  assert(2, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),2))
  assert(3, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),3))
  p.play(p.getEventsForBeat({time:2, count:2, duration:1}))
  assert(2, evalParamFrame(p.currentEvent(2)[0].x,ev(2,2,1),2))

  p = player('p', 'test', '0', 'x=time{per:1}')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),0))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),2))

  p = player('p', 'test', '0', 'x=this.time{per:1/2}')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1))
  assert(0.25, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1.25))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1.5))

  p = player('p', 'test', '0', 'x=(this.time){}')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1))
  assert(1/2, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),1.5))
  assert(1, evalParamFrame(p.currentEvent(1)[0].x,ev(1,1,1),2))

  p = player('p', 'test', '0', 'x=(this.time){per:1/2}')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,p.currentEvent(1)[0],1))
  assert(0.25, evalParamFrame(p.currentEvent(1)[0].x,p.currentEvent(1)[0],1.25))
  assert(0, evalParamFrame(p.currentEvent(1)[0].x,p.currentEvent(1)[0],1.5))

  p = player('p', 'test', '0', 'add={foo:2,bar:3}.(this.foo), foo=bar')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(3, evalParamFrame(p.currentEvent(1)[0].add,p.currentEvent(1)[0],1))

  p = player('p', 'test', '0', 'x=(3,4).time{step:1}')
  p.play(p.getEventsForBeat({time:1, count:1, duration:1}))
  assert(1, p.currentEvent(1.1).length)
  assert(4, evalParamFrame(p.currentEvent(1.1)[0].x, p.currentEvent(1.1)[0], 1.1))
  assert(3, evalParamFrame(p.currentEvent(1.1)[0].x, p.currentEvent(1.1)[0], 2.1))

  p = player('p', 'test', '0', 'add=rand, loc={ y:(-1/3,1/3) }')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  es = p.currentEvent(0)
  assertNotEqual(evalParamFrame(es[0].add, es[0], 0), evalParamFrame(es[1].add, es[1], 0))

  p1 = player('p1', 'test', '0', 'foo=(1,2)')
  players.instances.p1 = p1
  p2 = player('p2', 'test', '0', 'bar=p1.foo')
  p1.play(p1.getEventsForBeat({count:0,duration:1,time:0}),{count:0})
  assert(1, evalParamFrame(p2.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  assert(2, evalParamFrame(p2.getEventsForBeat({count:0})[1].bar,ev(0,0),0))
  delete players.instances.p1

  p1 = player('p1', 'test', '0', 'foo={bar:(1,2)}')
  players.instances.p1 = p1
  p2 = player('p2', 'test', '0', 'bar=p1.foo.bar')
  p1.play(p1.getEventsForBeat({count:0,duration:1,time:0}),{count:0})
  assert(1, evalParamFrame(p2.getEventsForBeat({count:0})[0].bar,ev(0,0),0))
  assert(2, evalParamFrame(p2.getEventsForBeat({count:0})[1].bar,ev(0,0),0))
  delete players.instances.p1

  p = player('p', 'test', '0', 'x=(1,2).time')
  p.play(p.getEventsForBeat({time:0, count:0, duration:2}))
  assert(1, p.currentEvent(0).length)
  assert(1, evalParamFrame(p.currentEvent(0)[0].x, p.currentEvent(0)[0], 0))
  assert(2, evalParamFrame(p.currentEvent(0)[0].x, p.currentEvent(0)[0], 1))

  p = player('p', 'test', '0', 'x=(1,2).(time*1)')
  p.play(p.getEventsForBeat({time:0, count:0, duration:2}))
  assert(1, p.currentEvent(0).length)
  assert(1, evalParamFrame(p.currentEvent(0)[0].x, p.currentEvent(0)[0], 0))
  assert(2, evalParamFrame(p.currentEvent(0)[0].x, p.currentEvent(0)[0], 1))

  p = player('p', 'test', '0', 'dur=300ms')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(0, p.currentEvent(0)[0].count)
  assert(0.55, p.currentEvent(1)[0].count)

  p = player('p', 'test', '0', 'delay=300ms')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(0.55, p.currentEvent(0.6)[0].count)

  p = player('r', 'test', '', 'add=this.foo<=5, foo=2')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(2, evalParamFrame(p.currentEvent(0)[0].foo, p.currentEvent(0)[0], 0))
  assert(1, evalParamFrame(p.currentEvent(0)[0].add, p.currentEvent(0)[0], 0))

  p = player('r', 'test', '', 'add=this.foo<=5 ?? this.foo ?: 17, foo=2')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(2, evalParamFrame(p.currentEvent(0)[0].foo, p.currentEvent(0)[0], 0))
  assert(2, evalParamFrame(p.currentEvent(0)[0].add, p.currentEvent(0)[0], 0))

  p = player('r', 'test', '', 'add=this.smooth/2, smooth=2')
  p.play(p.getEventsForBeat({time:0, count:0, duration:1}))
  assert(2, evalParamFrame(p.currentEvent(0)[0].smooth, p.currentEvent(0)[0], 0))
  assert(1, evalParamFrame(p.currentEvent(0)[0].add, p.currentEvent(0)[0], 0))

  p1 = player('p1', 'test', '', '')
  players.instances.p1 = p1
  p2 = player('p2', 'test', '0', 'foo=[0,1]{p1.pulse.0}')
  p1.play(p1.getEventsForBeat({count:0,duration:1,time:0}),{count:0})
  assert(0, evalParamFrame(p2.getEventsForBeat({count:0})[0].foo,ev(0,0),0))
  assert(0.581, evalParamFrame(p2.getEventsForBeat({count:0})[0].foo,ev(0,0),1/2))
  delete players.instances.p1

  // A player type may declare teardown, and the argument matters. players.gc_sweep and
  // players.stopAll call destroy() with nothing, meaning the player is gone; player() above calls
  // it with true when the player is only being replaced by an edit. draw/visualsynth.js's
  // releasePlayer leans on exactly that distinction - releasing on an edit would give the hub75 wall
  // up and immediately rebind it, flapping the display on every keystroke.
  let destroyCalls = []
  playerTypes.destroyhooktest = { play: () => {}, destroy: (id, replaced) => destroyCalls.push([id, replaced]) }
  p = player('dh', 'destroyhooktest', '', '', 0)
  assert('function', typeof p.destroy)
  p.destroy()
  assert([['dh', undefined]], destroyCalls)
  players.instances.dh = p
  player('dh', 'destroyhooktest', '', '', 0) // redefining the line replaces rather than removes
  assert([['dh', undefined], ['dh', true]], destroyCalls)
  delete players.instances.dh
  delete playerTypes.destroyhooktest
  // A type with no teardown gets no destroy, so gc_sweep does not start calling one on every player
  assert(undefined, player('p', 'play', 'x', '', 0).destroy)

  console.log('Player tests complete')
  }
  
  return player
})
