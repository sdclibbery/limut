'use strict'
define(function(require) {
  let consoleOut = require('console')

  // Code is re-parsed on every update and every section change, so each warning is shown once per
  // update by the user, or once per page load when it comes from an included file
  let makeWarnings = (out) => {
    let shown = new Set()
    let shownFromIncludes = new Set()
    let fromInclude = false
    return {
      startUpdate: () => shown.clear(),
      setFromInclude: (v) => { fromInclude = v },
      warn: (msg) => {
        let set = fromInclude ? shownFromIncludes : shown
        if (set.has(msg)) { return }
        set.add(msg)
        out('🟠 '+msg)
      },
    }
  }

  let shorten = (str) => {
    str = str.trim().replace(/\s+/g, ' ')
    return str.length > 30 ? str.slice(0,30)+'...' : str
  }

  let firstToken = (str) => str.match(/^(\w[\w.]*|[^\s,]{1,12}|)/)[0]

  let droppedMessage = (context, dropped, next) => {
    let msg = `${context ? context+': ' : ''}'${shorten(dropped)}' ignored before '${firstToken(next)}' (missing operator?)`
    let timing = dropped.match(/\]([tlsrn])([\d./]+)$/i)
    if (timing && /^x(?!\w)/i.test(next)) {
      msg += `. For section timing, put the x before the number: ${timing[1]}x${timing[2]}`
    }
    return msg
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual) => {
      let x = JSON.stringify(expected)
      let a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }

    let out = []
    let w = makeWarnings(s => out.push(s))
    w.warn('a')
    w.warn('a')
    assert(['🟠 a'], out)
    w.startUpdate()
    w.warn('a')
    assert(2, out.length)
    w.setFromInclude(true)
    w.warn('b')
    w.startUpdate()
    w.warn('b')
    assert(3, out.length)

    assert(`p.add: '[1,2]t8' ignored before 'x' (missing operator?). For section timing, put the x before the number: tx8`,
      droppedMessage('p.add', '[1,2]t8', 'x'))
    assert(`'0.3' ignored before 'w' (missing operator?)`, droppedMessage(undefined, '0.3', 'w'))
    assert(`'[1,2]t8' ignored before 'xx' (missing operator?)`, droppedMessage(undefined, '[1,2]t8', 'xx'))
    assert(`'abs' ignored before '(x))' (missing operator?)`, droppedMessage(undefined, 'abs ', '(x)) }'))

    console.log('Parse warnings tests complete')
  }

  return Object.assign(makeWarnings(consoleOut), { droppedMessage })
})
