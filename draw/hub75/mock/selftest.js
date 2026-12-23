'use strict'
// Scripted client that drives a display through every path in draw/hub75/PROTOCOL.md, including
// the ones that only ever happen when something has gone wrong.
//
//   node draw/hub75/mock/selftest.js                              // the mock, in process
//   node draw/hub75/mock/selftest.js --endpoint hub75-01.local:7575   // a real display
//
// The client is Node's built-in WebSocket (Node 18+), which is the same standards implementation
// a browser uses. That matters: it means these tests exercise the hand-rolled server in
// ws-server.js against a real client, not against a matching hand-rolled one.
//
// --endpoint points the same assertions at a display over the network — the C daemon in
// draw/hub75/pi/, normally. The suite is unchanged in that mode: the assertions that read the
// mock's internals through `main.display` read a snapshot of the remote display's /debug route
// instead, refreshed on every await. The slow compile block needs a display started with
// --slow-compile MS, and is run remotely only when the same flag is given here. Two blocks cannot work remotely and are skipped, and both
// say so when they are.

let crypto = require('node:crypto')
let codec = require('../codec')

// --endpoint host:port, or nothing for the in-process mock
let REMOTE = (() => {
  let i = process.argv.indexOf('--endpoint')
  return i >= 0 ? process.argv[i + 1] : null
})()
let SLOW = (() => {
  let i = process.argv.indexOf('--slow-compile')
  return i >= 0 ? parseInt(process.argv[i + 1], 10) : REMOTE ? 0 : 400
})()
let { start } = REMOTE ? { start: null } : require('./display')
let EP = REMOTE || 'localhost:7591'
let url = (path, ep) => `http://${ep || EP}${path}`

let passed = 0
let failed = 0
let check = (name, ok, detail) => {
  if (ok) { passed++; console.log(`  PASS  ${name}`) }
  else { failed++; console.log(`  FAIL  ${name}${detail !== undefined ? '\n          ' + detail : ''}`) }
}
let eq = (name, expected, actual) => {
  let x = JSON.stringify(expected)
  let a = JSON.stringify(actual)
  check(name, x === a, x === a ? undefined : `expected ${x}\n          actual   ${a}`)
}

let hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)

// ---- test client --------------------------------------------------------------------------

let endpoint = (p) => typeof p === 'number' ? `localhost:${p}` : p

let connect = (port) => new Promise((resolve, reject) => {
  let sock = new WebSocket(`ws://${endpoint(port)}/session`)
  sock.binaryType = 'arraybuffer'
  let queue = []
  let waiters = []
  let deliver = (m) => {
    let w = waiters.shift()
    if (w) { w(m) } else { queue.push(m) }
  }
  sock.addEventListener('message', (e) => {
    if (typeof e.data === 'string') { deliver(JSON.parse(e.data)) }
    else { deliver({ type: '(binary)', bytes: new Uint8Array(e.data) }) }
  })
  sock.addEventListener('close', (e) => deliver({ type: '(closed)', code: e.code, reason: e.reason }))
  sock.addEventListener('error', () => {})
  let c = {
    sock: sock,
    send: (obj) => sock.send(JSON.stringify(obj)),
    sendBin: (bytes) => sock.send(bytes),
    // Waits for the next message, ignoring the ~1Hz stat heartbeat so tests never race it
    next: async (timeoutMs) => { let m = await c._next(timeoutMs); await refresh(); return m },
    _next: (timeoutMs) => new Promise((res, rej) => {
      let take = () => {
        while (queue.length) {
          let m = queue.shift()
          if (m.type !== 'stat') { return res(m) }
        }
        let t = setTimeout(() => rej(new Error('timed out waiting for a message')), timeoutMs || 2000)
        waiters.push((m) => {
          clearTimeout(t)
          if (m.type === 'stat') { take() } else { res(m) }
        })
      }
      take()
    }),
    close: () => sock.close(),
  }
  sock.addEventListener('open', () => resolve(c))
  sock.addEventListener('error', (e) => reject(new Error('connect failed')))
})

// In remote mode `main.display` is a snapshot of the display's /debug route rather than the live
// object. Refreshing it on every await is what lets the assertions below stay byte for byte the
// same in both modes: every read of main.display.* in this file is preceded by an await of either
// sleep() or next().
let main = { display: null, stop: () => {} }
let refresh = async () => {
  if (!REMOTE) { return }
  try { main.display = await (await fetch(url('/debug'))).json() } catch (e) { /* keep the last */ }
}

