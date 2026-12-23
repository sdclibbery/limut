'use strict'
// End to end check of the limut host side (draw/hub75/host/) against the mock display.
//
// The inline ?test blocks cover the pure parts - hashing, chunk maths, endpoint resolution, layer
// keys - but they cannot prove the thing that actually matters: that a real browser running the
// real app, given a real px chain, uploads the right asset, compiles the right program, binds a
// layer and then holds a 60Hz uniform stream. This drives exactly that, and asserts on what the
// *display* observed, which is the same standard selftest.js holds the display itself to.
//
//   sh server.sh                          # limut must be served on :8000
//   node draw/hub75/mock/host-check.js
//
// Chrome is driven by URL alone: no CDP, because Chrome 148's Runtime.evaluate hangs. mock/
// harness.html seeds the editor through localStorage and calls the app's own go().

let http = require('node:http')
let { spawn } = require('node:child_process')
let display = require('./display')
let codec = require('../codec')

let CHROME = process.env.CHROME ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
let FIREFOX = process.env.FIREFOX || '/Applications/Firefox.app/Contents/MacOS/firefox'
let LIMUT = process.env.LIMUT_URL || 'http://localhost:8000'
let PORT = parseInt(process.env.PORT || '7576', 10) // not 7575, so a mock left running for manual work is not disturbed. Set it to run scenarios side by side

let passed = 0
let failed = 0
let check = (name, ok, detail) => {
  if (ok) { passed++; console.log('  PASS  ' + name) }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '\n          ' + detail : '')) }
}

let sleep = (ms) => new Promise(r => setTimeout(r, ms))

let serverUp = () => new Promise(resolve => {
  let req = http.get(LIMUT + '/', res => { res.resume(); resolve(res.statusCode < 400) })
  req.on('error', () => resolve(false))
  req.setTimeout(2000, () => { req.destroy(); resolve(false) })
})

// Count every message type the host sends, so "a failed program is never resent" can be asserted
// as a number rather than inferred from the absence of an error
let instrument = (d) => {
  let counts = {}
  let dims = []
  // An ordered, timestamped log of everything the display was sent. Counts answer "how many"; this
  // answers "in what order, and how long apart", which is the only way to see whether the host
  // waited for an ack before sending what depends on it.
  let events = []
  let inner = d.handleText
  d.handleText = (conn, text) => {
    try {
      let m = JSON.parse(text)
      counts[m.type] = (counts[m.type] || 0) + 1
      events.push({ type: m.type, prog: m.prog || m.id, t: Date.now() })
    } catch (e) {}
    return inner(conn, text)
  }
  // Uniform counts are read BEFORE the display sees the packet: a count that disagrees with the
  // bound program closes the session, so by the time the display has finished with it the evidence
  // of what went wrong is a dead socket and nothing else.
  let uniformCounts = []
  let innerFrame = d.handleFrame
  d.handleFrame = (conn, bytes) => {
    try {
      let f = codec.decodeFrame(bytes)
      uniformCounts.push(f.layerCount === 1 ? f.layers[0].uniformCount : 0)
    } catch (e) {}
    let r = innerFrame(conn, bytes)
    dims.push(d.dim)
    return r
  }
  return { counts, dims, events, uniformCounts }
}

let runNumber = 0
let runChrome = (url, seconds, extraFlags) => {
  // A fresh profile per run. A shared one caches the app's modules, and the dev server sends no
  // Cache-Control, so a scenario would quietly exercise the previous edit's code and pass or fail
  // for the wrong reason - which is exactly what happened while this file was being written.
  let profile = `/tmp/limut-hub75-check-profile-${process.pid}-${++runNumber}`
  let args = [
    '--headless=new',
    '--autoplay-policy=no-user-gesture-required', // no user gesture in headless, so the audio clock would never start
    '--enable-logging=stderr', '--v=1',
    '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + profile,
  ].concat(extraFlags || []).concat([url])
  let p = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  let log = ''
  p.stderr.on('data', b => { log += b.toString() })
  return {
    done: sleep(seconds * 1000).then(() => {
      // p.kill() alone leaves Chrome's helper processes alive, and a leftover browser keeps retrying
      // the display with `takeover: true` in its hello - so it silently evicts the *next* scenario's
      // session, which then fails with "another client took the display" for reasons nothing in that
      // scenario explains. It cost a misread result here before it was found. Kill the process group,
      // then anything still holding this run's unique profile path; matching on the profile rather
      // than on "Chrome" is what keeps the developer's own browser out of it.
      try { process.kill(-p.pid, 'SIGKILL') } catch (e) { try { p.kill('SIGKILL') } catch (e2) {} }
      try { require('node:child_process').execFileSync('pkill', ['-f', profile]) } catch (e) {}
      try { require('node:fs').rmSync(profile, {recursive: true, force: true}) } catch (e) {}
      return log
    }),
    proc: p,
  }
}

