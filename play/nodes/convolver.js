'use strict'
define(function(require) {
  let {addNodeFunction,positionalParamKey} = require('play/nodes/node-var')
  let system = require('play/system');
  let {evalMainParamEvent} = require('play/eval-audio-params')
  let {evalParamFrame} = require('player/eval-param')
  let {mulberry32,generateIR,memo} = require('play/ir-gen')

  let evalArg = (arg, v, e,b) => {
    if (arg.modifiers === undefined) { arg.modifiers = {} }
    arg.modifiers.value = v
    return evalParamFrame(arg,e,b, {doNotMemoise:true}) // It will memoise the same result across all x if allowed to
  }

  let envelope = (evalAt, step, size) => {
    let from = 0, to = Math.min(step, size)
    let pre = evalAt(0), post = evalAt(to/size)
    return (i) => {
      while (i >= to && to < size) {
        from = to; pre = post
        to = Math.min(to + step, size)
        post = evalAt(to/size)
      }
      let lerp = (i - from) / (to - from)
      return (1-lerp)*pre + lerp*post
    }
  }

  let convolver = (args,e,b) => {
    let node = system.audio.createConvolver()
    var rate = system.audio.sampleRate
    let length = evalMainParamEvent(args, 'length', 1, 's', e)
    var size = rate * length

    var channels = 1
    if (args.l !== undefined || args.r !== undefined) { channels = 2 }
    if (args.env && (args.env.l !== undefined || args.env.r !== undefined)) { channels = 2 }
    var buffer = system.audio.createBuffer(channels, size, rate)
 
    let argL = args.l || args.value || args.r
    let envLArg = args.env && (args.env.l || args.env.value || args.env || args.env.r)
    let step = args.env && args.env.step || 1000
    let envL = envLArg === undefined ? () => 1 : envelope(x => evalArg(envLArg, x, e,b), step, size)

    let argR = args.r || args.value || args.l
    let envRArg = args.env && (args.env.r || args.env.value || args.env || args.env.l)
    let envR = envRArg === undefined ? () => 1 : envelope(x => evalArg(envRArg, x, e,b), step, size)

    let random = mulberry32(1) // Same random seed every time, so the reverb tail is consistent every time
    for (var i = 0; i < size; i++) {
      let signal = argL !== undefined ? evalArg(argL, i/size, e,b) : (random() * 2 - 1)
      let env = envL(i)
      buffer.getChannelData(0)[i] = signal * env
      if (channels === 2) {
        let signal = argR !== undefined ? evalArg(argR, i/size, e,b) : (random() * 2 - 1)
        let env = envR(i)
        buffer.getChannelData(1)[i] = signal * env
      }
    }
 
    node.buffer = buffer
    return node
  }
  addNodeFunction('convolver', convolver)

  let space = (args,e,b) => {
    let rate = system.audio.sampleRate
    let p = {
      rate: rate,
      length: evalMainParamEvent(args, positionalParamKey(args, 'length'), 1, 's', e),
      hf: evalMainParamEvent(args, 'hf', 0.4, undefined, e),
      predelay: evalMainParamEvent(args, 'predelay', 0, 's', e),
      size: evalMainParamEvent(args, 'size', 0.5, undefined, e),
      er: evalMainParamEvent(args, 'er', 0.5, undefined, e),
      build: evalMainParamEvent(args, 'build', 0.05, 's', e),
      width: evalMainParamEvent(args, 'width', 1, undefined, e),
      seed: 1,
    }
    p.length = Math.min(Math.max(p.length, 0.01), 20)
    p.hf = Math.max(p.hf, 0.02)
    let buffer = memo(JSON.stringify(p), () => {
      let [l, r] = generateIR(p)
      let buf = system.audio.createBuffer(2, l.length, rate)
      buf.getChannelData(0).set(l)
      buf.getChannelData(1).set(r)
      return buf
    })
    let node = system.audio.createConvolver()
    node.buffer = buffer
    return node
  }
  addNodeFunction('space', space)

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual) => {
      let x = JSON.stringify(expected)
      let a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }
    let env

    env = envelope(x => x, 4, 10)
    assert([0,0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9], [0,1,2,3,4,5,6,7,8,9].map(i => Math.round(env(i)*100)/100))

    env = envelope(x => x<0.8 ? 1 : 0, 4, 12)
    assert([1,1,1,1,1,1,1,1,1,0.75,0.5,0.25], [0,1,2,3,4,5,6,7,8,9,10,11].map(env))

    console.log('Convolver tests complete')
  }
})