let hello = async (port, opts) => {
  let c = await connect(port)
  c.send(Object.assign({ type: 'hello', proto: 1, client: 'selftest', name: 'selftest' }, opts || {}))
  c.welcome = await c.next()
  return c
}

let sleep = async (ms) => { await new Promise(r => setTimeout(r, ms)); await refresh() }

// ---- fixtures -----------------------------------------------------------------------------

// A realistic generated shader: exactly the shape draw/visualsynth/codegen.js emits
let fragFor = (uniformNames, texNames, samplers) => `#version 300 es
precision highp float;
${(samplers || []).includes('sampler3D') ? 'precision highp sampler3D;\n' : ''}in vec2 fragCoord;
out vec4 fragColor;
${uniformNames.map(n => `uniform vec4 ${n};`).join('\n')}
${(texNames || []).map((n, i) => `uniform ${(samplers || [])[i] || 'sampler2D'} ${n};\nuniform vec2 u_vsex${i};`).join('\n')}
void main() {
  vec4 v0 = vec4(fragCoord, 0.0, 1.0);
  vec4 v1 = ${uniformNames.length ? `v0 * ${uniformNames[0]}` : 'v0'};
  fragColor = v1;
}`

let progMsg = (uniformNames, samplers) => {
  let texNames = (samplers || []).map((s, i) => 'u_vstex' + i)
  let frag = fragFor(uniformNames, texNames, samplers)
  return { type: 'prog', id: hash(Buffer.from(frag, 'utf8')), frag: frag, uniforms: uniformNames }
}

// A 2d lut big enough to need several chunks: 96*96*4 = 36864 bytes = 3 chunks
let lutData = (dims, size) => {
  let texels = dims === 1 ? size : dims === 2 ? size * size : size * size * size
  let b = Buffer.alloc(texels * 4)
  for (let i = 0; i < texels; i++) { b[i * 4] = i & 255; b[i * 4 + 1] = (i >> 8) & 255; b[i * 4 + 3] = 255 }
  return b
}

let sendAsset = async (c, kind, data, dims, size) => {
  let id = hash(data)
  let chunks = Math.max(1, Math.ceil(data.length / codec.CHUNK_SIZE))
  c.send({ type: 'asset', id: id, kind: kind, dims: dims, size: size, bytes: data.length, chunks: chunks })
  for (let i = 0; i < chunks; i++) {
    c.sendBin(codec.encodeChunk(i, data.subarray(i * codec.CHUNK_SIZE, (i + 1) * codec.CHUNK_SIZE)))
  }
  return id
}

// ---- tests --------------------------------------------------------------------------------

// What welcome is checked against. Fixed for the mock we start ourselves; discovered from /info
// for a real display, which has its own name and its own panel size.
let NAME = 'mock-a'
let SIZE = { w: 128, h: 64 }

