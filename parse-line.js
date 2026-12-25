'use strict'
define((require) => {
  let players = require('player/players')
  let sections = require('section/sections')
  let playerTypes = require('player/player-types')
  var parsePlayer = require('player/parse-player')
  var parseParams = require('player/params')
  let parseExpression = require('expression/parse-expression')
  let {combineOverrides,applyOverrides,applyOverride,isOverride} = require('player/override-params')
  let vars = require('vars')
  let mainVars = require('main-vars')
  let {operators} = require('expression/operators')
  let operator = require('expression/eval-operator')
  let getInclude = require('includes')
  let parseWarnings = require('expression/parse-warnings')

  let identifierWithWildcards = (state) => {
    let char
    let result = ''
    while (char = state.str.charAt(state.idx).toLowerCase()) {
      if ((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '_' || char == '*' || char == '!') {
        result += char
        state.idx += 1
        continue
      }
      break
    }
    return result
  }
  let eatWhitespace = (state) => {
    let char
    while (char = state.str.charAt(state.idx)) {
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') { state.idx += 1; continue }
      break
    }
  }
  let parsePlayerIds = (state) => {
    let result = []
    let char
    while (char = state.str.charAt(state.idx)) {
      eatWhitespace(state)
      if (char == '(' || char == ',') {
        state.idx += 1
        eatWhitespace(state)
        let v = identifierWithWildcards(state)
        if (v !== undefined) { result.push(v) }
        eatWhitespace(state)
      } else if (char == ')') {
        state.idx += 1
        break
      } else {
        return undefined
      }
    }
    return result
  }

  let splitOnAll = (str, ch) => {
    if (!str) { return [] }
    return str.split(ch).map(x => x.trim()).filter(x => x!=ch)
  }
  let splitOnFirst = (str, ch) => {
    if (!str) { return [] }
    let parts = splitOnAll(str, ch)
    return [parts[0], parts.slice(1).join(ch)]
  }

  // A layer is one section line's own params. Sections are built from layers, not copied from each
  // other, because the standard params (rise, time etc) close over the section they belong to
  let parseSectionLayer = (paramsStr, context) => {
    let layer = { params: parseParams(paramsStr, context) }
    // A single bare identifier (next=chorus) is kept as the raw name (like set section.next=X). Anything
    // else (next=[a,b]r) is an expression, evaluated to a section name when the section becomes active.
    let nextMatch = paramsStr && paramsStr.match(/(?:^|,)\s*next\s*=\s*([_a-zA-Z]\w*)\s*(?:,|$)/i)
    if (nextMatch) { layer.nextName = nextMatch[1].toLowerCase() }
    else if (layer.params.next !== undefined) { layer.nextSpec = applyOverride({}, 'next', layer.params.next) }
    delete layer.params.next
    return layer
  }

  let buildSection = (name, builtInLength, layers) => {
    let section = { name: name, length: builtInLength, builtInLength: builtInLength }
    sections.addStandardParams(section) // standard active/timing functions; overridable by params below
    // Compound assignments (eg length*=2) combine with the layers below rather than with any previous
    // definition, so re-running the same code on every update is idempotent, as it is for player params.
    for (let layer of sections.defaultLayers.concat(layers)) {
      for (let k in layer.params) { section[k] = applyOverride(section, k, layer.params[k]) }
      if (layer.nextName !== undefined || layer.nextSpec !== undefined) {
        section.nextName = layer.nextName
        section.nextSpec = layer.nextSpec
      }
    }
    // length/repeat expressions (eg length=[4,8]r, or length*=[1,2]r) are held as specs and
    // evaluated when the section becomes active; constants fold to numbers and stay put.
    for (let k of ['length', 'repeat']) {
      if (typeof section[k] === 'function') { section[k+'Spec'] = section[k]; delete section[k] }
    }
    if (section.length === undefined) { section.length = builtInLength } // Hold the default until a length spec resolves
    return section
  }

  let parseSectionDefaults = (line) => {
    let paramsStr = line.replace(/^\*\s*,?\s*/, '')
    if (paramsStr[0] === '{') { throw `'section *' cannot have a code block; put the lines outside any section instead` }
    sections.defaultLayers.push(parseSectionLayer(paramsStr, 'section *'))
    let missed = Object.values(sections.instances).filter(s => s.marked && s._layers).map(s => s.name)
    if (missed.length > 0) {
      parseWarnings.warn(`'section *' does not apply to sections defined above it: ${missed.join(', ')}`)
    }
    if (!sections.default._layers) { // The built in default section is always defined before any line is parsed
      sections.define('default', buildSection('default', sections.default.builtInLength, []))
    }
  }

  let parseLine = async (line, linenum, parseCode, suppressLogs, url) => {
    line = line.trim()
    if (!line) { return }
    if (startsWithInclude(line)) {
      // Include external limut source file
      let url = line.trim().slice(7).trim().replace(/^'/, '').replace(/'$/, '')
      let code = await getInclude(url, suppressLogs)
      await parseCode(code, url)
      return
    }
    if (startsWithSet(line)) {
      line = line.slice(4).trim()
      // Set global vars and settings
      let [k,v] = splitOnFirst(line, '=')
      k = k.toLowerCase()
      let compoundOp
      let compoundMatch = k.match(/^([a-z][a-z0-9_\.]*)([+\-*\/])$/)
      if (compoundMatch) {
        k = compoundMatch[1]
        compoundOp = compoundMatch[2]
      }
      let [ns, field] = splitOnFirst(k, '.')
      if (sections.isKeyword(ns) && (field === 'active' || field === 'next') && !compoundOp && !!v) {
        // Force the current or next section to a named section (the raw name; getByName lowercases)
        let name = v.trim()
        if (field === 'active') { sections.forceActive(name) } else { sections.forceNext(name) }
        return
      }
      if (k.match(/^[a-z][a-z0-9_\.]*$/) && !!v) {
        if (mainVars.exists(k)) {
          let newValue = parseExpression(v, k)
          if (compoundOp) {
            let op = operators[compoundOp]
            let prev = mainVars.get(k)
            mainVars.set(k, operator(op, prev, newValue))
          } else {
            mainVars.set(k, newValue) // For main vars any dot is part of the var name, not a namespace
          }
        } else {
          v = parseExpression(v, k)
          if (compoundOp) {
            let op = operators[compoundOp]
            let [ns,nsk] = splitOnFirst(k, '.')
            if (nsk) {
              let namespace = vars.get(ns)
              if (namespace !== undefined) { v = operator(op, namespace[nsk], v) }
              namespace[nsk] = v
            } else {
              v = operator(op, vars.get(k), v)
              vars.set(k, v)
            }
          } else {
            let [ns,nsk] = splitOnFirst(k, '.') // For other vars, a dot implies a namespace
            if (nsk) {
              if (vars.get(ns) === undefined) { vars.set(ns, {}) } // Create empty object for namespace if needed
              let namespace = vars.get(ns)
              if (typeof namespace !== 'object' && typeof namespace !== 'function') { throw `Invalid namespace '${ns}' type '${typeof namespace}' when trying to set namespace field '${nsk}'` }
              namespace[nsk] = v
            } else {
              vars.set(k, v)
            }
          }
        }
        return
      }
      // Set (override) params for a player
      let state = { str: line, idx: 0 }
      let playerIds
      if (state.str[0] == '(') {
        playerIds = parsePlayerIds(state).map(id=>id.trim())
      } else {
        playerIds = [identifierWithWildcards(state)]
      }
      let params = parseParams(state.str.slice(state.idx).trim(), undefined, playerIds.join(','))
      playerIds.forEach(playerId => {
        players.overrides[playerId] = combineOverrides(players.overrides[playerId] || {}, params)
      })
      return
    }
    if (startsWithPreset(line)) {
      line = line.slice(7).trim()
      // Create a named synth preset based on a preexisting synth
      let [preset, params] = splitOnFirst(line, ',')
      let parts = preset.split(/(\s+)/).map(p => p.trim()).filter(p => p != '')
      let presetName = parts[0].toLowerCase()
      let baseType = parts[1].toLowerCase()
      if (!baseType) { throw `Missing base type for preset ${presetName}` }
      if (playerTypes[baseType] === undefined) { throw `Invalid base type ${baseType} for preset ${presetName}` }
      let type = playerTypes[baseType]._type
      if (!!url && !!type) {
        let typeUrl = url.toLowerCase().replace('.limut','')
        if (!type.includes(typeUrl)) { type = type + (typeUrl ? ' ' + typeUrl : '') }
      }
      // A preset player's type is the preset's name; _base names the built in type it resolves to
      playerTypes[presetName] = Object.assign({}, playerTypes[baseType], {
        _type: type,
        _base: playerTypes[baseType]._base || baseType,
      })
      let baseBaseParams = playerTypes[baseType].baseParams || {}
      playerTypes[presetName].baseParams = applyOverrides(baseBaseParams, parseParams(params))
      return
    }
    if (startsWithSection(line)) {
      line = line.slice(7).trim()
      if (line[0] === '*') { parseSectionDefaults(line); return }
      // Define a section; the block form `section name { ... }, params` scopes its body lines
      // to the section, so they only take effect while it is the active section
      let paramsStr
      let bodyCommands = []
      if (line.includes('\n')) {
        // Block form, assembled by update-code parseCommand: header / body lines / `}, params`
        let blockLines = line.split('\n')
        let closer = blockLines[blockLines.length-1]
        paramsStr = closer.replace(/^\s*\}\s*,?/, '')
        let body = blockLines.slice(1, -1)
        for (let i = 0; i < body.length; i++) { // Group body lines into commands, same continuation rule as parseCommand
          if (body[i].trim() === '') { continue }
          let acc = [body[i]]
          while (i+1 < body.length && !isLineStart(body[i+1])) { acc.push(body[i+1]); i++ }
          let cmd = acc.join('')
          if (startsWithSection(cmd)) { throw `Cannot define a section inside a section block` }
          bodyCommands.push({cmd, linenum, url})
        }
        sections.hasBlocks = true // Enables automatic code reruns on section change
      } else {
        ;[, paramsStr] = splitOnFirst(line, ',')
      }
      let [, name, baseName] = line.toLowerCase().match(/^([_a-z]\w*)(?:\s+like\s+([_a-z]\w*))?/)
      let base
      if (baseName) {
        base = sections.instances[baseName]
        if (!base || !base.marked) { throw `Section '${baseName}' not found (section ${name} like ${baseName}); it must be defined above` } // Unmarked is left over from the previous update
      }
      let builtInLength = base ? base.builtInLength : (name === 'default' ? 8 : 32)
      let baseLayers = ((base && base._layers) || []).map(layer => ({ params: layer.params })) // Not next: it could loop the new section forever
      let layers = baseLayers.concat(parseSectionLayer(paramsStr, name))
      let section = buildSection(name, builtInLength, layers)
      section._layers = layers
      section._body = ((base && base._body) || []).concat(bodyCommands)
      sections.define(name, section) // register, rebinding active/next pointers if redefining the live section
      if (sections.active && sections.active.name === name) { // Compare by name so the built-in default section matches too
        for (let body of section._body) {
          await parseLine(body.cmd, body.linenum, parseCode, suppressLogs, body.url)
        }
      }
      return
    }
    // Define a player
    let player = parsePlayer(line, linenum)
    if (player) {
      let oldPlayer = players.instances[player.id]
      if (oldPlayer) {
        player.keepState = oldPlayer.keepState // Copy the state that should be maintained on code update
      }
      players.instances[player.id] = player
      players.gc_mark(player.id)
    }
    return
  }

  let includeRegex = new RegExp(/^\s*include\s+/, 'i')
  let startsWithInclude = (str) => includeRegex.test(str)

  let setRegex = new RegExp(/^\s*set\s+[\(\*\w\!]+/, 'i')
  let startsWithSet = (str) => setRegex.test(str)

  let presetRegex = new RegExp(/^\s*preset\s+[_a-zA-Z]\w*\s+[_a-zA-Z]\w*/, 'i')
  let startsWithPreset = (str) => presetRegex.test(str)

  let sectionRegex = new RegExp(/^\s*section\s+(\*|[_a-zA-Z]\w*(\s+like\s+[_a-zA-Z]\w*)?\s*(,|\{|$))/, 'i')
  let startsWithSection = (str) => sectionRegex.test(str)

  let playerRegex = new RegExp(/^\s*[_a-zA-Z]\w*\s+[_a-zA-Z]\w*/, 'i')
  let startsWithPlayer = (str) => playerRegex.test(str)

  let isLineStart = (str) => {
    if (startsWithInclude(str)) { return true }
    if (startsWithSet(str)) { return true }
    if (startsWithPreset(str)) { return true }
    if (startsWithSection(str)) { return true }
    if (startsWithPlayer(str)) { return true }
    return false
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
    let a = JSON.stringify(actual, (k,v) => (typeof v == 'number') ? (v+0.0001).toFixed(2) : v)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let assertThrows = async (expected, code) => {
    let got
    try {await code()}
    catch (e) { if (e.includes(expected)) {got=true} else {console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: ${e}`)} }
    finally { if (!got) console.trace(`Assertion failed.\n>>Expected throw: ${expected}\n>>Actual: none` ) }
  }
  let vars = require('vars').all()
  let metronome = require('metronome')
  let {evalParamFrame} = require('player/eval-param')
  let ev = (i,c,d) => {return{idx:i, count:c, dur:d, _time:c, endTime:c+d, countToTime:x=>x}}
  let v

  assert(true, isLineStart('foo bar'))
  assert(false, isLineStart('set '))
  assert(false, isLineStart('set\t'))
  assert(true, isLineStart('set p'))
  assert(true, isLineStart(' set p '))
  assert(true, isLineStart('set\tp'))
  assert(true, isLineStart('set p1'))
  assert(true, isLineStart('set !p'))
  assert(true, isLineStart('set *'))
  assert(true, isLineStart('set ( p , a* ) '))
  assert(true, isLineStart('SET P'))
  assert(false, isLineStart('sett '))
  assert(true, isLineStart('section * a=1'))
  assert(true, isLineStart('section *'))
  assert(true, isLineStart('section foo like bar, a=1'))
  assert(true, isLineStart('section foo like bar {'))
  assert(true, isLineStart('section like, a=1')) // `like` is still usable as a name
  assert(true, isLineStart('p ping'))
  assert(true, isLineStart('_p _ping'))
  assert(true, isLineStart('p_ ping_'))
  assert(true, isLineStart('_p2 _ping2'))
  assert(true, isLineStart('p2_ ping2_'))
  assert(true, isLineStart('p ping '))
  assert(true, isLineStart('p ping,'))
  assert(true, isLineStart('p ping ,'))
  assert(true, isLineStart('p ping !0'))
  assert(true, isLineStart('p ping !0,'))
  assert(true, isLineStart('p ping !0 ,'))
  assert(true, isLineStart(' p ping !0 ,'))
  assert(true, isLineStart('p\t\tping\t\t!0'))
  assert(false, isLineStart('p 2p'))
  assert(false, isLineStart('2p p'))
  assert(true, isLineStart('preset p b'))
  assert(true, isLineStart(' PRESET P b'))
  assert(true, isLineStart('preset p b '))
  assert(true, isLineStart('preset\tp b'))
  assert(true, isLineStart('preset p1 b1'))
  assert(true, isLineStart('presett p')) // Treated as a line start for a player
  assert(false, isLineStart('preset 2p b'))
  assert(false, isLineStart('include'))
  assert(false, isLineStart('includetest'))
  assert(true, isLineStart('include blah'))
  assert(true, isLineStart('iNCLUDe blah'))

  parseLine('')
  parseLine('')

  parseLine('SET FOO=1+1')
  assert(2, vars.foo)
  delete vars.foo

  parseLine('set foo=1+1')
  assert(2, vars.foo)
  delete vars.foo

  parseLine("set foo='http://a.com/Bc.mp3'")
  assert('http://a.com/Bc.mp3', vars.foo)
  delete vars.foo

  parseLine(' \tset foo = 1 + 2 ')
  assert(3, vars.foo)
  delete vars.foo

  parseLine('set foo=10')
  parseLine('set foo*=2')
  assert(20, vars.foo)
  delete vars.foo

  parseLine('set foo=10')
  parseLine('set foo+=5')
  assert(15, vars.foo)
  delete vars.foo

  parseLine('set foo=10')
  parseLine('set foo-=3')
  assert(7, vars.foo)
  delete vars.foo

  parseLine('set foo=10')
  parseLine('set foo/=2')
  assert(5, vars.foo)
  delete vars.foo

  parseLine('set bpm=100')
  parseLine('set bpm*=2')
  assert(200, metronome.bpm())
  parseLine('set bpm+=50')
  assert(250, metronome.bpm())
  parseLine('set bpm*=[2]t')
  assert(500, metronome.bpm())

  parseLine('p play xo, amp=2')
  assert('function', typeof players.instances.p.getEventsForBeat)
  assert('function', typeof players.instances.p.play)
  assert(2, players.instances.p.getEventsForBeat({count:0})[0].amp)
  delete players.instances.p

  // set dur override should affect pattern timing
  let beat = (count) => ({count:count, time:count, duration:1})
  parseLine('p test 01')
  parseLine('set p dur=2')
  assert(1, players.instances.p.getEventsForBeat(beat(0)).length) // One event per beat when dur=2
  assert(2, players.instances.p.getEventsForBeat(beat(0))[0].dur) // dur on event should be 2
  assert(0, players.instances.p.getEventsForBeat(beat(1)).length) // No event on beat 1 (next event at beat 2)
  assert(1, players.instances.p.getEventsForBeat(beat(2)).length) // Next event at beat 2
  delete players.instances.p
  delete players.overrides.p

  // set dur override with compound operator
  parseLine('p test 01, dur=1')
  parseLine('set p dur+=1')
  assert(1, players.instances.p.getEventsForBeat(beat(0)).length) // dur=1+1=2, one event per beat
  assert(2, players.instances.p.getEventsForBeat(beat(0))[0].dur)
  assert(0, players.instances.p.getEventsForBeat(beat(1)).length)
  assert(1, players.instances.p.getEventsForBeat(beat(2)).length)
  delete players.instances.p
  delete players.overrides.p

  // pattern param overrides the pattern on the player line
  parseLine('p test 01, pattern=`23`')
  assert(2, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(undefined, players.instances.p.getEventsForBeat(beat(2))[0].pattern) // pattern is not passed on to events
  delete players.instances.p

  // set pattern override wins over the pattern param, and removing it reverts
  parseLine('p test 01, pattern=`23`')
  parseLine('set p pattern=`45`')
  assert(4, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(5, players.instances.p.getEventsForBeat(beat(1))[0].value)
  delete players.overrides.p
  assert(2, players.instances.p.getEventsForBeat(beat(2))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(3))[0].value)
  delete players.instances.p

  // pattern operators work in a pattern param
  parseLine('p test 0, pattern=`0123 crop 2`')
  assert(0, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(1, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(0, players.instances.p.getEventsForBeat(beat(2))[0].value)
  delete players.instances.p

  // double quotes group whitespace inside a backtick pattern param
  parseLine('p test 0, pattern=`"0 1" + "2 3"`')
  assert(0, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(1, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(2, players.instances.p.getEventsForBeat(beat(2))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(3))[0].value)
  delete players.instances.p

  // pattern param is evaluated every beat, so it can be a timevar
  parseLine('p test 0, pattern=[`01`,`23`]t2')
  assert(0, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(1, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(2, players.instances.p.getEventsForBeat(beat(2))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(3))[0].value)
  assert(0, players.instances.p.getEventsForBeat(beat(4))[0].value)
  delete players.instances.p

  // a bad pattern param is reported but does not throw, and a later valid value recovers
  parseLine('p test 0, pattern=[`01`,`01 crop`]t2')
  assert(0, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(0, players.instances.p.getEventsForBeat(beat(2)).length)
  assert(0, players.instances.p.getEventsForBeat(beat(4))[0].value)
  delete players.instances.p

  // a pattern param can compound with the pattern on the player line
  parseLine('p test 01, pattern+=`23`')
  assert(0, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(1, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(2, players.instances.p.getEventsForBeat(beat(2))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(3))[0].value)
  delete players.instances.p

  // the pattern on the player line overrides a pattern param from a preset
  parseLine('preset foo test, pattern=`123`')
  parseLine('p foo 456')
  assert(4, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(5, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(6, players.instances.p.getEventsForBeat(beat(2))[0].value)
  delete players.instances.p

  // with no pattern on the player line, the preset's pattern param is used
  parseLine('p foo')
  assert(1, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(2, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(3, players.instances.p.getEventsForBeat(beat(2))[0].value)
  delete players.instances.p

  // a pattern param on the player line wins over both the preset and the player line pattern
  parseLine('p foo 456, pattern=`789`')
  assert(7, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(8, players.instances.p.getEventsForBeat(beat(1))[0].value)
  assert(9, players.instances.p.getEventsForBeat(beat(2))[0].value)
  delete players.instances.p

  // set pattern override wins over all of them, and removing it reverts to the player line pattern
  parseLine('p foo 456')
  parseLine('set p pattern=`789`')
  assert(7, players.instances.p.getEventsForBeat(beat(0))[0].value)
  assert(8, players.instances.p.getEventsForBeat(beat(1))[0].value)
  delete players.overrides.p
  assert(6, players.instances.p.getEventsForBeat(beat(2))[0].value) // Back to 456, staying aligned to the beat grid
  assert(4, players.instances.p.getEventsForBeat(beat(3))[0].value)
  delete players.instances.p
  delete playerTypes.foo

  parseLine('set p amp=2')
  assert(2, players.overrides.p.amp)
  delete players.overrides.p

  parseLine('set p amp=2')
  parseLine('set p amp=3')
  assert(3, players.overrides.p.amp)
  delete players.overrides.p

  parseLine('set p amp=2')
  parseLine('set p lpf=300')
  assert(2, players.overrides.p.amp)
  assert(300, players.overrides.p.lpf)
  delete players.overrides.p

  parseLine('set p lpf.q=10')
  parseLine('set p lpf.q+=5')
  assert({lpf:{value:300,q:15}}, applyOverrides({lpf:300}, players.overrides.p))
  delete players.overrides.p
  parseLine('set p lpf.q+=5')
  assert({lpf:{value:300,q:10}}, applyOverrides({lpf:{value:300,q:5}}, players.overrides.p))
  delete players.overrides.p

  parseLine('set p* add=2')
  assert(2, players.overrides['p*'].add)
  delete players.overrides['p*']

  parseLine('set * add=2')
  assert(2, players.overrides['*'].add)
  delete players.overrides['*']

  parseLine(' set ( p , q ) amp = 2 ')
  assert(2, players.overrides.p.amp)
  assert(2, players.overrides.q.amp)
  delete players.overrides.p
  delete players.overrides.q

  parseLine(' set ( p1 , q* ) amp = 2 ')
  assert(2, players.overrides.p1.amp)
  assert(2, players.overrides['q*'].amp)
  delete players.overrides.p1
  delete players.overrides['q*']

  parseLine(' set !p amp = 2 ')
  assert(2, players.overrides['!p'].amp)
  delete players.overrides['!p']

  parseLine(' set !p* amp = 2 ')
  assert(2, players.overrides['!p*'].amp)
  delete players.overrides['!p*']

  parseLine(' set ( p1 , !p ) amp = 2 ')
  assert(2, players.overrides.p1.amp)
  assert(2, players.overrides['!p'].amp)
  delete players.overrides.p1
  delete players.overrides['!p']

  parseLine('set p add+=2')
  assert(true, isOverride(players.overrides.p.add))
  assert({add:5}, applyOverrides({add:3}, players.overrides.p))
  delete players.overrides.p

  parseLine('set p add+=2')
  parseLine('set p add+=3')
  assert({add:9}, applyOverrides({add:4}, players.overrides.p))
  delete players.overrides.p

  parseLine('set p add=2')
  assert({add:2}, applyOverrides({add:4}, players.overrides.p))
  delete players.overrides.p

  assertThrows('Invalid base', async () => parseLine('preset a b'))

  parseLine('preset foo readout')
  assert(playerTypes.readout.play, playerTypes.foo.play)
  delete playerTypes.foo

  parseLine('preset foo readout, add=2')
  assert(2, playerTypes.foo.baseParams.add)
  delete playerTypes.foo

  parseLine('preset foo readout, a=2, b=3')
  assert(2, playerTypes.foo.baseParams.a)
  assert(3, playerTypes.foo.baseParams.b)
  delete playerTypes.foo

  assert(true, isLineStart('section foo, bar=2')) // Matches via the section line start rules

  parseLine('section foo, bar=2')
  assert('foo', sections.instances.foo.name)
  assert(2, sections.instances.foo.bar)
  assert(true, sections.instances.foo.marked)
  delete sections.instances.foo

  parseLine('section foo')
  assert('foo', sections.instances.foo.name)
  assert(32, sections.instances.foo.length) // Length defaults to 32 beats
  delete sections.instances.foo

  parseLine('section foo, length=16')
  assert(16, sections.instances.foo.length) // Length param overrides the default
  delete sections.instances.foo

  parseLine('section foo, bar=2')
  assert(32, sections.instances.foo.length) // Default length coexists with other params
  assert(2, sections.instances.foo.bar)
  delete sections.instances.foo

  parseLine('SECTION FOO, Bar=2')
  assert(2, sections.instances.foo.bar)
  delete sections.instances.foo

  // Compound assignments combine with the section defaults (and with earlier params on the line),
  // so they give the same value however many times the code is re-run
  parseLine('section foo, length*=2')
  assert(64, sections.instances.foo.length) // 32 default doubled
  parseLine('section foo, length*=2')
  assert(64, sections.instances.foo.length) // Re-running the same line is idempotent
  delete sections.instances.foo

  parseLine('section foo, length+=8')
  assert(40, sections.instances.foo.length)
  delete sections.instances.foo

  parseLine('section foo, length=16, length*=2')
  assert(32, sections.instances.foo.length) // Combines with the explicit length earlier on the line
  delete sections.instances.foo

  parseLine('section foo, bar*=2')
  assert(2, sections.instances.foo.bar) // No previous value: the compound op just takes the value
  delete sections.instances.foo

  // A compound assignment with a non-constant expression is still held as a spec
  parseLine('section foo, length*=[1,2]r')
  assert('function', typeof sections.instances.foo.lengthSpec)
  assert(32, sections.instances.foo.length) // default until first activation
  sections.resolveActiveParams(sections.instances.foo, 0)
  assert(true, [32,64].includes(sections.instances.foo.length))
  delete sections.instances.foo

  parseLine('section foo, repeat*=2')
  assert(2, sections.instances.foo.repeat) // repeat has no default to combine with
  delete sections.instances.foo

  parseLine('section default')
  assert(8, sections.instances.default.length) // Redefining default keeps its 8 beat default length
  parseLine('section default, length*=2')
  assert(16, sections.instances.default.length)
  sections.resetDefault()

  parseLine('section foo, bar=2, baz=1+2')
  assert(2, sections.instances.foo.bar)
  assert(3, sections.instances.foo.baz)
  delete sections.instances.foo

  parseLine('section foo, next=bar')
  assert('bar', sections.instances.foo.nextName) // next stored as the raw section name, not evalled
  assert(undefined, sections.instances.foo.next) // not left as a param
  delete sections.instances.foo

  parseLine('section foo, length=8, next=Bar') // next name is lowercased; coexists with other params
  assert('bar', sections.instances.foo.nextName)
  assert(8, sections.instances.foo.length)
  delete sections.instances.foo

  // A non-constant length expression is held as a spec (evaluated when the section becomes active),
  // leaving the default length in place until then
  parseLine('section foo, length=[4,8]r')
  assert('function', typeof sections.instances.foo.lengthSpec)
  assert(32, sections.instances.foo.length) // default until first activation
  sections.resolveActiveParams(sections.instances.foo, 0)
  assert(true, [4,8].includes(sections.instances.foo.length)) // resolves to one of the choices
  delete sections.instances.foo

  // A non-constant next expression is held as a nextSpec, not the raw-name fast path
  parseLine('section foo, next=[sectiona,sectionb]r')
  assert('function', typeof sections.instances.foo.nextSpec)
  assert(true, ['sectiona','sectionb'].includes(evalParamFrame(sections.instances.foo.nextSpec, {idx:0,count:0}, 0)))
  assert(undefined, sections.instances.foo.nextName)
  delete sections.instances.foo

  parseLine('section foo, bar=2')
  parseLine('section foo, baz=3')
  assert(undefined, sections.instances.foo.bar) // Redefinition replaces the section
  assert(3, sections.instances.foo.baz)
  delete sections.instances.foo

  { // `section *` defaults and `section x like y`
    let savedDefaults = sections.defaultLayers
    let inst = sections.instances
    let define = (...lines) => {
      sections.gc_reset()
      sections.resetDefault()
      ;['lsa','lsb','lsc'].forEach(n => delete inst[n])
      lines.forEach(l => parseLine(l))
    }
    let next = (s) => [s.nextName, typeof s.nextSpec]

    // built in, then *, then like, then own
    define('section * a=1, b=1, c=1', 'section lsa, b=2, c=2', 'section lsb like lsa, c=3')
    assert([1,2,2], [inst.lsa.a,inst.lsa.b,inst.lsa.c])
    assert([1,2,3], [inst.lsb.a,inst.lsb.b,inst.lsb.c])
    assert(1, inst.default.a) // Reaches the built in default section
    assert(8, inst.default.length)
    define('section lsa')
    assert(undefined, inst.lsa.a) // Gone when the line is
    assert(undefined, inst.default.a)

    define('section *, a=1', 'section * a+=2, b=5', 'section lsa, a*=2, b=0', 'section lsb like lsa, a+=1')
    assert([6,0], [inst.lsa.a,inst.lsa.b]) // 0 is a real value, not a missing one
    assert([7,0], [inst.lsb.a,inst.lsb.b])

    define('section lsa, a=1', 'section lsb like lsa, b=2', 'section LSC LIKE LSB, c=3')
    assert([1,2,3], [inst.lsc.a,inst.lsc.b,inst.lsc.c])
    assert('lsc', inst.lsc.name)

    // length and repeat: constants and expressions replace each other
    define('section * length=[4,8]r, repeat=2', 'section lsa', 'section lsb, length=16', 'section lsc like lsb, length=[2,3]r, repeat*=2')
    assert(['function',32,2], [typeof inst.lsa.lengthSpec,inst.lsa.length,inst.lsa.repeat])
    assert(['undefined',16], [typeof inst.lsb.lengthSpec,inst.lsb.length])
    assert(['function',4], [typeof inst.lsc.lengthSpec,inst.lsc.repeat])
    assert('function', typeof inst.default.lengthSpec)
    define('section lsa, length=12', 'section lsb like lsa, length*=2', 'section lsc like default')
    assert(24, inst.lsb.length)
    assert(8, inst.lsc.length)

    // next comes from * but not from the base, and either form replaces the other
    define('section * next=lsa', 'section lsa, next=[lsb,lsc]r', 'section lsb like lsa', 'section lsc, a=1')
    assert([null,'function'], next(inst.lsa))
    assert(['lsa','undefined'], next(inst.lsb))
    assert(['lsa','undefined'], next(inst.default))
    define('section * next=[lsb,lsc]r', 'section lsa, next=lsb')
    assert(['lsb','undefined'], next(inst.lsa))
    define('section lsa, next=lsb', 'section lsb like lsa')
    assert([null,'undefined'], next(inst.lsb))

    // The standard params belong to the inheriting section
    define('section lsa, length=16, a=sx.rise', 'section lsb like lsa')
    let savedLive = [sections.active, sections.activeStartBeat]
    sections.active = inst.lsb
    sections.activeStartBeat = 0
    assert(1/2, evalParamFrame(inst.lsb.rise, ev(0,8,1), 8))
    assert(1/2, evalParamFrame(inst.lsb.a, ev(0,8,1), 8))
    assert(0, evalParamFrame(inst.lsa.rise, ev(0,8,1), 8))
    ;[sections.active, sections.activeStartBeat] = savedLive

    // The base must be defined above, in this version of the code
    define()
    assertThrows("Section 'lsa' not found", async () => parseLine('section lsb like lsa'))
    assert(undefined, inst.lsb)
    define('section lsa')
    sections.gc_reset()
    assertThrows("Section 'lsa' not found", async () => parseLine('section lsb like lsa'))
    assertThrows('code block', async () => parseLine('section * {\nset lsx=1\n}'))

    // A late `section *` misses the sections above it, and says so
    let warned = []
    let savedWarn = parseWarnings.warn
    parseWarnings.warn = m => warned.push(m)
    define('section * a=1', 'section lsa', 'section * a=2', 'section lsb')
    parseWarnings.warn = savedWarn
    assert([1,2], [inst.lsa.a,inst.lsb.a])
    assert(["'section *' does not apply to sections defined above it: lsa"], warned)

    define()
    sections.defaultLayers = savedDefaults
  }

  // Near misses are not sections; they fall through to player parsing
  assertThrows('not found', async () => parseLine('sections foo 0')) // Keyword misspelt
  assertThrows('not found', async () => parseLine('section foo bar')) // Junk after the section name
  assertThrows('not found', async () => parseLine('foo section, bar=2')) // The old name-first syntax
  assert(undefined, sections.instances.foo)

  parseLine('section foo')
  parseLine('set section.next=foo')
  assert(true, sections.next === sections.instances.foo) // Queues the named section as next
  parseLine('set section.active=foo')
  assert(true, sections.pendingActive === sections.instances.foo) // Forces the named section active
  sections.next = undefined
  sections.pendingActive = undefined
  parseLine('set sx.next=foo') // sx is an alias for section
  assert(true, sections.next === sections.instances.foo)
  parseLine('set sx.active=foo')
  assert(true, sections.pendingActive === sections.instances.foo)
  delete sections.instances.foo
  sections.next = undefined
  sections.pendingActive = undefined
  sections.active = undefined

  // Section block (multi-line) parsing is tested in update-code.js: all async tests that touch
  // the shared sections.active state must live in one IIFE there, or they interleave and clobber each other

  parseLine('r1 test 1')
  parseLine('r2 test follow r1')
  assert(1, players.instances.r2.getEventsForBeat({count:0})[0].value)
  delete players.instances.r1
  delete players.instances.r2

  parseLine('preset myro test, amp=4')
  parseLine('r1 test 0, amp=2')
  parseLine('r2 myro follow r1, amp+=1')
  assert(5, players.instances.r2.getEventsForBeat({count:0})[0].amp) // follow player's preset should win over the player being followed
  delete players.instances.r1
  delete players.instances.r2
  delete playerTypes.myro

  parseLine('preset myp play')
  parseLine('lp myp 0')
  assert(1/2, players.instances.lp.getEventsForBeat({count:0})[0].dur)
  delete players.instances.lp
  delete playerTypes.myp

  // A preset keeps its base type's whole definition, eg a destroy hook, through presets of presets
  parseLine('preset myvs visualsynth, dim=0.8')
  parseLine('preset myvs2 myvs')
  assert(playerTypes.visualsynth.destroy, playerTypes.myvs2.destroy)
  parseLine('vs myvs2')
  assert('myvs2', players.instances.vs.type)
  assert('visualsynth', players.instances.vs.baseType)
  assert('function', typeof players.instances.vs.destroy)
  assert(true, players.instances.vs.visual)
  delete players.instances.vs
  // A preset from an include gets the file in its _type category, and is still visual
  parseLine('preset myvs3 visualsynth', 0, undefined, undefined, 'lib/myinc.limut')
  assert('visual lib/myinc', playerTypes.myvs3._type)
  parseLine('vs myvs3')
  assert(true, players.instances.vs.visual)
  delete players.instances.vs
  delete playerTypes.myvs3
  delete playerTypes.myvs2
  delete playerTypes.myvs
  parseLine('pl play 0')
  assert('play', players.instances.pl.baseType)
  delete players.instances.pl

  parseLine('preset myro readout, add=4')
  parseLine('preset myro2 myro')
  parseLine('r myro2 0, add+=1')
  assert(5, players.instances.r.getEventsForBeat({count:0})[0].add)
  delete players.instances.r
  delete playerTypes.myro2
  delete playerTypes.myro

  parseLine('preset myro readout, add=4')
  parseLine('preset myro2 myro, add=2')
  parseLine('r myro2 0, add+=1')
  assert(3, players.instances.r.getEventsForBeat({count:0})[0].add)
  delete players.instances.r
  delete playerTypes.myro2
  delete playerTypes.myro

  parseLine('preset myro readout, add=4')
  parseLine('preset myro2 myro, add+=2')
  parseLine('r myro2 0, add+=1')
  assert(7, players.instances.r.getEventsForBeat({count:0})[0].add)
  delete players.instances.r
  delete playerTypes.myro2
  delete playerTypes.myro

  parseLine('r readout, add=({}->1){}')
  assert(1, evalParamFrame(players.instances.r.getEventsForBeat({count:0})[0].add, ev(),0))
  delete players.instances.r

  parseLine('set foo={value}->value*2')
  parseLine('r readout, add=foo{3}')
  assert(6, evalParamFrame(players.instances.r.getEventsForBeat({count:0})[0].add, ev(),0))
  delete players.instances.r
  delete vars.foo

  parseLine('set foo=1<2'); assert(1, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=3<2'); assert(0, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=1<=2'); assert(1, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=3<=2'); assert(0, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=1==2'); assert(0, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=2==2'); assert(1, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=3==2'); assert(0, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=1!=2'); assert(1, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=2!=2'); assert(0, evalParamFrame(vars.foo, ev(),0))
  parseLine('set foo=3!=2'); assert(1, evalParamFrame(vars.foo, ev(),0))
  delete vars.foo

  parseLine('set foo={}')
  parseLine('set foo.bar=7')
  assert(7, evalParamFrame(vars.foo.bar, ev(),0))
  delete vars.foo

  parseLine('set foo=0')
  assertThrows("Invalid namespace", () => parseLine('set foo.bar=7'))
  delete vars.foo

  parseLine('set foo={}=>5')
  parseLine('set foo.bar=7')
  assert(7, evalParamFrame(vars.foo.bar, ev(),0))
  delete vars.foo

  parseLine('set foo.bar=7')
  assert(7, evalParamFrame(vars.foo.bar, ev(),0))
  delete vars.foo

  parseLine('preset myp play, fx=2')
  parseLine('lp myp 0, fx+=3')
  assert(5, players.instances.lp.getEventsForBeat({count:0})[0].fx)
  assert('2+3', players.instances.lp.getEventsForBeat({count:0})[0]._fxString)
  delete players.instances.lp
  delete playerTypes.myp

  parseLine('preset myp play, fx=2')
  parseLine('lp myp 0, fx=3')
  assert(3, players.instances.lp.getEventsForBeat({count:0})[0].fx)
  assert('3', players.instances.lp.getEventsForBeat({count:0})[0]._fxString)
  delete players.instances.lp
  delete playerTypes.myp

  let included
  parseLine("include 'preset/test.limut'", 0, (l) => included=l, true)
    .then(() => { assert('includetest preset none', included) })

  console.log('Parse line tests complete')
  }

  return {
    parseLine:parseLine,
    isLineStart:isLineStart,
  }
})
