'use strict'
define(function(require) {
  let players = require('player/players')
  let {evalParamFrame} = require('player/eval-param')
  let scale = require('music/scale')

  // Compact copies of another player's events, for notes{}. Read from player.events when a notes{}
  // uniform is evaluated, so a player nobody watches costs nothing and live players are covered
  // without hooking their play paths. A record must never reference its event (see the glide
  // retention fix): the WeakMap is event -> record only. Keyed by player id so an edit, which makes
  // a new player object, keeps its history.
  let maxRecords = 256
  let held = 1e5 // A live note's endTime is _time + 1e6 until its note-off arrives

  let rings = new Map()

  let numberOf = (v, def) => {
    if (typeof v === 'object' && v !== null && typeof v.value === 'number') { v = v.value }
    return typeof v === 'number' && !isNaN(v) ? v : def
  }
  let evalNumber = (e, key, def, b) => {
    if (e[key] === undefined) { return def }
    try { return numberOf(evalParamFrame(e[key], e, b), def) } catch (err) { return def }
  }

  let pitchOf = (e) => {
    if (typeof e.freq === 'number') { return 12*Math.log2(e.freq/440) + 69 }
    let s = e.sound !== undefined ? e.sound : e.value
    if (typeof s === 'string' && isNaN(parseInt(s))) { return s.charCodeAt(0) || 0 }
    try {
      let f = scale.paramsToFreq(Object.create(e), 4) // Object.create so the cached freq lands on the copy
      if (typeof f === 'number' && f > 0) { return 12*Math.log2(f/440) + 69 }
    } catch (err) {}
    return 0
  }

  let toBeat = (e, t) => e.beat.count + (t - e.beat.time)/e.beat.duration

  let endOf = (e) => {
    if (typeof e.endTime !== 'number') { return undefined }
    if (e.endTime - e._time > held) { return Infinity }
    return toBeat(e, e.endTime)
  }

  let seedOf = (start, voice) => {
    let x = Math.sin(start*12.9898 + voice*78.233) * 43758.5453
    return x - Math.floor(x)
  }

  let makeRecord = (e) => {
    let start = toBeat(e, e._time)
    let voice = numberOf(e.voice, 0)
    let end = endOf(e)
    let dur = evalNumber(e, 'dur', 1, start)
    if (end === undefined) { end = start + dur }
    return {
      start: start,
      end: end,
      dur: end === Infinity ? undefined : dur,
      pitch: pitchOf(e),
      amp: evalNumber(e, 'amp', 1, start) * evalNumber(e, 'vel', 1, start),
      voice: voice,
      pan: evalNumber(e, 'pan', 0, start),
      seed: seedOf(start, voice),
    }
  }

  let ringFor = (id) => {
    let ring = rings.get(id)
    if (ring === undefined) {
      ring = {records: [], seen: new WeakMap()}
      rings.set(id, ring)
    }
    return ring
  }

  let capture = (ring, events) => {
    events.forEach(e => {
      if (!e || !e.beat || typeof e._time !== 'number') { return }
      let r = ring.seen.get(e)
      if (r === undefined) {
        r = makeRecord(e)
        ring.seen.set(e, r)
        ring.records.push(r)
      } else {
        let end = endOf(e)
        if (end !== undefined) { r.end = end } // A live note's note-off moves its end
      }
    })
  }

  // The records still worth drawing at beat b: ended no more than `past` beats ago. At most `max`,
  // the most recent starts, sorted by start so slots stay put from frame to frame.
  let prune = (ring, b, past) => {
    let from = b - past
    ring.records = ring.records.filter(r => r.end > from)
    if (ring.records.length > maxRecords) { ring.records = ring.records.slice(-maxRecords) }
    return ring.records
  }
  let newest = (records, max) => {
    let live = records.slice().sort((x, y) => x.start - y.start)
    return live.length > max ? live.slice(-max) : live
  }
  let select = (ring, b, past, max) => newest(prune(ring, b, past), max)

  // Per record values relative to b, so absolute beat counts never reach float32 in the shader.
  let view = (r, b) => {
    let age = b - r.start
    let left = r.end === Infinity ? 1e4 : r.end - b
    let dur = r.dur !== undefined ? r.dur : (r.end === Infinity ? Math.max(age, 0) : r.end - r.start)
    return {age: age, dur: dur, pitch: r.pitch, amp: r.amp, left: left, voice: r.voice, pan: r.pan, seed: r.seed}
  }

  let ringRecords = (id, b, past) => {
    let ring = ringFor(id)
    let player = players.getById(id)
    if (player && player.events) { capture(ring, player.events) }
    return prune(ring, b, past)
  }

  // playerId may be a matcher as in set ('p*', '!p*'). A matcher only matches audio players: a
  // visual's events (including the watching player's own) are not notes.
  let notesAt = (playerId, b, past, max, self) => {
    if (typeof playerId !== 'string') { return [] }
    let id = playerId.toLowerCase()
    let records
    if (players.isMatcher(id)) {
      records = []
      players.matchIds(id).forEach(m => {
        let player = players.getById(m)
        if (m !== self && !(player && player.visual)) { records.push(...ringRecords(m, b, past)) }
      })
    } else {
      records = ringRecords(id, b, past)
    }
    return newest(records, max).map(r => view(r, b))
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let beat = {count: 10, time: 5, duration: 0.5}
  let ev = (offset, endOffset, extra) => Object.assign({beat: beat, _time: 5 + offset, endTime: endOffset === undefined ? undefined : 5 + endOffset, dur: 1}, extra)

  // Times convert to beats through the event's own beat
  let r = makeRecord(ev(0.25, 0.75, {freq: 440, amp: 2, vel: 1/2, voice: 1}))
  assert(10.5, r.start)
  assert(11.5, r.end)
  assert(69, r.pitch)
  assert(1, r.amp)
  assert(1, r.voice)
  assert(true, r.seed >= 0 && r.seed < 1)
  assert(r.seed, makeRecord(ev(0.25, 0.75, {freq: 440, voice: 1})).seed) // Stable for the same note

  // Drums: a sound letter is its char code; a degree goes through the scale
  assert('x'.charCodeAt(0), makeRecord(ev(0, 0.5, {sound: 'x'})).pitch)
  let p0 = makeRecord(ev(0, 0.5, {sound: '0'})).pitch
  assert(2, makeRecord(ev(0, 0.5, {sound: '0', add: 1})).pitch - p0 > 0 ? 2 : 0) // Up a degree is higher

  // No endTime: end from dur
  assert(11, makeRecord(ev(0, undefined)).end)

  // Live note: held until its note-off moves endTime, then recaptured
  let ring = {records: [], seen: new WeakMap()}
  let live = ev(0, 1e6)
  capture(ring, [live])
  assert(Infinity, ring.records[0].end)
  let v = view(ring.records[0], 12)
  assert(1e4, v.left)
  assert(2, v.dur) // A held note's length is its age
  live.endTime = 5 + 1.5
  capture(ring, [live])
  assert(1, ring.records.length) // The same record, not a second one
  assert(13, ring.records[0].end)

  // select: prunes notes ended more than past ago, keeps the newest max, sorted by start
  ring = {records: [], seen: new WeakMap()}
  capture(ring, [ev(1, 1.5), ev(0, 0.5), ev(2, 2.5), ev(-5, -4.5)])
  let sel = select(ring, 12, 4, 2)
  assert([12, 14], sel.map(s => s.start))
  assert(3, ring.records.length) // The one that ended at beat 1 is gone

  // view: ages and remaining time relative to now; future notes have negative age
  v = view({start: 13, end: 14, dur: 1, pitch: 60, amp: 1, voice: 0, pan: 0, seed: 0}, 12)
  assert(-1, v.age)
  assert(2, v.left)

  // Matchers merge every matched player's events, newest max, sorted by start; self and visuals are skipped
  let savedInstances = players.instances
  let savedRings = new Map(rings)
  rings.clear()
  players.instances = {
    p1: {events: [ev(0, 0.5)]},
    p2: {events: [ev(1, 1.5), ev(2, 2.5)]},
    q1: {events: [ev(3, 3.5)]},
    v1: {events: [ev(4, 4.5)]},
    v2: {visual: true, events: [ev(5, 5.5)]},
  }
  assert([10, 12, 14], notesAt('p*', 12, 4, 16).map(n => 12 - n.age))
  assert([12, 14], notesAt('p*', 12, 4, 2).map(n => 12 - n.age))
  assert([16], notesAt('!p*', 12, 4, 16, 'v1').map(n => 12 - n.age))
  assert(5, notesAt('*', 12, 4, 16).length)
  assert(4, notesAt('*', 12, 4, 16, 'v1').length)
  assert(1, notesAt('v2', 12, 4, 16).length) // A visual named outright still counts
  players.instances = savedInstances
  rings.clear()
  savedRings.forEach((v, k) => rings.set(k, v))

  console.log('Event recorder tests complete')
  }

  return {notesAt: notesAt}
})
