'use strict';
define(function(require) {
  // Breadcrumbs through each animation frame tick, silent unless a tick stalls. They are written
  // BEFORE each piece of work because a browser that kills a long running script (Firefox's
  // "Script terminated by timeout") runs nothing after it: the stall is reported by the next tick.
  let maxMarks = 64

  let create = (clock, report, slowMs) => {
    let names = new Array(maxMarks)
    let ids = new Array(maxMarks)
    let times = new Float64Array(maxMarks)
    let n = 0
    let open = false

    let summary = (endTime) => {
      let phases = []
      for (let i = 0; i < n; i++) {
        let end = i+1 < n ? times[i+1] : endTime
        phases.push({name: ids[i] !== undefined ? names[i]+' '+ids[i] : names[i], ms: end - times[i]})
      }
      phases.sort((a, b) => b.ms - a.ms)
      return phases.slice(0, 4).map(p => `${p.name} ${Math.round(p.ms)}ms`).join(', ')
    }

    let start = () => {
      if (open && n > 0) {
        report(`⚠ previous frame never finished (killed?), ${Math.round(clock() - times[0])}ms ago; slowest: ${summary(clock())}`)
      }
      n = 0
      open = true
    }
    let mark = (name, id) => {
      if (!open || n >= maxMarks) { return }
      names[n] = name
      ids[n] = id
      times[n] = clock()
      n++
    }
    let end = () => {
      if (!open) { return }
      open = false
      let now = clock()
      if (n > 0 && now - times[0] > slowMs) {
        report(`⚠ slow frame ${Math.round(now - times[0])}ms; slowest: ${summary(now)}`)
      }
    }
    return {start, mark, end}
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual) => {
      if (expected !== actual) { console.trace(`Assertion failed.\n>>Expected: ${expected}\n>>Actual: ${actual}`) }
    }
    let t = 0
    let reports = []
    let w = create(() => t, (s) => reports.push(s), 1000)

    w.start(); w.mark('a'); t += 5; w.mark('play', 'p1'); t += 10; w.end()
    assert(0, reports.length) // A normal frame is silent

    w.start(); w.mark('a'); t += 5; w.mark('play', 'p1'); t += 2000; w.mark('draw'); t += 1; w.end()
    assert(1, reports.length)
    assert('⚠ slow frame 2006ms; slowest: play p1 2000ms, a 5ms, draw 1ms', reports[0])

    reports = []
    w.start(); w.mark('a'); t += 1; w.mark('play', 'p'); t += 10000 // Killed: end() never runs
    w.start()
    assert(1, reports.length)
    assert('⚠ previous frame never finished (killed?), 10001ms ago; slowest: play p 10000ms, a 1ms', reports[0])
    w.end()
    w.start()
    assert(1, reports.length) // Reported once

    reports = []
    w.end(); w.mark('late'); w.start()
    assert(0, reports.length) // Marks outside a frame (eg an async section rerun) are ignored

    console.log('Stall watch tests complete')
  }

  let consoleOut = require('console')
  return {create, watch: create(() => performance.now(), consoleOut, 1000)}
})