// The same contract as runChrome, because there is nothing Chrome specific about the contract: the
// browser is driven by URL alone and every assertion comes from what the *display* observed. It
// exists because this file having only ever run one engine is what let a Firefox-only failure
// survive 62 passing assertions - the wall kept a picture whose player had been commented out.
let runFirefox = (url, seconds) => {
  let fs = require('node:fs')
  let profile = `/tmp/limut-hub75-check-ff-${process.pid}-${++runNumber}`
  fs.mkdirSync(profile, {recursive: true}) // -profile refuses a path that does not exist
  fs.writeFileSync(profile + '/user.js', [
    'user_pref("media.autoplay.default", 0);',            // no user gesture headless, so the audio clock
    'user_pref("media.autoplay.blocking_policy", 0);',    // would never start and no beat would ever fire
    'user_pref("devtools.console.stdout.content", true);', // console.* to stdout, so consoleLines works
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    // The prefs equivalent of Chrome's --use-fake-device/ui-for-media-stream, so the webcam scenario
    // exercises the refusal of a real capture texture here too rather than the "not ready yet" path
    'user_pref("media.navigator.streams.fake", true);',
    'user_pref("media.navigator.permission.disabled", true);',
    '',
  ].join('\n'))
  // -no-remote matters: without it this hands the URL to the developer's own running Firefox and
  // opens a tab there instead of starting a headless one, and the run then measures nothing.
  // MOZ_HEADLESS rather than --headless, because Firefox re-execs itself and the flag does not
  // always survive that - and detached, so the whole tree can be killed as a process group below.
  let p = spawn(FIREFOX, ['-no-remote', '-profile', profile, url],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: Object.assign({}, process.env, {MOZ_HEADLESS: '1'}) })
  let log = ''
  p.stdout.on('data', b => { log += b.toString() })
  p.stderr.on('data', b => { log += b.toString() })
  return {
    done: sleep(seconds * 1000).then(() => {
      // p.kill() alone is not enough and the failure is nasty rather than obvious: Firefox re-execs,
      // so the surviving process keeps retrying the display with backoff, and its `hello` carries
      // takeover:true - so a leftover browser silently evicts the *next* scenario's session and that
      // scenario fails with "another client took the display". Kill the group, then anything still
      // holding this run's unique profile path. Matching on the profile and never on "firefox" is
      // what keeps the developer's own browser out of it.
      try { process.kill(-p.pid, 'SIGKILL') } catch (e) { try { p.kill('SIGKILL') } catch (e2) {} }
      try { require('node:child_process').execFileSync('pkill', ['-f', profile]) } catch (e) {}
      try { fs.rmSync(profile, {recursive: true, force: true}) } catch (e) {}
      return log
    }),
    proc: p,
  }
}

