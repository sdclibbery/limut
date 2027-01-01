'use strict'
define((require) => {
  let sprite = require('draw/sprite').create
  let shadertoy = require('draw/shadertoy')
  let image = require('draw/image')
  let webcam = require('draw/webcam')
  let visualsynth = require('draw/visualsynth')
  let dmx = require('draw/dmx')
  let scope = require('draw/scope')
  let scopefft = require('draw/scopefft')
  let buffer = require('draw/buffer')
  let bus = require('play/synth/bus')
  let play = require('play/synth/play')
  let io808 = require('play/synth/io808')
  let sample = require('play/synth/sample')
  let piano = require('play/synth/piano')
  let guitar = require('play/synth/guitar')
  let choir = require('play/synth/choir')
  let vocalist = require('play/synth/vocalist')
  let noise = require('play/synth/noise')
  let pwm = require('play/synth/pwm')
  let superosc = require('play/synth/superosc')
  let fm = require('play/synth/fm')
  let external = require('play/synth/external')
  let wave = require('play/synth/wave')
  let multiwave = require('play/synth/multiwave')
  let pitchedPerc = require('play/synth/pitchedperc')
  let impulse = require('play/synth/impulse')
  let audiosynth = require('play/synth/audiosynth')
  let tts = require('play/synth/tts')
  let parseExpression = require('expression/parse-expression')

  let white = {r:1,g:1,b:1,a:1}
  let black = {r:0,g:0,b:0,a:1}
  let offWhite = {r:0.9,g:0.9,b:0.9,a:1}
  let offBlack = {r:0.1,g:0.1,b:0.1,a:1}
  let transWhite = {r:1,g:1,b:1,a:0}
  let transBlack = {r:0,g:0,b:0,a:0}
  let warm = {r:1.0,g:0.8,b:0.6,a:1}
  let nullPlayer = { play: () => {}, stopped: true }
  let playerTypes = {
    test: { play: (e) => { e.endTime = e._time + e.dur; return {} }, baseParams:{ amp:1, vel:3/4 } },
    // stop
    none: nullPlayer,
    stop: nullPlayer,
    '!': nullPlayer,
      // visual
    scope: { play: sprite(scope), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:transWhite }, _type:'visual' },
    scopefft: { play: sprite(scopefft), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:transWhite }, _type:'visual' },
    meter: { play: sprite('meter'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:{r:0.9,g:0.0,b:0.9,a:1}, back:offBlack }, _type:'visual' },
    readout: { play: sprite('readout'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:offWhite, back:offBlack, additive:1 }, _type:'visual' },
    webcam: { play: sprite(webcam), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    shadertoy: { play: sprite(shadertoy), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    visualsynth: { play: sprite(visualsynth), destroy: visualsynth.releasePlayer, baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    image: { play: sprite(image), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:transWhite }, _type:'visual' },
    buffer: { play: sprite(buffer), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:transWhite, rez:0.5 }, _type:'visual' },
    text: { play: sprite(image), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:transBlack }, _type:'visual' },
    clouds: { play: sprite('clouds'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    kal: { play: sprite('kaleidoscope'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    swirl: { play: sprite('swirl'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:white }, _type:'visual' },
    lines: { play: sprite('lines'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:{r:0.2,g:0.25,b:0.9,a:1}, back:black }, _type:'visual' },
    blob: { play: sprite('blob'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:{r:0.8,g:0.8,b:0.8,a:1}, back:transBlack }, _type:'visual' },
    streetlight: { play: sprite('streetlight'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:black }, _type:'visual' },
    grid: { play: sprite('grid'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:{r:1.0,g:0.2,b:0.1,a:1}, back:transBlack }, _type:'visual' },
    glow: { play: sprite('glow'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:warm, back:{r:0.5,g:0.4,b:0.3,a:0}, additive:1, fade:1 }, _type:'visual' },
    stars: { play: sprite('stars'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:warm, back:{r:0.3,g:0.2,b:0.1,a:0}, additive:1, fade:1 }, _type:'visual' },
    bits: { play: sprite('bits'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:offBlack }, _type:'visual' },
    xor: { play: sprite('xor'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:offBlack, additive:1 }, _type:'visual' },
    gradient: { play: sprite('gradient'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:offBlack }, _type:'visual' },
    blank: { play: sprite('blank'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:transBlack, back:{r:0.0,g:0.0,b:0.0,a:6/256} }, _type:'visual' },
    lights: { play: sprite('lights'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:{r:0.5,g:0.4,b:0.3,a:0}, additive:1 }, _type:'visual' },
    julia: { play: sprite('julia'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:offWhite, back:offBlack }, _type:'visual' },
    bars: { play: sprite('bars'), baseParams:{ amp:1, delay:0, rate:1, zoom:1, fore:white, back:black, additive:1 }, _type:'visual' },
    dmx: { play: dmx, baseParams:{ amp:1, delay:0 }, _type:'dmx' },
    // audio
    bus: { create: bus, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel') }, _type:'audio' },
    drums: { play: play, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, dur:1/2 }, _type:'audio' },
    io808: { play: io808, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, dur:1/4 }, _type:'audio' },
    play: { play: play, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, dur:1/2, rate:1 }, _type:'audio' },
    pitchedperc: { play: pitchedPerc, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, dur:1/2, sus:1/3,
        click:{ value:1, dur:0.2, cutoff:1500, q:5 },
        hit:{ value:1, sample:'^', index:1, rate:1.5, cutoff:250, q:1 },
        body:{ value:1, freq:55, boost:150, curve:3, wave:'sine', cutoff:2, q:10 },
        rattle:{ value:1, rate:1, freq:55, boost:205, curve:8, q:18 }
      }, _type:'audio' },
    impulse: { play: impulse, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0 }, _type:'audio' },
    external: { play: external, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0 }, _type:'audio' },
    noise: { play: noise, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0 }, _type:'audio' },
    sample: { play: sample, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    speak: { play: tts, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4, text:'hello' }, _type:'audio' },
    piano: { play: piano, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    guitar: { play: guitar, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:3 }, _type:'audio' },
    choir: { play: choir, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4, att:1/16, rel:1/2, vowel:'ah' }, _type:'audio' },
    vocalist: { play: vocalist, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4, att:1/16, rel:1/4, vowel:'ah', vib:parseExpression('{5.2hz,delay:1/2,depth:0.3}') }, _type:'audio' },
    pwm: { play: pwm, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4, pwm:0.5 }, _type:'audio' },
    superosc: { play: superosc, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    wave: { play: wave, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    fm: { play: fm, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    multiwave: { play: multiwave, baseParams:{ vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4 }, _type:'audio' },
    audiosynth: { play: audiosynth, baseParams:{
      vel:3/4, press:0, amp:parseExpression('this.vel'), delay:0, oct:4,
      freq:parseExpression('eventpitch'),
    }, _type:'audio' },
  }

  let consoleOut = require('console')
  let sampleFolders
  let loadSampleFolders = (cb) => {
    if (sampleFolders) { cb(sampleFolders); return }
    let request = new XMLHttpRequest()
    request.open('GET', 'sample/index.json', true)
    request.onload = () => {
      try { sampleFolders = JSON.parse(request.responseText) } catch (e) { sampleFolders = {} }
      cb(sampleFolders)
    }
    request.onerror = () => cb({})
    request.send()
  }
  let listLines = (types, folders, query) => {
    let q = (query || '').toLowerCase()
    let lines = []
    let filtered = Object.keys(types).filter(name => !q || name.includes(q) || (types[name]._type && types[name]._type.includes(q)))
    let groups = [...new Set(filtered.map(name => types[name]._type))].sort()
    groups.forEach((group) => {
      lines.push('[' + group + '] ' + filtered.filter(name => types[name]._type === group).sort().join(', '))
    })
    let names = Object.keys(folders)
    if (!q) {
      if (names.length > 0) { lines.push('[samples] ' + names.join(', ')) }
      return lines
    }
    names.forEach(folder => {
      let files = folder.toLowerCase().includes(q) ? folders[folder] : folders[folder].filter(f => f.toLowerCase().includes(q))
      if (files.length > 0) { lines.push('[sample/' + folder + '] ' + files.join(', ')) }
    })
    return lines
  }
  consoleOut.addCommand('list', (args) => {
    loadSampleFolders((folders) => {
      let lines = listLines(playerTypes, folders, args[0])
      if (lines.length === 0) { consoleOut(`Nothing matches '${args[0]}'`) }
      lines.forEach(l => consoleOut(l))
    })
  })

  if ((new URLSearchParams(window.location.search)).get('test') !== null) {
    let assert = (expected, actual) => {
      let x = JSON.stringify(expected), a = JSON.stringify(actual)
      if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
    }
    let types = {
      wave: { _type:'audio' }, play: { _type:'audio' }, swirl: { _type:'visual' },
      h909: { _type:'audio drums' }, bd909: { _type:'audio drums' }, lead: { _type:'audio synths' },
    }
    let folders = { '909': ['hh.wav', 'limut909bd.wav'], wt64: ['SUPERSAW.WAV', 'SINE.WAV'] }
    assert(['[audio] play, wave', '[audio drums] bd909, h909', '[audio synths] lead', '[visual] swirl', '[samples] 909, wt64'], listLines(types, folders))
    assert(['[audio drums] h909'], listLines(types, folders, 'h909'))
    assert(['[audio drums] bd909, h909', '[sample/909] hh.wav, limut909bd.wav'], listLines(types, folders, '909'))
    assert(['[audio drums] bd909, h909'], listLines(types, folders, 'drums'))
    assert(['[sample/wt64] SUPERSAW.WAV, SINE.WAV'], listLines(types, folders, 'wt64'))
    assert(['[sample/wt64] SUPERSAW.WAV'], listLines(types, folders, 'saw'))
    assert(['[audio drums] h909'], listLines(types, folders, 'H909'))
    assert([], listLines(types, folders, 'zzz'))
    console.log('Player types tests complete')
  }

  return playerTypes
})
