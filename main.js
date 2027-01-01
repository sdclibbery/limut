'use strict'
define(function(require) {
  require('polyfills')
  require('play/nodes/nodes')
  require('expression/let-node') // Registers `let`, which works in both audio and visual chains
  require('functions/time')
  require('functions/rand')
  require('functions/aggregators')
  require('functions/maths')
  require('functions/chord')
  require('functions/sliders')
  require('functions/midi-knob')
  require('functions/avw2')
  require('functions/gamepad')
  var gamepad = require('player/gamepad')
  require('functions/debug')
  let dmx = require('draw/dmx-system')
  require('predefined-var-defs')
  let vars = require('vars')
  let mainVars = require('main-vars')
  let predefinedVars = require('predefined-vars')
  let system = require('play/system')
  let drawSystem = require('draw/system')
  let hub75 = require('draw/hub75/host/hub75')
  let metronome = require('metronome')
  let players = require('player/players')
  let sections = require('section/sections')
  let sectionButtons = require('section/section-buttons')
  let consoleOut = require('console')
  let stallWatch = require('stall-watch').watch
  require('man')
  require('play/bench')
  let collaboration = require('collaboration')
  let keyboard = require('player/keyboard')
  let editor = require('editor-codemirror')
  let {parseCode,rerunForSectionChange} = require('update-code')
  let {clearCallTree} = require('player/callstack')

  // Load presets
  let loadPresetCollection = (name) => {
    fetch(`preset/${name}.limut`)
    .then(response => response.text())
    .then((data) => {
      console.log(`Loaded ${name} presets`)
      parseCode(data)
    })
  }
  predefinedVars.apply(vars.all()) // apply predefined vars so they're available during preset parsing
  loadPresetCollection('percussion')
  loadPresetCollection('synth')

  // accordions
  window.toggleAccordion = (id) => {
    let closed = document.getElementById(id).classList.toggle('closed')
    let heading = document.getElementById(id).previousElementSibling
    heading.classList.toggle('opened', !closed)
    heading.setAttribute('aria-expanded', !closed)
  }
  document.querySelectorAll('.accordion').forEach(heading => {
    heading.tabIndex = 0
    heading.setAttribute('role', 'button')
    heading.setAttribute('aria-expanded', heading.classList.contains('opened'))
    heading.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') { return }
      if (event.ctrlKey || event.metaKey || event.altKey) { return }
      event.preventDefault() // Space would scroll the page
      heading.click()
    })
  })

  // Toolbar goes solid once the header has scrolled away and the page is passing underneath it
  let toolbar = document.querySelector('.toolbar')
  new IntersectionObserver(([entry]) => toolbar.classList.toggle('stuck', !entry.isIntersecting))
    .observe(document.querySelector('.header'))

  // Run state
  let goButton = document.getElementById('go-button')
  editor.onRunStateChange((running) => goButton.classList.toggle('running', running))

  // Main amp UI
  let mainAmpInput = document.getElementById('main-amp-slider')
  window.mainAmpChange = (amp) => {
    let newAmp = system.mainAmpUi(amp)
    window.mainAmpChanged(newAmp)
    canvas.style.opacity = Math.min(Math.max(newAmp, 0), 1)
  }
  window.mainAmpChanged = () => {
    mainAmpInput.value = system.mainAmpUi()*100
  }
  window.mainAmpChanged()

  // indicator helpers
  let to255 = (x) => Math.min(Math.max(Math.floor(x*256), 0), 255)
  let to100 = (x) => Math.min(Math.max(Math.floor(x*100), 0), 100)
  let scaled = (x, lo, hi) => (Math.max(x,lo)-lo)/(hi-lo)
  // Indicators update every frame, so they only write a style when its quantised value changes
  let readoutColor = (element) => {
    let last
    return (x, lo, hi) => {
      let c = scaled(x, lo, hi)
      let r = 255, g = 0, b = 0
      if (c > 1) {
        b = to255(Math.cos((c-1)*1.57))
      } else {
        r = to255(Math.sin(c*1.57))
        g = to255(Math.cos(c*1.57))
      }
      let key = (r*256 + g)*256 + b
      if (key === last) { return }
      last = key
      element.style.backgroundColor = `rgb(${r},${g},${b})`
      element.classList.toggle('struggling', c > 0.5)
    }
  }
  let vuMeter = (style) => {
    let lastOver, lastWidth
    return (x, lo, hi) => {
      let c = scaled(x, lo, hi)
      let over = c > 1 ? to255(Math.cos((c-1)*1.57)) : -1
      if (over !== lastOver) {
        lastOver = over
        style.background = over >= 0 ? `rgb(255,0,${over})` : `linear-gradient(to right, #0f0, #ff0 3em, #f00 4em)`
      }
      let width = to100(c)
      if (width !== lastWidth) {
        lastWidth = width
        style.width = `${width}%`
      }
    }
  }

  // fullscreen
  window.fullscreen = () => {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      consoleOut('> Fullscreen')
      let rfs = document.body.requestFullscreen || document.body.webkitRequestFullscreen
      rfs.call(document.body);
    } else {
      consoleOut('> Exit fullscreen')
      let efs = document.exitFullscreen || document.webkitExitFullscreen
      efs.call(document);
    }
  }

  // keyboard player: only play local notes while hovering the keyboard icon
  let keyboardIcon = document.getElementById('keyboard-icon')
  keyboardIcon.addEventListener('mouseenter', () => keyboard.setLocalEnabled(true))
  keyboardIcon.addEventListener('mouseleave', () => keyboard.setLocalEnabled(false))

  // webgl canvas
  var canvas = document.getElementById("canvas")
  let onResize = () => {
    canvas.width = window.innerWidth
    canvas.height = window.innerHeight
  }
  window.addEventListener('resize', onResize, false)
  onResize()
  let ctxGl = canvas.getContext("webgl2", { alpha: false })
  if (!ctxGl) {
    console.error('WebGL2 not supported!')
    // The blocking alert is unhelpful (and freezes the event loop) under headless ?test runs.
    if ((new URLSearchParams(window.location.search)).get('test') === null) {
      alert('WebGL2 not supported in this browser; Limut cannot run. Try running in Chrome or Firefox.')
    }
  }

  // Update
  let vuMeterL = vuMeter(document.getElementById('vu-meter-l').style)
  let vuMeterR = vuMeter(document.getElementById('vu-meter-r').style)
  let audioReadout = document.getElementById('audio-readout')
  let audioReadoutColor = readoutColor(audioReadout)
  let audioReadoutHolder = document.getElementById('audio-readout-holder')
  let beatLatencyReadout = readoutColor(document.getElementById('beat-latency-readout'))
  let visualReadout = readoutColor(document.getElementById('visual-readout'))
  let beatReadout = document.getElementById('beat-readout')
  let sectionReadout = document.getElementById('section-readout')
  let clock = document.getElementById('clock')
  let clockFormat = {hourCycle: 'h23', hour: '2-digit', minute:'2-digit'}
  let lastBeatTime = 0 
  let beatLatency = 0
  let lastVisualsActive
  let tickCount = 0
  let frame = () => {
    stallWatch.mark('start')
    clearCallTree()
    let now = system.timeNow()
    let beat = metronome.update(now)
    let beatTime = metronome.beatTime(now)
    let spectrum = system.spectrum()
    let pulse = spectrum[0]*spectrum[0] + spectrum[3]*spectrum[3]
    stallWatch.mark('gamepad')
    try {
      gamepad.perFrameUpdate(now)
    } catch (e) {
      consoleOut('🔴 Frame update Error from gamepads: ' + e)
      console.log(e)
      clearCallTree()
    }
    try {
      collaboration.broadcastGamepads()
    } catch (e) {
      consoleOut('🔴 Frame update Error from gamepad broadcast: ' + e)
      console.log(e)
      clearCallTree()
    }
    stallWatch.mark('dmx')
    try {
      dmx.perFrameUpdate(now)
    } catch (e) {
      consoleOut('🔴 Frame update Error from DMX: ' + e)
      console.log(e)
      clearCallTree()
    }
    if (beat) {
      stallWatch.mark('beat')
      mainVars.update(Math.floor(beat.count), beat.count)
      let sectionChanged = false
      try {
        sectionChanged = sections.update(beat.count)
      } catch (e) {
        consoleOut('🔴 Run Error from sections: ' + e)
        console.log(e)
        clearCallTree()
      }
      beatReadout.innerText = `${beat.count}`.padStart(4, ' ')
      if (sections.active) {
        let beatsIn = beat.count - sections.activeStartBeat + 1
        let next = sections.next ? sections.next.name : sections.default.name
        let activeRepeat = sections.getRepeat(sections.active, beat.count) // includes any `set` override
        let repeat = activeRepeat !== undefined ? ` (${sections.activeCount + 1}/${activeRepeat})` : ''
        sectionReadout.innerText = `${sections.active.name} ${beatsIn}/${sections.getLength(sections.active, beat.count)}${repeat} -> ${next}`
      }
      let playBeat = () => {
        Object.values(players.instances).forEach(player => {
          if (player !== undefined) {
            stallWatch.mark('player', player.id)
            try {
              let es = player.getEventsForBeat(beat)
              stallWatch.mark('play', player.id)
              player.play(es)
            } catch (e) {
              consoleOut('🔴 Run Error from player '+player.id+': ' + e)
              console.log(e)
              clearCallTree()
            }
          }
        })
      }
      if (sectionChanged && sections.hasBlocks && editor.isRunning()) {
        // Rerun the code so section-scoped lines take effect, then play this beat's events
        // so the new section's players still sound from its first beat
        rerunForSectionChange()
          .catch(e => {
            consoleOut('🔴 Run Error updating code on section change: ' + e)
            console.log(e)
            clearCallTree()
          })
          .then(playBeat)
      } else {
        playBeat()
      }
      stallWatch.mark('beat end')
      let timeNow = (new Date()).getTime() / 1000
      beatLatency = ((timeNow - lastBeatTime) / beat.duration) - 1
      lastBeatTime = timeNow
      if (beatLatency > 0.03 && beat.count > 2) {
        console.log(`slow beatLatency ${beatLatency} at ${beat.count}`)
      }
      clock.innerText = new Date().toLocaleTimeString('en-GB', clockFormat)
      collaboration.broadcastSync()
    }
    stallWatch.mark('audio frame')
    try {
      system.frame(now, beatTime)
    } catch (e) {
      let st = e.stack ? '\n'+e.stack.split('\n')[0] : ''
      consoleOut('🔴 Run Error from audio updating: ' + e + st)
      console.log(e)
      clearCallTree()
    }
    tickCount++
    stallWatch.mark('draw')
    if (ctxGl) {
      try {
        let visualsActive = drawSystem.frameStart(now, beatTime, ctxGl, canvas.width, canvas.height, spectrum, pulse)
        if (visualsActive !== lastVisualsActive) {
          canvas.style.display = visualsActive ? 'block' : 'none'
        }
        lastVisualsActive = visualsActive
      } catch (e) {
        let st = e.stack ? '\n'+e.stack.split('\n')[0] : ''
        consoleOut('🔴 Run Error from drawing: ' + e + st)
        console.log(e)
        clearCallTree()
      }
    }
    stallWatch.mark('hub75')
    try {
      // After frameStart, so a layer bound by this frame's events gets its first packet this frame
      hub75.perFrameUpdate(now, beatTime)
    } catch (e) {
      // clearCallTree matters here: the uniform loop swaps the call tree per uniform, so an
      // exception part way through would otherwise poison every later evaluation in the frame
      consoleOut('🔴 Frame update Error from HUB75: ' + e)
      console.log(e)
      clearCallTree()
    }
    stallWatch.mark('ui')
    sectionButtons.update() // Per frame (not per beat) so new sections and clicks show immediately; diffs internally
    vuMeterL(system.meter('L'), -30, 0)
    vuMeterR(system.meter('R'), -30, 0)
    if (!!beat || tickCount % 20 == 0) {
      // Beat scheduling jitter. Labelled "Timing", not "Audio": beats fire from this
      // rAF loop, so this measures the main thread keeping up, not the audio thread -
      // that is the separate Audio meter below, which only exists under Electron.
      beatLatencyReadout(beatLatency, 0, 0.05)
      visualReadout(drawSystem.latency(), 0.02, 0.1)
      // Audio thread load; only ever a reading under Electron, so the meter is hidden
      // entirely rather than sitting there grey in the browser
      let audioLoad = system.audioLoad()
      audioReadoutHolder.style.display = audioLoad ? 'inline' : 'none'
      if (audioLoad) {
        audioReadoutColor(audioLoad.renderCapacity, 0.3, 0.9)
        let jitter = Math.sqrt(Math.max(0, audioLoad.callbackIntervalVariance))
        audioReadout.title = `render capacity ${Math.round(audioLoad.renderCapacity*100)}%`
          + `, callback ${(audioLoad.callbackIntervalMean*1000).toFixed(1)}ms +/-${(jitter*1000).toFixed(1)}ms`
          + `, ${system.voiceCount()} worklet voices`
      }
    }
  }
  let tick = () => {
    // Requested first, so a tick the browser kills for running too long doesn't stop the loop.
    // end() in finally so a throw isn't mistaken for a kill, which nothing after it survives.
    requestAnimationFrame(tick)
    stallWatch.start()
    try { frame() } finally { stallWatch.end() }
  }
  requestAnimationFrame(tick)
  mainVars.reset()
})