// Chrome wraps each console line in its own logging prefix; Firefox's devtools.console.stdout.content
// prints it raw. One helper for both, so a scenario reads the same either way.
let consoleLines = (log) => log.indexOf('INFO:CONSOLE') === -1
  ? log.split('\n')
  : log.split('\n')
    .filter(l => l.indexOf('INFO:CONSOLE') !== -1)
    .map(l => l.replace(/^.*CONSOLE[^"]*"/, '').replace(/", source:.*$/, ''))

// Which engine the scenarios drive. Firefox is where the comment-out bug showed and Chrome is where
// every assertion here was written, so both have to be runnable.
let ENGINE = process.argv.includes('--firefox') ? 'firefox' : 'chrome'
let run = (url, seconds, extraFlags) => // extraFlags are Chrome's; Firefox's equivalents are prefs above
  ENGINE === 'firefox' ? runFirefox(url, seconds) : runChrome(url, seconds, extraFlags)

// ---- scenarios -------------------------------------------------------------------------------

let PX = "px=mul{sin{}}>>tex1d{{x}->{labh:x}}"

let scenarioHappy = async () => {
  console.log('\nhappy path: one lut, one program, a bound layer and a 60Hz stream')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let code = `v1 visualsynth, ${PX}, display='localhost:${PORT}', dim=[0:1]l`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  let log = await run(url, 20).done
  let x = d.display

  check('a session was opened', x.sessions >= 1, `sessions=${x.sessions}`)
  check('exactly one asset was uploaded', x.assets.size === 1, `assets=${x.assets.size}`)
  let asset = Array.from(x.assets.values())[0]
  if (asset) {
    check('the asset is a 1d lut of 256 texels', asset.kind === 'lut' && asset.dims === 1 && asset.size === 256,
      JSON.stringify({ kind: asset.kind, dims: asset.dims, size: asset.size }))
    // The display verifies the SHA-256 itself before caching, so its presence here is the proof
    check('its bytes hash to the announced id', asset.data.length === 256 * 4, `${asset.data.length} bytes`)
  } else {
    check('the asset is a 1d lut of 256 texels', false, 'no asset cached')
    check('its bytes hash to the announced id', false, 'no asset cached')
  }
  check('one program was sent and it compiled', x.progs.size === 1 && Array.from(x.progs.values())[0].ok,
    JSON.stringify(Array.from(x.progs.values()).map(p => ({ ok: p.ok, log: p.log }))))
  let prog = Array.from(x.progs.values())[0]
  if (prog) {
    // checkProgram already rejected a uniform list that disagrees with the source, which is the
    // silent wrong picture bug positional slots make possible
    check('its uniform list matches the source', prog.uniforms.length === 1 && prog.uniforms[0] === 'u_vs0',
      JSON.stringify(prog.uniforms))
    check('the source is a self contained #version 300 es shader',
      /^#version 300 es\b/.test(prog.frag) && prog.frag.indexOf('uniform sampler2D u_vstex0;') !== -1)
  }
  check('a layer is bound', x.layer !== null && x.layer.id === 0, JSON.stringify(x.layer))
  if (x.layer) {
    check('the layer binds unit 0 to the cached asset',
      x.layer.textures.length === 1 && x.layer.textures[0].unit === 0 && x.assets.has(x.layer.textures[0].asset),
      JSON.stringify(x.layer.textures))
  }
  check('at least 60 frame packets arrived', x.lastSeq >= 60, `lastSeq=${x.lastSeq}`)
  check('frames were consumed at the display cadence', x.stats.rendered > 30, `rendered=${x.stats.rendered}`)
  // A uniform count that disagreed with the bound program is a session closing protocol error, so
  // a session still open after hundreds of frames is itself the assertion
  check('the session survived the whole stream', x.session !== null)
  check('dim=[0:1]l swept rather than sitting at its default',
    Math.max(...seen.dims) - Math.min(...seen.dims) > 0.1,
    `dim range ${Math.min(...seen.dims).toFixed(3)}..${Math.max(...seen.dims).toFixed(3)}`)
  check('the layer was bound once, not re-sent every event', seen.counts.layer === 1,
    `layer messages=${seen.counts.layer}`)
  check('the program was sent once', seen.counts.prog === 1, `prog messages=${seen.counts.prog}`)

  let lines = consoleLines(log)
  check('the host reported the connection', lines.some(l => /hub75 .*connected/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')
  check('nothing errored in the app', !lines.some(l => /🔴/.test(l)),
    lines.filter(l => /🔴/.test(l)).join('\n          '))

  d.stop()
}

let scenarioCompileFailure = async () => {
  console.log('\ncompile failure: reported once, and the program is never re-sent')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: 'u_vstex0', drop: 0, verbose: false })
  let seen = instrument(d.display)
  let code = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  let log = await run(url, 20).done
  let x = d.display

  check('a session was opened', x.sessions >= 1, `sessions=${x.sessions}`)
  check('the program is cached as failed', x.progs.size === 1 && !Array.from(x.progs.values())[0].ok)
  // The point of the whole test: a compile failure is permanent for that source, exactly as
  // draw/visualsynth.js treats a local one, so a player firing every beat must not resend it
  check('the program was sent exactly once despite many events', seen.counts.prog === 1,
    `prog messages=${seen.counts.prog}`)
  check('no layer was bound', x.layer === null, JSON.stringify(x.layer))
  check('frames still flow, carrying no layer', x.lastSeq >= 60, `lastSeq=${x.lastSeq}`)

  let lines = consoleLines(log)
  check('the host surfaced the compile error with its log',
    lines.some(l => /hub75 .*shader compile error/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')

  // The regression these guard. Protocol v1 has no layer acknowledgement, so the host binds
  // optimistically the moment it sends `layer` -- while the display, which refuses to bind a
  // program that failed to compile, has not. The next frame packet then names a layer the display
  // does not have, which §12.1 makes a session closing protocol error. So a shader the display
  // merely *rejected* became a disconnect, closing the socket on top of the compile log that
  // explains it and leaving an unexplained connect/disconnect loop as the only visible symptom.
  // One session, still open, is the whole assertion.
  check('the compile failure did not close the session', x.sessions === 1 && x.session !== null,
    `sessions=${x.sessions} session=${x.session === null ? 'closed' : 'open'}`)
  check('no protocol error was raised', !lines.some(l => /protocol error/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          '))

  d.stop()
}

let scenarioPacketLoss = async () => {
  console.log('\npacket loss: the stream stays up and is accounted for')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 20, verbose: false })
  let code = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  await run(url, 18).done
  let x = d.display

  check('a layer is still bound', x.layer !== null)
  check('losses were counted', x.stats.dropped > 0, `dropped=${x.stats.dropped}`)
  check('the stream kept going through them', x.lastSeq >= 60, `lastSeq=${x.lastSeq}`)
  check('the session survived', x.session !== null)

  d.stop()
}

let scenarioRestart = async () => {
  console.log('\nrestart: the display comes back with empty caches and must be re-supplied')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let code = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  let browser = run(url, 34)

  await sleep(15000)
  let boundBefore = d.display.layer !== null
  let assetsBefore = d.display.assets.size
  // Order matters. stop() closes the listener but leaves live sockets up, so the socket has to be
  // dropped too - and it has to be dropped *after* the listener is gone, or the host's first
  // 250ms retry reconnects to the display that is about to disappear and then sits happily on a
  // socket nothing is serving.
  d.stop()
  if (d.display.session) { d.display.session.conn.close(1000, 'restart') }
  await sleep(2500) // everything the display knew is gone, and the port is free again
  // A brand new display on the same port: same name, no caches, exactly as a power cycle looks
  let d2 = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen2 = instrument(d2.display)
  let log = await browser.done
  let x = d2.display
  let lines = consoleLines(log)

  check('a layer was bound before the restart', boundBefore && assetsBefore === 1)
  check('the host noticed the disconnect', lines.some(l => /hub75 .*disconnected/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')
  check('the host reconnected to the new display', x.sessions >= 1, `sessions=${x.sessions}`)
  // The bug this scenario exists for: a host that trusted its own idea of the display's cache
  // would bind a layer naming a program this display has never seen, which is a session closing
  // protocol error - and it would then reconnect straight back into the same wrong assumption
  check('it re-uploaded the asset rather than assuming it was cached', x.assets.size === 1,
    `assets=${x.assets.size}`)
  check('it re-sent the program', x.progs.size === 1, `progs=${x.progs.size}`)
  check('a layer is bound on the new display', x.layer !== null, JSON.stringify(x.layer))
  check('no protocol error closed the session', x.session !== null)
  check('the stream is flowing again', x.lastSeq >= 30, `lastSeq=${x.lastSeq}`)
  check('it asked before re-sending', seen2.counts.have >= 1, `have messages=${seen2.counts.have}`)
  check('it reported connecting a second time', lines.filter(l => /hub75 [^ ]+: connected/.test(l)).length >= 2,
    lines.filter(l => /hub75/.test(l)).join('\n          '))

  d2.stop()
}

let scenarioReconnect = async () => {
  console.log('\nreconnect: the content addressed caches make it a have round trip, not a re-upload')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let code = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  let browser = run(url, 26)

  // Drop the socket from the display end once the layer is up, leaving the display's caches intact
  await sleep(14000)
  let boundBefore = d.display.layer !== null
  let seqBefore = d.display.lastSeq
  if (d.display.session) { d.display.session.conn.close(1000, 'test disconnect') }
  await browser.done
  let x = d.display

  check('a layer was bound before the disconnect', boundBefore)
  check('the host reconnected', x.sessions >= 2, `sessions=${x.sessions}`)
  check('it asked what was missing rather than assuming', seen.counts.have >= 1, `have messages=${seen.counts.have}`)
  // The whole point of content addressing: caches survive the session change (PROTOCOL.md 5.1), so
  // a reconnect costs a round trip rather than re-uploading every texture
  check('the asset was uploaded only once across both sessions', seen.counts.asset === 1,
    `asset announces=${seen.counts.asset}`)
  check('the program was sent only once', seen.counts.prog === 1, `prog messages=${seen.counts.prog}`)
  check('the layer was re-bound on the new session', seen.counts.layer === 2, `layer messages=${seen.counts.layer}`)
  check('a layer is bound again', x.layer !== null)
  check('the stream resumed', x.lastSeq > seqBefore, `seq ${seqBefore} -> ${x.lastSeq}`)

  d.stop()
}

let scenarioLiveEdit = async () => {
  console.log('\nlive edit: a changed lut re-binds even though the GLSL is byte identical')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  // Same chain shape, inverted lut. codegen bakes only the lut's *size* into the source, so both
  // edits generate byte identical GLSL and share a program id while needing different texture data.
  // If the host keyed layers on the shader alone, the second would silently render the first's lut.
  let one = `v1 visualsynth, px=mul{sin{}}>>tex1d{{x}->x}, display='localhost:${PORT}'`
  let two = `v1 visualsynth, px=mul{sin{}}>>tex1d{{x}->1-x}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(one)}` +
    `&code2=${encodeURIComponent(two)}&runafter2=9000`
  await run(url, 26).done
  let x = d.display

  check('both luts were uploaded', x.assets.size === 2, `assets=${x.assets.size}`)
  check('they are different bytes', (() => {
    let a = Array.from(x.assets.values())
    return a.length === 2 && Buffer.compare(a[0].data, a[1].data) !== 0
  })())
  check('the two chains shared one program', x.progs.size === 1 && seen.counts.prog === 1,
    `progs cached=${x.progs.size} prog messages=${seen.counts.prog}`)
  check('the layer was re-bound for the second lut', seen.counts.layer === 2, `layer messages=${seen.counts.layer}`)
  let last = x.layer
  check('the bound layer names the second lut', last !== null &&
    last.textures.length === 1 && last.textures[0].asset === Array.from(x.assets.keys())[1],
    JSON.stringify(last))
  check('the session survived the swap', x.session !== null)

  d.stop()
}

let scenarioSlowCompile = async () => {
  console.log('\nslow compile: the layer waits for progok, so the display never rebinds under a stale uniform stream')
  let SLOW = 2000
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null,
                          slowCompile: SLOW, drop: 0, verbose: false })
  let seen = instrument(d.display)
  // Two chains with DIFFERENT uniform counts - which is what the `edit` scenario deliberately does
  // not do, since it exists to prove two chains can share one program. The count is what makes the
  // window visible: the host's frame stream carries the *bound* program's slots, so if the display
  // rebinds while the old program is still bound at this end, the very next frame disagrees with it
  // and §12.1 closes the session. Before that it draws the new program from the old one's values,
  // which is the white frame the wall then holds for the whole reconnect.
  let one = `v1 visualsynth, px=mul{sin{}}, display='localhost:${PORT}'`
  let two = `v1 visualsynth, px=mul{sin{}}>>mul{cos{}}>>mul{sin{2}}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(one)}` +
    `&code2=${encodeURIComponent(two)}&runafter2=9000`
  let log = await run(url, 26).done
  let x = d.display

  let progs = Array.from(x.progs.values())
  let progIds = Array.from(x.progs.keys()) // insertion order, so [1] is the edited chain
  check('both chains compiled, as two separate programs', x.progs.size === 2 && progs.every(p => p.ok),
    JSON.stringify(progs.map(p => ({ ok: p.ok, uniforms: p.uniforms.length, log: p.log }))))
  // The premise of the whole scenario. If codegen ever makes these two agree, this test silently
  // stops testing anything, so it is asserted rather than assumed.
  check('and they declare different uniform counts, which is what opens the window',
    progs.length === 2 && progs[0].uniforms.length !== progs[1].uniforms.length,
    JSON.stringify(progs.map(p => p.uniforms.length)))

  // The fix itself: every layer arrives only after the ack for the program it names. With the ack
  // deferred by SLOW ms, a host that sent the layer alongside the program shows up as a gap of
  // roughly zero here.
  let gaps = seen.events.filter(e => e.type === 'layer').map(l => {
    let p = seen.events.filter(e => e.type === 'prog' && e.prog === l.prog && e.t <= l.t).pop()
    return p ? l.t - p.t : null
  })
  check('two layers were bound, one per chain', seen.counts.layer === 2 && seen.counts.prog === 2,
    `prog=${seen.counts.prog} layer=${seen.counts.layer}`)
  check('each layer waited for its program to be acknowledged',
    gaps.length > 0 && gaps.every(g => g !== null && g >= SLOW * 0.8),
    `prog->layer gaps ${JSON.stringify(gaps)}ms, deferred ack ${SLOW}ms`)

  // ...and the consequence. A uniform count that disagrees with the bound program is a session
  // closing protocol error at the display, so a session still open after the swap is the assertion.
  check('the session survived the swap', x.session !== null)
  check('the second chain ended up bound', x.layer !== null && x.layer.prog === progIds[1],
    JSON.stringify({ bound: x.layer && x.layer.prog, expected: progIds[1] }))
  let counts = Array.from(new Set(seen.uniformCounts))
  let declared = [0].concat(progs.map(p => p.uniforms.length))
  check('no frame ever carried a uniform count no program declares',
    counts.every(c => declared.indexOf(c) !== -1),
    `frame counts seen ${JSON.stringify(counts)}, programs declare ${JSON.stringify(declared)}`)
  check('frames kept flowing across the compile', x.lastSeq >= 60, `lastSeq=${x.lastSeq}`)

  let lines = consoleLines(log)
  check('the host never lost the link', !lines.some(l => /disconnected/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          '))
  check('nothing errored in the app', !lines.some(l => /🔴/.test(l)),
    lines.filter(l => /🔴/.test(l)).join('\n          '))

  d.stop()
}

let scenarioEditBack = async () => {
  console.log('\nedit back: undoing an edit while it is still compiling leaves the original on the wall')
  let SLOW = 5000
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null,
                          slowCompile: SLOW, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let one = `v1 visualsynth, px=mul{sin{}}, display='localhost:${PORT}'`
  let two = `v1 visualsynth, px=mul{sin{}}>>mul{cos{}}>>mul{sin{2}}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(one)}` +
    `&code2=${encodeURIComponent(two)}&runafter2=9000&code3=${encodeURIComponent(one)}&runafter3=2500`
  await run(url, 30).done
  let x = d.display
  let progIds = Array.from(x.progs.keys())

  check('both programs were sent, and compiled', x.progs.size === 2 && Array.from(x.progs.values()).every(p => p.ok),
    `progs=${x.progs.size}`)
  check('the original is what is bound', x.layer !== null && x.layer.prog === progIds[0],
    JSON.stringify({ bound: x.layer && x.layer.prog, progs: progIds }))
  check('and the abandoned one never was', !seen.events.some(e => e.type === 'layer' && e.prog === progIds[1]),
    JSON.stringify(seen.events.filter(e => e.type === 'layer')))
  check('the session survived', x.session !== null)

  d.stop()
}

let scenarioCommentOut = async () => {
  console.log('\ncomment out: the display is given up when the line is commented, not only on Ctrl-.')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  // The whole scenario is the second edit: the same line, commented out. gc_sweep destroys the
  // player, and perFrameUpdate is supposed to notice the owner is gone and release the layer.
  let live = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let out = `// v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(live)}` +
    `&code2=${encodeURIComponent(out)}&runafter2=9000`
  await run(url, 20).done
  let x = d.display

  check('a layer was bound while the line was live', seen.counts.layer >= 1,
    `layer messages=${seen.counts.layer}`)
  check('the display was told to unlayer', seen.counts.unlayer >= 1,
    `unlayer messages=${seen.counts.unlayer}`)
  check('nothing is bound at the end', x.layer === null, JSON.stringify(x.layer))
  // The session stays up: only the layer goes. dim, test patterns and `hub75 status` all still work
  check('the session survived', x.session !== null)

  d.stop()
}

// The comment-out above, but with the link down at the moment it happens. This is the scenario the
// Firefox bug needed: onclose clears the host's idea of what it bound (the display may have
// restarted), so a release while disconnected sent no `unlayer` at all - and nothing ever retried it,
// because release() deletes layers[name] so hub75.js's orphan poll is finished, and reconcile()
// returns early on a null `desired`. The wall kept a picture whose player was gone for the rest of
// the session, unreachably. It reproduces in Chrome too, which is the proof the engine was never the
// mechanism - only which end dropped its socket.
let scenarioBlankAfterDrop = async () => {
  console.log('\nblank after drop: a display given up while the link was down is still told about it')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let live = `v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let out = `// v1 visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(live)}` +
    `&code2=${encodeURIComponent(out)}&runafter2=17000`
  let browser = run(url, 36)

  await sleep(14000)
  let boundBefore = d.display.layer !== null
  // The listener has to go first, or the host's 250ms retry reconnects and re-binds before the
  // comment-out lands - which would quietly test the happy path instead of this one
  d.stop()
  if (d.display.session) { d.display.session.conn.close(1000, 'link dropped') }
  await sleep(6000) // the comment-out lands at 17s, with nothing listening to hear about it
  let boundWhileDown = d.display.layer !== null
  // The same display, listener back. It still believes a layer is bound, because a socket close does
  // not unbind - the layer is display state (PROTOCOL.md 7.2)
  let d2 = display.start({ port: PORT, display: d.display, name: 'hub75-check', w: 128, h: 64,
                           failCompile: null, drop: 0, verbose: false })
  await browser.done
  let x = d2.display

  check('a layer was bound before the link dropped', boundBefore)
  check('the display still held it while disconnected', boundWhileDown)
  check('the host reconnected', x.sessions >= 2, `sessions=${x.sessions}`)
  check('the display was told to unlayer once it could be', seen.counts.unlayer >= 1,
    `unlayer messages=${seen.counts.unlayer}`)
  check('nothing is bound at the end', x.layer === null, JSON.stringify(x.layer))
  check('the session survived', x.session !== null)
  // and it is said once, not re-sent every frame for the rest of the run
  check('the blank was not repeated every frame', (seen.counts.unlayer || 0) <= 2,
    `unlayer messages=${seen.counts.unlayer}`)

  d2.stop()
}

// The comment-out above, but with the display bound line's id **reused by another live line** - a
// `v scopefft` beside a commented `v visualsynth, display=...`, which is an entirely ordinary thing
// to have in a live coding file. The orphan poll asked only whether *something* answered to that id,
// and the scope answered, so the layer was never released: the wall kept a picture whose chain no
// longer existed in the code, animating from the dead event's params, until Ctrl-. This is the real
// reported bug, and it is not browser specific - it reproduces identically in both engines.
let scenarioIdReuse = async () => {
  console.log('\nid reuse: a live line inheriting the display bound line\'s id must not keep the layer alive')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  // Order as the user had it: the scope first, so the visualsynth owns the id while it is live
  let live = `v scopefft\nv2 scope\nv visualsynth, ${PX}, display='localhost:${PORT}'`
  let out = `v scopefft\nv2 scope\n// v visualsynth, ${PX}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(live)}` +
    `&code2=${encodeURIComponent(out)}&runafter2=9000`
  await run(url, 24).done
  let x = d.display

  check('a layer was bound while the visualsynth line was live', seen.counts.layer >= 1,
    `layer messages=${seen.counts.layer}`)
  check('the display was told to unlayer even though the id survived', seen.counts.unlayer >= 1,
    `unlayer messages=${seen.counts.unlayer}`)
  check('nothing is bound at the end', x.layer === null, JSON.stringify(x.layer))
  check('the session survived', x.session !== null)

  d.stop()
}

let scenarioWebcam = async () => {
  console.log('\nwebcam: refused rather than bound, because it cannot be shipped')
  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let code = `v1 visualsynth, px=tex{webcam{}}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`
  let log = await run(url, 20, [
    '--use-fake-device-for-media-stream', // a real capture texture, so this exercises the refusal
    '--use-fake-ui-for-media-stream',     // rather than the "not ready yet" path
  ]).done
  let x = d.display

  check('a session was opened anyway', x.sessions >= 1, `sessions=${x.sessions}`)
  check('no program was sent', seen.counts.prog === undefined, `prog messages=${seen.counts.prog}`)
  check('no layer was bound', x.layer === null, JSON.stringify(x.layer))
  // Frames keep flowing with layerCount 0, so dim and the beat clock stay live with nothing bound
  check('frames still flow, carrying no layer', x.lastSeq >= 60, `lastSeq=${x.lastSeq}`)
  let lines = consoleLines(log)
  check('the host said why', lines.some(l => /hub75 .*webcam/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')

  d.stop()
}

let scenarioFeedback = async () => {
  console.log('\nfeedback: a pxprev chain binds a history texture that names no asset')
  let code = `v1 visualsynth, px=uv>>pxprev>>mix{uv>>mul{1/2}>>add{1/2}>>set{b:0,a:1}, 1/2}, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`

  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let log = await run(url, 20).done
  let x = d.display
  check('a session was opened', x.sessions >= 1, `sessions=${x.sessions}`)
  check('no asset was uploaded', x.assets.size === 0, `assets=${x.assets.size}`)
  let prog = Array.from(x.progs.values())[0]
  check('one program was sent and it compiled', x.progs.size === 1 && prog.ok,
    JSON.stringify(Array.from(x.progs.values()).map(p => ({ ok: p.ok, log: p.log }))))
  if (prog) {
    check('the source samples the history and declares its bounds',
      prog.frag.indexOf('uniform sampler2D u_vstex0;') !== -1 && prog.frag.indexOf('uniform vec4 u_vsfb;') !== -1)
  }
  check('the layer binds unit 0 as feedback',
    x.layer !== null && JSON.stringify(x.layer.textures) === JSON.stringify([{ unit: 0, sampler: 'sampler2D', feedback: true }]),
    JSON.stringify(x.layer))
  check('frames were consumed', x.stats.rendered > 30, `rendered=${x.stats.rendered}`)
  check('the session survived the whole stream', x.session !== null)
  check('the layer was bound once', seen.counts.layer === 1, `layer messages=${seen.counts.layer}`)
  let lines = consoleLines(log)
  check('nothing errored in the app', !lines.some(l => /🔴/.test(l)),
    lines.filter(l => /🔴/.test(l)).join('\n          '))
  d.stop()
  await sleep(500)

  console.log('\nfeedback: refused, not sent, by a display that does not list the feature')
  d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, noFeedback: true, verbose: false })
  seen = instrument(d.display)
  log = await run(url, 20).done
  x = d.display
  check('a session was opened anyway', x.sessions >= 1, `sessions=${x.sessions}`)
  check('no program was sent', seen.counts.prog === undefined, `prog messages=${seen.counts.prog}`)
  check('no layer was bound', x.layer === null, JSON.stringify(x.layer))
  check('the session was never closed by a protocol error', x.sessions === 1, `sessions=${x.sessions}`)
  lines = consoleLines(log)
  check('the host said why', lines.some(l => /hub75 .*does not support pxprev/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')
  d.stop()
}

let scenarioFog = async () => {
  console.log('\nfog: pxrec and pxprev{blur:} bind the history and its pyramid, naming no asset')
  let code = `include 'lib/visual.limut'\nv1 visualsynth, px=uv>>mul{1/2}>>fog, display='localhost:${PORT}'`
  let url = `${LIMUT}/draw/hub75/mock/harness.html?code=${encodeURIComponent(code)}`

  let d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, verbose: false })
  let seen = instrument(d.display)
  let log = await run(url, 20).done
  let x = d.display
  let prog = Array.from(x.progs.values())[0]
  check('one program was sent and it compiled', x.progs.size === 1 && prog.ok,
    JSON.stringify(Array.from(x.progs.values()).map(p => ({ ok: p.ok, log: p.log }))))
  if (prog) { check('the source declares the record output', prog.frag.indexOf('layout(location = 1) out vec4 fragRecord;') !== -1) }
  let units = x.layer ? x.layer.textures.filter(t => t.feedback !== undefined) : []
  check('the layer binds one history and one pyramid',
    units.length === 2 && units.filter(t => t.feedback === true).length === 1 && units.filter(t => t.feedback === 'pyramid').length === 1,
    JSON.stringify(x.layer))
  check('frames were consumed', x.stats.rendered > 30, `rendered=${x.stats.rendered}`)
  check('the layer was bound once', seen.counts.layer === 1, `layer messages=${seen.counts.layer}`)
  let lines = consoleLines(log)
  check('nothing errored in the app', !lines.some(l => /🔴|🟠/.test(l)),
    lines.filter(l => /🔴|🟠/.test(l)).join('\n          '))
  d.stop()
  await sleep(500)

  console.log('\nfog: refused, not sent, by a display without feedbackblur')
  d = display.start({ port: PORT, name: 'hub75-check', w: 128, h: 64, failCompile: null, drop: 0, noFeedbackBlur: true, verbose: false })
  seen = instrument(d.display)
  log = await run(url, 20).done
  x = d.display
  check('no program was sent', seen.counts.prog === undefined, `prog messages=${seen.counts.prog}`)
  check('the session was never closed by a protocol error', x.sessions === 1, `sessions=${x.sessions}`)
  lines = consoleLines(log)
  check('the host said why', lines.some(l => /hub75 .*does not support pxprev\{blur:\}/.test(l)),
    lines.filter(l => /hub75/.test(l)).join('\n          ') || '(no hub75 console output)')
  d.stop()
}

// ---- main ------------------------------------------------------------------------------------

let main = async () => {
  if (!(await serverUp())) {
    console.error(`🔴 limut is not being served at ${LIMUT}. Run: sh server.sh`)
    process.exit(2)
  }
  let only = process.argv.slice(2).find(a => a.indexOf('--') !== 0) // so --firefox is not read as a scenario name
  let all = {
    happy: scenarioHappy,
    compile: scenarioCompileFailure,
    loss: scenarioPacketLoss,
    reconnect: scenarioReconnect,
    restart: scenarioRestart,
    edit: scenarioLiveEdit,
    slowcompile: scenarioSlowCompile,
    editback: scenarioEditBack,
    comment: scenarioCommentOut,
    blankafterdrop: scenarioBlankAfterDrop,
    idreuse: scenarioIdReuse,
    webcam: scenarioWebcam,
    feedback: scenarioFeedback,
    fog: scenarioFog,
  }
  for (let name in all) {
    if (only && only !== name) { continue }
    await all[name]()
    await sleep(500) // let the port free up before the next scenario claims it
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => { console.error('🔴 ' + (e && e.stack || e)); process.exit(1) })