let run = async () => {
  if (REMOTE) { console.log(`driving the display at ${REMOTE}\n`) }
  else { main = start({ port: 7591, name: NAME, w: SIZE.w, h: SIZE.h, drop: 0, verbose: false, failCompile: null }) }
  await sleep(50)

  console.log('\ndiscovery')
  {
    let res = await fetch(url('/info'))
    let info = await res.json()
    eq('/info reports proto 1', 1, info.proto)
    if (REMOTE) {
      NAME = info.name
      SIZE = info.display
      check('/info reports a display name', typeof NAME === 'string' && NAME.length > 0, NAME)
      check('/info reports a panel size', SIZE && SIZE.w > 0 && SIZE.h > 0, JSON.stringify(SIZE))
    } else {
      eq('/info reports the display name', 'mock-a', info.name)
      eq('/info reports panel size', { w: 128, h: 64 }, info.display)
    }
    eq('/info sets CORS, without which a browser probe fails opaquely',
      '*', res.headers.get('access-control-allow-origin'))
    eq('/info reports not busy before any session', false, info.busy)
    check('/info lists the feedback feature', (info.features || []).includes('feedback'), JSON.stringify(info.features))
    check('/info lists the feedbackblur and record features',
      ['feedbackblur', 'record'].every(f => (info.features || []).includes(f)), JSON.stringify(info.features))
    eq('unknown path 404s', 404, (await fetch(url('/nope'))).status)
  }

  console.log('\nsession handshake')
  {
    let c = await hello(EP)
    eq('welcome carries proto, name and size',
      { type: 'welcome', proto: 1, name: NAME, display: SIZE },
      { type: c.welcome.type, proto: c.welcome.proto, name: c.welcome.name, display: c.welcome.display })
    check('welcome carries a session id', typeof c.welcome.session === 'string')
    check('welcome reports GL capabilities', typeof c.welcome.gl.maxTextureSize === 'number')
    check('welcome lists the feedback feature', (c.welcome.features || []).includes('feedback'), JSON.stringify(c.welcome.features))
    let info = await (await fetch(url('/info'))).json()
    eq('/info reports busy while a session is open', true, info.busy)
    c.close()
    await sleep(60)
  }
  {
    let c = await connect(EP)
    c.send({ type: 'hello', proto: 99 })
    eq('a proto mismatch is refused', { type: 'closed', reason: 'proto' }, await c.next())
  }
  {
    let c = await connect(EP)
    c.send({ type: 'prog', id: 'x', frag: '' })
    let m = await c.next()
    eq('a message before hello is a protocol error', 'protocol', m.kind)
  }

  console.log('\nassets')
  let c = await hello(EP)
  let lut2d, lut3d
  {
    lut2d = await sendAsset(c, 'lut', lutData(2, 96), 2, 96)
    let m = await c.next()
    eq('a multi-chunk lut is reassembled and acked', { type: 'assetok', id: lut2d }, m)

    lut3d = await sendAsset(c, 'lut', lutData(3, 16), 3, 16)
    eq('a 3d lut is accepted', 'assetok', (await c.next()).type)

    c.send({ type: 'have', ids: [lut2d, 'deadbeefdeadbeef'] })
    eq('have reports only what is missing', { type: 'have', missing: ['deadbeefdeadbeef'] }, await c.next())
  }
  {
    let data = lutData(1, 256)
    c.send({ type: 'asset', id: 'ffffffffffffffff', kind: 'lut', dims: 1, size: 256, bytes: data.length, chunks: 1 })
    c.sendBin(codec.encodeChunk(0, data))
    let m = await c.next()
    eq('a content hash mismatch is reported', 'asset', m.kind)
    check('the hash error names both hashes', /content hash is [0-9a-f]{16}, announce said ffffffffffffffff/.test(m.log), m.log)
  }
  {
    let data = lutData(2, 96)
    c.send({ type: 'asset', id: hash(data), kind: 'lut', dims: 2, size: 96, bytes: data.length, chunks: 3 })
    c.sendBin(codec.encodeChunk(0, data.subarray(0, codec.CHUNK_SIZE)))
    c.sendBin(codec.encodeChunk(2, data.subarray(codec.CHUNK_SIZE, codec.CHUNK_SIZE * 2)))
    let m = await c.next()
    eq('an out of order chunk is reported', 'asset', m.kind)
    check('the chunk error names the expected index', /expected 1, got 2/.test(m.log), m.log)
  }
  {
    let data = lutData(2, 32) // 4096 bytes, but announced as a size 96 lut
    c.send({ type: 'asset', id: hash(data), kind: 'lut', dims: 2, size: 96, bytes: data.length, chunks: 1 })
    c.sendBin(codec.encodeChunk(0, data))
    let m = await c.next()
    check('a lut whose byte count contradicts dims/size is rejected', m.kind === 'asset' && /needs 36864 bytes/.test(m.log), m.log)
  }
  {
    let data = Buffer.from('not really a png')
    c.send({ type: 'asset', id: hash(data), kind: 'movie', bytes: data.length, chunks: 1 })
    eq('an unknown asset kind is rejected', 'asset', (await c.next()).kind)
  }

  console.log('\nprograms')
  let good, texProg
  {
    good = progMsg(['u_vs0', 'u_vs1'])
    c.send(good)
    eq('a well formed program compiles', { type: 'progok', id: good.id }, await c.next())

    c.send(good)
    eq('re-sending a cached program is acked without recompiling', 'progok', (await c.next()).type)
  }
  {
    // A fresh source, so this exercises the check rather than the program cache
    let p = progMsg(['u_vs0', 'u_vs1', 'u_vs2'])
    p.uniforms = ['u_vs0'] // source declares three, the message claims one
    c.send(p)
    let m = await c.next()
    check('a uniform list that disagrees with the source is a compile error',
      m.kind === 'compile' && /does not match/.test(m.log), JSON.stringify(m))
  }
  {
    // Same source, different uniform list: the list is a pure function of the source, so this
    // means the host disagrees with itself
    let p = Object.assign({}, good, { uniforms: ['u_vs0'] })
    c.send(p)
    let m = await c.next()
    check('a cached program re-sent with a different uniform list is rejected',
      m.kind === 'compile' && /already sent with uniforms/.test(m.log), JSON.stringify(m))
    c.send(good)
    eq('and the original program is still usable', 'progok', (await c.next()).type)
  }
  {
    let p = progMsg(['u_vs0'])
    p.id = 'aaaaaaaaaaaaaaaa'
    c.send(p)
    let m = await c.next()
    check('a program id that is not the hash of its source is rejected',
      m.kind === 'compile' && /does not match the hash/.test(m.log), JSON.stringify(m))
  }
  {
    let frag = '#version 300 es\nvoid main() {}'
    c.send({ type: 'prog', id: hash(Buffer.from(frag, 'utf8')), frag: frag, uniforms: [], textures: [] })
    let m = await c.next()
    check('a shader missing fragColor/fragCoord is a compile error', m.kind === 'compile', JSON.stringify(m))
  }
  {
    // Two different luts of the same size generate byte identical GLSL — the lut contents are not
    // in the source, only its size. So textures bind to the layer, not to the program
    // (PROTOCOL.md §7.2), and a program that samples a texture compiles without naming one
    let p = progMsg([], ['sampler2D'])
    c.send(p)
    eq('a program that samples a texture compiles without naming an asset', 'progok', (await c.next()).type)
    texProg = p
  }

  console.log('\nlayers and frames')
  {
    c.send({ type: 'layer', id: 0, prog: texProg.id, textures: [{ unit: 0, sampler: 'sampler2D', asset: 'cafecafecafecafe' }] })
    let m = await c.next()
    check('a layer binding an uncached asset is an asset error',
      m.kind === 'asset' && /not in the cache/.test(m.log), JSON.stringify(m))

    c.send({ type: 'layer', id: 0, prog: texProg.id, textures: [{ unit: 0, sampler: 'sampler2D', asset: lut2d }] })
    c.send({ type: 'have', ids: [] })
    eq('a layer binding a cached asset is accepted', 'have', (await c.next()).type)
    eq('and the layer records its texture', lut2d, main.display.layer.textures[0].asset)

    // The same program with a different lut bound: this is the case that content addressing on
    // the source alone cannot express, and is why textures live on the layer
    c.send({ type: 'layer', id: 0, prog: texProg.id, textures: [{ unit: 0, sampler: 'sampler2D', asset: lut3d }] })
    c.send({ type: 'have', ids: [] })
    await c.next()
    eq('the same program can be rebound with a different texture', lut3d, main.display.layer.textures[0].asset)

    // pxprev: the layer's own previous frame, held by the display, so the entry names no asset
    c.send({ type: 'layer', id: 0, prog: texProg.id, textures: [{ unit: 0, sampler: 'sampler2D', feedback: true }] })
    c.send({ type: 'have', ids: [] })
    eq('a layer binding a feedback texture is accepted', 'have', (await c.next()).type)
    eq('and the layer records it as feedback', true, main.display.layer.textures[0].feedback)

    let twoTex = progMsg([], ['sampler2D', 'sampler2D'])
    c.send(twoTex)
    await c.next()
    c.send({ type: 'layer', id: 0, prog: twoTex.id, textures: [
      { unit: 0, sampler: 'sampler2D', feedback: true }, { unit: 1, sampler: 'sampler2D', feedback: true }] })
    let mf = await c.next()
    check('two feedback textures on one layer is a protocol error',
      mf.kind === 'protocol' && /one feedback/.test(mf.log), JSON.stringify(mf))
    await c.next() // the close
    c = await hello(EP, { takeover: true })

    // pxprev{blur:}: a blur pyramid of the same history, alongside the plain feedback entry
    c.send(twoTex)
    await c.next()
    c.send({ type: 'layer', id: 0, prog: twoTex.id, textures: [
      { unit: 0, sampler: 'sampler2D', feedback: true }, { unit: 1, sampler: 'sampler2D', feedback: 'pyramid' }] })
    c.send({ type: 'have', ids: [] })
    eq('a layer binding feedback and its pyramid is accepted', 'have', (await c.next()).type)
    eq('and the layer records the pyramid', 'pyramid', main.display.layer.textures[1].feedback)
    c.send({ type: 'layer', id: 0, prog: twoTex.id, textures: [
      { unit: 0, sampler: 'sampler2D', asset: lut2d }, { unit: 1, sampler: 'sampler2D', feedback: 'pyramid' }] })
    let mp = await c.next()
    check('a pyramid with no feedback texture is a protocol error',
      mp.kind === 'protocol' && /pyramid needs a feedback/.test(mp.log), JSON.stringify(mp))
    await c.next() // the close
    c = await hello(EP, { takeover: true })
    let threeTex = progMsg([], ['sampler2D', 'sampler2D', 'sampler2D'])
    c.send(threeTex)
    await c.next()
    c.send({ type: 'layer', id: 0, prog: threeTex.id, textures: [{ unit: 0, sampler: 'sampler2D', feedback: true },
      { unit: 1, sampler: 'sampler2D', feedback: 'pyramid' }, { unit: 2, sampler: 'sampler2D', feedback: 'pyramid' }] })
    let mp2 = await c.next()
    check('two pyramids on one layer is a protocol error',
      mp2.kind === 'protocol' && /one feedback pyramid/.test(mp2.log), JSON.stringify(mp2))
    await c.next() // the close
    c = await hello(EP, { takeover: true })

    let tex3 = progMsg([], ['sampler3D'])
    c.send(tex3)
    await c.next()
    c.send({ type: 'layer', id: 0, prog: tex3.id, textures: [{ unit: 0, sampler: 'sampler3D', feedback: true }] })
    let m3 = await c.next()
    check('a sampler3D feedback texture is a protocol error',
      m3.kind === 'protocol' && /sampler2D/.test(m3.log), JSON.stringify(m3))
    await c.next() // the close
    c = await hello(EP, { takeover: true })

    c.send({ type: 'layer', id: 0, prog: texProg.id, textures: [] })
    let m2 = await c.next()
    check('a layer whose texture count contradicts the shader is a protocol error',
      m2.kind === 'protocol' && /declares 1 texture/.test(m2.log), JSON.stringify(m2))
    await c.next() // the close
    c = await hello(EP, { takeover: true })

    c.send(good)
    await c.next()
    c.send({ type: 'layer', id: 0, prog: good.id })
    let before = main.display.stats.rendered
    for (let i = 1; i <= 5; i++) {
      c.sendBin(codec.encodeFrame({ seq: i, dim: 1, beat: i / 4, hostTime: i / 60, layers: [{ id: 0, uniforms: [[i, 0, 0, 1], [0, 1, 0, 1]] }] }))
      await sleep(20)
    }
    check('frames with a bound layer are rendered', main.display.stats.rendered > before,
      `rendered went ${before} -> ${main.display.stats.rendered}`)
    eq('the display tracks the latest sequence number', 5, main.display.lastSeq)
  }
  {
    let before = { rendered: main.display.stats.rendered, dropped: main.display.stats.dropped }
    // Three packets in one burst
    c.sendBin(codec.encodeFrame({ seq: 10, layers: [{ id: 0, uniforms: [[1, 0, 0, 1], [0, 0, 0, 1]] }] }))
    c.sendBin(codec.encodeFrame({ seq: 11, layers: [{ id: 0, uniforms: [[2, 0, 0, 1], [0, 0, 0, 1]] }] }))
    c.sendBin(codec.encodeFrame({ seq: 12, layers: [{ id: 0, uniforms: [[3, 0, 0, 1], [0, 0, 0, 1]] }] }))
    await sleep(120)
    if (REMOTE) {
      // A real display renders on arrival rather than on a fixed tick, so at a 60Hz host rate it
      // legitimately drops nothing — §12.1 only requires that a frame superseded BEFORE it was
      // drawn is discarded rather than queued. The invariant that holds either way, and the one
      // that actually matters, is that every accepted packet is accounted for: drawn or dropped,
      // never silently queued and never lost.
      let drew = main.display.stats.rendered - before.rendered
      let lost = main.display.stats.dropped - before.dropped
      check('every frame packet is either drawn or counted as dropped, never queued',
        drew + lost === 3, `drew ${drew}, dropped ${lost}, sent 3`)
    } else {
      // Three packets inside one 60Hz tick: the older two must be discarded, not queued
      check('superseded frames are dropped rather than queued',
        main.display.stats.dropped >= before.dropped + 2,
        `dropped went ${before.dropped} -> ${main.display.stats.dropped}`)
    }
  }
  {
    let stale = main.display.stats.stale
    c.sendBin(codec.encodeFrame({ seq: 3, layers: [{ id: 0, uniforms: [[1, 0, 0, 1], [0, 0, 0, 1]] }] }))
    await sleep(30)
    check('a frame older than the last one seen is discarded', main.display.stats.stale === stale + 1)
  }
  {
    c.sendBin(codec.encodeFrame({ seq: 20, dim: 0.25, layers: [] }))
    await sleep(30)
    eq('an empty frame is legal and still carries the dimmer', 0.25, Math.round(main.display.dim * 100) / 100)
    c.send({ type: 'dim', v: 0.75 })
    await sleep(30)
    eq('the dim message sets the dimmer when no frames are flowing', 0.75, main.display.dim)
    c.sendBin(codec.encodeFrame({ seq: 21, dim: 5, layers: [] }))
    await sleep(30)
    eq('the dimmer is clamped', 1, main.display.dim)
  }
  {
    // An empty frame is not a redraw. limut streams layerCount 0 at 60Hz whenever nothing is
    // bound (host/hub75.js, keeping dim/beat/hostTime live), so a display that redraws for one
    // does double the work for no picture. A layer is still bound here, which switches the idle
    // pattern's free-run clock off and makes `rendered` attributable to these packets alone.
    // Sequence numbers must stay ahead of every frame sent above, or these are discarded as stale.
    c.sendBin(codec.encodeFrame({ seq: 30, dim: 1, layers: [] }))
    await sleep(40)
    let before = main.display.stats.rendered
    for (let i = 31; i <= 33; i++) {
      c.sendBin(codec.encodeFrame({ seq: i, dim: 1, beat: i / 4, hostTime: i / 60, layers: [] }))
      await sleep(20)
    }
    eq('a frame carrying no layer does not redraw', before, main.display.stats.rendered)
    // ...but the dimmer in one still applies, because it changes what the panels show
    c.sendBin(codec.encodeFrame({ seq: 34, dim: 0.5, beat: 9, hostTime: 0.6, layers: [] }))
    await sleep(60)
    eq('the dimmer in an empty frame still applies', 0.5, main.display.dim)
    check('an empty frame that changes the dimmer does redraw',
      main.display.stats.rendered > before,
      `rendered went ${before} -> ${main.display.stats.rendered}`)
    c.send({ type: 'dim', v: 1 })
    await sleep(30)
  }
  {
    // §7.2: a frame's values are positional slots of whichever program was bound when it arrived,
    // so a rebind must not redraw from the frame the previous program left behind. Against the new
    // program the surplus uniforms of a longer one read as zero and the shared ones carry someone
    // else's meaning - a garbage frame, and one the panels then hold, because just after a rebind
    // is when a display is least likely to draw again soon. On the wall that was a white flash on
    // every live-coded shader edit, held for a second or two, and it came from a `needsRedraw` set
    // unconditionally on the swap (2026-09-09).
    //
    // The frame is deliberately allowed to be DRAWN first: that draw is legitimate, it fits the
    // program bound at the time. What must not happen is the display drawing it a second time,
    // against a program it does not fit. Sending the two back to back instead would race - a
    // display that draws on arrival may legitimately have drawn it before the layer lands, and
    // then the two behaviours are indistinguishable from a frame count.
    let alt = progMsg(['u_vs0']) // one uniform, where the bound program declares two
    c.send(alt)
    await c.next()
    let before = main.display.stats.rendered
    c.sendBin(codec.encodeFrame({ seq: 40, dim: 1, layers: [{ id: 0, uniforms: [[1, 0, 0, 1], [0, 1, 0, 1]] }] }))
    await sleep(120)
    let drawn = main.display.stats.rendered
    check('a frame fitting the bound program is drawn', drawn > before, `rendered went ${before} -> ${drawn}`)
    c.send({ type: 'layer', id: 0, prog: alt.id })
    await sleep(120)
    eq('a rebind does not redraw from the frame the previous program left behind',
      drawn, main.display.stats.rendered)
    c.sendBin(codec.encodeFrame({ seq: 41, dim: 1, layers: [{ id: 0, uniforms: [[1, 1, 1, 1]] }] }))
    await sleep(120)
    check('and the next frame that does fit draws normally',
      main.display.stats.rendered > drawn,
      `rendered went ${drawn} -> ${main.display.stats.rendered}`)
    // Put the two-uniform program back, so the checks after this one bind what they expect
    c.send({ type: 'layer', id: 0, prog: good.id })
    await sleep(40)
  }
  {
    c.send({ type: 'test', pattern: 'bars' })
    await sleep(20)
    eq('a test pattern can be selected', 'bars', main.display.testPattern)
    c.send({ type: 'test', pattern: 'off' })
    await sleep(20)
    eq('and turned off', 'off', main.display.testPattern)
  }
  {
    c.send({ type: 'somethingFromTheFuture', wat: 1 })
    c.send({ type: 'have', ids: [] })
    eq('an unknown message type is ignored rather than fatal', 'have', (await c.next()).type)
  }

  console.log('\ndisagreement between the two ends is fatal, not silent')
  {
    let c2 = await hello(EP, { takeover: true })
    await c.next() // c gets its closed:takeover
    c2.send({ type: 'layer', id: 0, prog: 'beefbeefbeefbeef' })
    let m = await c2.next()
    check('a layer naming an unsent program is a protocol error',
      m.kind === 'protocol' && /never sent/.test(m.log), JSON.stringify(m))
    eq('and closes the session', '(closed)', (await c2.next()).type)
  }
  {
    let c3 = await hello(EP, { takeover: true })
    c3.send(good)
    await c3.next()
    c3.send({ type: 'layer', id: 0, prog: good.id })
    c3.sendBin(codec.encodeFrame({ seq: 100, layers: [{ id: 0, uniforms: [[1, 1, 1, 1]] }] })) // 1, not 2
    let m = await c3.next()
    check('a frame whose uniform count contradicts the bound program is a protocol error',
      m.kind === 'protocol' && /declares 2/.test(m.log), JSON.stringify(m))
    eq('and closes the session', '(closed)', (await c3.next()).type)
  }
  {
    let c4 = await hello(EP, { takeover: true })
    c4.send({ type: 'layer', id: 1, prog: good.id })
    let m = await c4.next()
    check('a layer id other than 0 is refused in proto 1', m.kind === 'protocol', JSON.stringify(m))
    await c4.next()
  }

  console.log('\nsessions')
  {
    let a = await hello(EP, { takeover: true })
    let b = await connect(EP)
    b.send({ type: 'hello', proto: 1, takeover: false })
    eq('a second client without takeover is refused', { type: 'closed', reason: 'busy' }, await b.next())
    let stillThere = await (async () => { a.send({ type: 'have', ids: [] }); return (await a.next()).type })()
    eq('and the holder keeps its session', 'have', stillThere)

    let d2 = await hello(EP, { takeover: true })
    eq('a client with takeover displaces the holder', { type: 'closed', reason: 'takeover' }, await a.next())
    // Caches are content addressed, so they survive the session change: this is what makes a
    // browser reload cheap rather than a full re-upload
    d2.send({ type: 'have', ids: [lut2d, lut3d, good.id] })
    eq('caches survive the session change', { type: 'have', missing: [] }, await d2.next())
    d2.send({ type: 'bye' })
    eq('bye is acknowledged', { type: 'closed', reason: 'bye' }, await d2.next())
  }

  console.log('\ncompile failures are permanent')
  if (REMOTE) {
    // No --fail-compile knob on a real display, and none needed: a shader that fails the checks
    // for real is a better test than an injected failure. What matters either way is that the
    // failure is permanent for that id (PROTOCOL.md §7.1) — the display must not recompile it.
    let e = await hello(EP, { takeover: true })
    let frag = '#version 300 es\nin vec2 fragCoord;\nvoid main() { }'
    let p = { type: 'prog', id: hash(Buffer.from(frag, 'utf8')), frag: frag, uniforms: [] }
    e.send(p)
    let m = await e.next()
    check('a shader that fails to compile comes back as a compile error with a log',
      m.kind === 'compile' && m.id === p.id && typeof m.log === 'string' && m.log.length > 0,
      JSON.stringify(m))
    e.send(p)
    let m2 = await e.next()
    check('a failed program stays failed rather than being recompiled', m2.kind === 'compile',
      JSON.stringify(m2))
    e.send({ type: 'layer', id: 0, prog: p.id })
    let m3 = await e.next()
    check('and a layer naming it reports the same failure rather than binding',
      m3.kind === 'compile' && m3.id === p.id, JSON.stringify(m3))
    e.close()
    await sleep(60)
  } else {
    let alt = start({ port: 7592, name: 'mock-b', w: 64, h: 32, drop: 0, verbose: false, failCompile: 'fragCoord' })
    await sleep(50)
    let e = await hello(7592)
    let p = progMsg(['u_vs0'])
    e.send(p)
    let m = await e.next()
    check('the injected failure comes back as a compile error with a log',
      m.kind === 'compile' && m.id === p.id && /injected failure/.test(m.log), JSON.stringify(m))
    e.send(p)
    let m2 = await e.next()
    check('a failed program stays failed rather than being recompiled', m2.kind === 'compile')
    e.close()
    alt.stop()
  }

  console.log('\ncompiling in the background')
  if (SLOW === 0) {
    console.log('  SKIP  needs a display started with --slow-compile MS, and the same flag here')
  } else {
    let alt = REMOTE ? null : start({ port: 7593, name: 'mock-c', w: 64, h: 32, drop: 0, verbose: false, failCompile: null, slowCompile: SLOW })
    let ep = REMOTE || 7593
    await sleep(50)
    // Unique per run: a real display's program cache outlives this process
    let nonce = Date.now()
    let prog = (tag, names) => {
      let frag = fragFor(names || ['u_vs0']) + `\n// ${tag} ${nonce}`
      return { type: 'prog', id: hash(Buffer.from(frag, 'utf8')), frag: frag, uniforms: names || ['u_vs0'] }
    }
    let rendered = async () => REMOTE ? (await (await fetch(url('/debug'))).json()).stats.rendered : alt.display.stats.rendered
    let missing = async (c, ids) => { c.send({ type: 'have', ids: ids }); return (await c.next()).missing }
    let [a, b, c1, d1, e1] = [prog('a'), prog('b', ['u_vs0', 'u_vs1']), prog('c'), prog('d'), prog('e')]

    let c = await hello(ep, { takeover: true })
    c.send(a)
    eq('a slow compile is acknowledged in the end', { type: 'progok', id: a.id }, await c.next(SLOW * 4 + 2000))
    c.send({ type: 'layer', id: 0, prog: a.id, textures: [] })

    let before = await rendered()
    let t0 = Date.now()
    c.send(b)
    eq('a program still compiling is reported missing', [b.id], await missing(c, [a.id, b.id]))
    for (let i = 0; i < 5; i++) {
      c.sendBin(codec.encodeFrame({ seq: i + 1, layers: [{ id: 0, uniforms: [[i, 0, 0, 1]] }] }))
      await sleep(SLOW / 20)
    }
    let after = await rendered()
    check('the old visual is still drawn during the compile', after - before >= 3 && Date.now() - t0 < SLOW,
      `rendered ${after - before} in ${Date.now() - t0}ms of a ${SLOW}ms compile`)
    c.send(b) // what the host does on being told it is missing
    eq('sending it again is acknowledged when it is done', { type: 'progok', id: b.id }, await c.next(SLOW * 4 + 2000))
    check('having compiled once, not twice', Date.now() - t0 < SLOW * 1.8, `${Date.now() - t0}ms`)
    eq('and it is held from then on', [], await missing(c, [b.id]))

    // c1 goes to the helper, d1 waits, e1 replaces d1
    c.send(c1); c.send(d1); c.send(e1)
    eq('the running compile finishes', { type: 'progok', id: c1.id }, await c.next(SLOW * 4 + 2000))
    eq('then the newest, skipping the one it superseded', { type: 'progok', id: e1.id }, await c.next(SLOW * 4 + 2000))
    eq('which is forgotten rather than failed', [d1.id], await missing(c, [c1.id, d1.id, e1.id]))

    // A reconnect mid compile: the new session is the one that gets the ack
    c.send(d1)
    await sleep(SLOW / 10)
    let r = await hello(ep, { takeover: true })
    eq('a new session is told it is missing', [d1.id], await missing(r, [d1.id]))
    r.send(d1)
    eq('and gets the acknowledgement', { type: 'progok', id: d1.id }, await r.next(SLOW * 4 + 2000))

    let f = prog('f')
    r.send(f)
    r.send({ type: 'layer', id: 0, prog: f.id, textures: [] })
    let m = await r.next()
    check('a layer sent before the acknowledgement is a protocol error, not a compile failure',
      m.kind === 'protocol' && /still compiling/.test(m.log), JSON.stringify(m))
    r.close()
    await sleep(SLOW * 2)
    if (alt) { alt.stop() }
  }

  console.log('\ncodec')
  {
    let f = { seq: 4294967295, dim: 0.5, beat: 12.25, hostTime: 1234.5, layers: [{ id: 0, uniforms: [[1, 2, 3, 4], [5, 6, 7, 8]] }] }
    let bytes = codec.encodeFrame(f)
    eq('a one layer two uniform frame is 60 bytes', 60, bytes.length)
    let back = codec.decodeFrame(bytes)
    eq('seq survives the u32 boundary', 4294967295, back.seq)
    eq('beat and hostTime round trip', [12.25, 1234.5], [back.beat, back.hostTime])
    eq('uniform values round trip in order', [1, 2, 3, 4, 5, 6, 7, 8], Array.from(back.layers[0].values))
    eq('an empty frame is the 24 byte header alone', 24, codec.encodeFrame({ seq: 1, layers: [] }).length)
    let truncated = bytes.subarray(0, bytes.length - 4)
    let threw = false
    try { codec.decodeFrame(truncated) } catch (e) { threw = true }
    check('a truncated frame is rejected rather than read past the end', threw)
    let trailing = new Uint8Array(bytes.length + 1)
    trailing.set(bytes)
    threw = false
    try { codec.decodeFrame(trailing) } catch (e) { threw = true }
    check('trailing bytes are rejected', threw)
  }

  main.stop()
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

run().catch(e => { console.error('\n🔴 selftest crashed:', e && e.stack || e); process.exit(1) })
