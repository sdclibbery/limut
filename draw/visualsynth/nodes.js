'use strict'
define(function(require) {
  let {addNodeFunction} = require('play/nodes/node-var')
  let addVarFunction = require('predefined-vars').addVarFunction
  let {makeShaderNode,passthroughShaderNode,implicitInputNode,isShaderNode,channelNames,components,unwrapValue,isConvertedColour,colourShaderNode} = require('draw/visualsynth/shader-node')
  let texture = require('draw/texture')
  let webcam = require('draw/webcam')
  let {lutTexture,resolveSize,defaultSizes} = require('draw/visualsynth/lut')
  let connectOp = require('expression/connectOp')
  let {evalParamFrame} = require('player/eval-param')
  let {functionShaderNode} = require('draw/visualsynth/shader-function')
  let {srgb2linHelper,lin2srgbHelper} = require('draw/visualsynth/shader-colour')
  let consoleOut = require('console')
  let feedback = require('draw/visualsynth/feedback')
  let {constShaderNode} = require('draw/visualsynth/shader-node')
  let {loopAccNode} = require('draw/visualsynth/shader-repeat')
  let {defaultSlots:noteDefaultSlots,maxSlots:noteMaxSlots,noteRecordNode,notesShaderNode} = require('draw/visualsynth/shader-notes')
  let {notesAt} = require('player/event-recorder')

  let warned = {}
  let warnOnce = (msg) => {
    if (warned[msg]) { return }
    warned[msg] = true
    consoleOut(msg)
  }

  // The incoming value, passed through unchanged. Every px chain is seeded with it (see
  // player/params.js), so `id` is only needed by name to use the incoming value inside an
  // expression, eg px=id/2+#080 or px=dot{id,#3b1}. `id>>X` and `X` mean the same thing.
  // For an audio player it is the audio identity instead, so fx=id*-3db works.
  let id = (args, e, b, state, evalRecurse) => {
    if (e && e._player && e._player.visual === false) { return require('vars').all().idnode(args, e, b) }
    return implicitInputNode()
  }
  addNodeFunction('id', id)

  // The chain's original value (the pixel coordinate), readable anywhere downstream, eg
  // px=perlin2>>mul{y:uv.v}. Emits no statement since the seed is always in scope. Not marked
  // _implicitInput: that flag means 'this is the chain seed and >> may withhold it from a call',
  // where uv is a value in its own right.
  let uv = (args, e, b, state, evalRecurse) => {
    return makeShaderNode((input, ctx) => ctx.rootInput)
  }
  addNodeFunction('uv', uv)

  // Which of the 4 channels a param names, or undefined for all four.
  // An hsv or lab colour names r, g and b, and alpha only if given, so set{{h:1/3}} leaves alpha
  // alone. It is checked before the channel table because s and v are also channel names.
  // toVec4 uses the same discriminator.
  let channelMask = (v) => {
    v = unwrapValue(v)
    if (typeof v !== 'object' || v === null) { return undefined }
    if (isConvertedColour(v)) { return [true, true, true, v.a !== undefined] }
    let mask = channelNames.map(names => names.some(n => v[n] !== undefined))
    return mask.some(m => m) ? mask : undefined
  }

  // A map literal used as a param is normally the value itself: its keys are the mask and the whole
  // map becomes one uniform, converted by toVec4 each frame. That cannot work once one of its
  // components is a chain (set{{h:id.u}}), so the map is evaluated — once, at event time, which is
  // what says whether any component came back a shader node — and built into the shader instead.
  // A map with nothing to evaluate in it (a colour literal like #f00) skips even that.
  let couldHoldNode = (map) => Object.keys(map).some(k => typeof map[k] === 'function' || isShaderNode(map[k]))
  let mapNode = (ast, e, b, evalRecurse) => {
    if (!couldHoldNode(ast)) { return undefined }
    return colourShaderNode(ast, evalRecurse(ast, e, b))
  }

  // A colour given as subparams rather than as a map of its own: h (or labh) is the discriminator,
  // exactly as it is for a map, and with it there the colour components are the colour's rather
  // than channels — the s of set{h:1/3,s:1/2} is its saturation, where the s of set{s:1/2} is still
  // the x channel. Gathered into a map so it takes the same path a positional map does, which is
  // what makes set{h:1/3,s:1/2} and set{{h:1/3,s:1/2}} generate identical source.
  let colourSubParamKeys = ['labh','l','c','h','s','v','r','g','b','a']
  let colourSubParams = (args) => {
    if (args.h === undefined && args.labh === undefined) { return undefined }
    let map = {}
    colourSubParamKeys.forEach(k => { if (args[k] !== undefined) { map[k] = args[k] } })
    return map
  }

  // Where each channel's value comes from: an AST, or undefined to leave the channel alone. Named
  // channels (set{u:1/2}) each get their own uniform; a positional value (set{#.f..}) touches the
  // channels its keys name. A named channel wins.
  // Only the structure is settled here, at event time: an arg that is a visual node is built into
  // the chain, everything else keeps its AST and is re-evaluated per frame.
  let paramSources = (args, e, b, evalRecurse) => {
    let colourArgs = colourSubParams(args)
    let positional = colourArgs !== undefined ? colourArgs : args.value
    let evalled = new Map()
    let nodes = new Map()
    let resolve = (ast) => {
      if (!evalled.has(ast)) {
        // An object is already the value: a colour or map literal (whose keys are the mask, read
        // with no evaluation at all) or a node handed straight in. Anything else is an expression,
        // and so a px chain in its own right.
        let isObject = typeof ast === 'object' && ast !== null
        let value = isObject ? ast : paramChain(ast, e, b, evalRecurse, true)
        evalled.set(ast, value)
        // A node handed straight in is the node; a map may still have one inside it
        let node = isShaderNode(value) ? value : (isObject ? mapNode(ast, e, b, evalRecurse) : undefined)
        if (node !== undefined) { nodes.set(ast, node) }
      }
      return evalled.get(ast)
    }
    let mask
    if (positional !== undefined) { mask = channelMask(resolve(positional)) }
    let sources = channelNames.map((names, i) => {
      // A colour's own components are the colour's, not channels, so they are not offered here too
      let named = names.find(n => args[n] !== undefined && (colourArgs === undefined || colourArgs[n] === undefined))
      if (named !== undefined) {
        resolve(args[named]) // Evaluated for its own sake: is this channel's value a visual node?
        return args[named]
      }
      if (positional === undefined) { return undefined }
      return (mask === undefined || mask[i]) ? positional : undefined
    })
    // No channel named anywhere, and the positional value applies to every channel: the callers'
    // simple whole-vector form covers it, and keeps the generated shader source simpler
    let unmasked = mask === undefined && sources.every(s => s === positional) && positional !== undefined
    return { sources: sources, positional: positional, unmasked: unmasked, nodes: nodes }
  }
  let nothingNamed = (resolved) => resolved.sources.every(s => s === undefined)

  // The GLSL for one param: a visual node is built into the chain, reading the same incoming value
  // the node it is a param of does; anything else becomes a uniform from its raw AST, so it animates.
  let sourceExpr = (resolved, ast, input, ctx) => {
    let node = resolved.nodes.get(ast)
    if (node !== undefined) { return `(${node.build(input, ctx)})` }
    return ctx.addUniform(ast)
  }

  // Emit one vec4 built per channel. Params are resolved in a fixed order (the positional value
  // first, then named channels in channel order) so the same expression always generates the same
  // source: the program cache is keyed on it.
  let emitChannels = (input, ctx, resolved, combine) => {
    let refs = new Map()
    let refFor = (ast) => {
      if (!refs.has(ast)) { refs.set(ast, sourceExpr(resolved, ast, input, ctx)) }
      return refs.get(ast)
    }
    if (resolved.positional !== undefined && resolved.sources.includes(resolved.positional)) { refFor(resolved.positional) }
    let parts = resolved.sources.map((ast, i) => {
      let channel = `(${input}).${components[i]}`
      if (ast === undefined) { return channel }
      return combine(channel, `${refFor(ast)}.${components[i]}`)
    })
    return ctx.addStatement(`vec4(${parts.join(', ')})`)
  }

  // Multiply each channel of the incoming vec4 by the (animatable) param.
  // The arg stays a raw AST: it becomes a uniform re-evaluated per frame.
  let mul = (args, e, b, state, evalRecurse) => {
    let resolved = paramSources(args, e, b, evalRecurse)
    return makeShaderNode((input, ctx) => {
      // Whole vector at once when no channel is singled out: simpler source, and an absent param
      // leans on toVec4's fallback of 1, which is neutral for a multiply
      if (resolved.unmasked || nothingNamed(resolved)) { return ctx.addStatement(`${input} * ${sourceExpr(resolved, resolved.positional, input, ctx)}`) }
      return emitChannels(input, ctx, resolved, (channel, param) => `${channel} * ${param}`)
    })
  }
  addNodeFunction('mul', mul)

  // Add the (animatable) param to each channel of the incoming vec4. Defaults to 0 when the arg is
  // omitted: toVec4's fallback for a missing uniform is 1, which is neutral for mul but not for add.
  let add = (args, e, b, state, evalRecurse) => {
    let resolved = paramSources(args, e, b, evalRecurse)
    return makeShaderNode((input, ctx) => {
      if (resolved.unmasked) { return ctx.addStatement(`${input} + ${sourceExpr(resolved, resolved.positional, input, ctx)}`) }
      if (nothingNamed(resolved)) { return ctx.addStatement(`${input} + ${ctx.addUniform(0)}`) }
      return emitChannels(input, ctx, resolved, (channel, param) => `${channel} + ${param}`)
    })
  }
  addNodeFunction('add', add)

  // Force channels of the incoming vec4 to the (animatable) param, leaving the rest untouched;
  // eg tex{webcam{}}>>set{#.f..} forces green on, id>>set{u:1/2} pins the x coordinate.
  let set = (args, e, b, state, evalRecurse) => {
    let resolved = paramSources(args, e, b, evalRecurse)
    return makeShaderNode((input, ctx) => {
      if (resolved.unmasked) { return ctx.addStatement(sourceExpr(resolved, resolved.positional, input, ctx)) } // Every channel set: the param is the whole result
      if (nothingNamed(resolved)) { return ctx.addStatement(input) } // Nothing named: pass through
      return emitChannels(input, ctx, resolved, (channel, param) => param)
    })
  }
  addNodeFunction('set', set)

  // Which arg feeds each channel: the positional args in channel order (value, value1, value2,
  // value3), with a named channel arg winning its own slot, as it does for set/add/mul.
  let channelArgs = (args) => channelNames.map((names, i) => {
    let named = names.find(n => args[n] !== undefined)
    if (named !== undefined) { return args[named] }
    return args['value'+(i||'')]
  })

  // The modifier machinery (evalFunctionWithModifiers in eval-param.js) evaluates every arg of a
  // call once before the call, even for a node function, and memoises it on the event. Resolving an
  // arg here must not see that memo, or >> gets the un-piped value back: floor{1/8}+1/2 would
  // compile to a constant.
  //
  // So args resolve on a cloned event, whose memo starts empty. Not {doNotMemoise:true}: that
  // propagates all the way down, so every repeated reference in a user function yields a fresh node
  // object, ctx.built cannot dedupe by identity, and the built chain multiplies (sdcirclewave: 7x
  // the uniforms, 100x the build time, enough to make audio late).
  // e is undefined for a direct call with no event (the tests below); there is nothing to isolate.
  let ownEvent = (e) => (e === undefined || e === null) ? e
    : Object.create(Object.getPrototypeOf(e), Object.getOwnPropertyDescriptors(e))
  let memoScoped = (evalRecurse, canMemoise) => {
    let options = Object.assign({}, evalRecurse.options)
    if (canMemoise) { delete options.doNotMemoise } else { options.doNotMemoise = true }
    let er = (v, e, b, more) => evalParamFrame(v, e, b, more !== undefined ? Object.assign({}, options, more) : options)
    er.options = options // >> reads expandingChords off here
    return er
  }

  // Resolve an arg as a px chain in its own right, seeded exactly as player/params.js seeds a px
  // param, so all the usual px rules hold inside it. Returns the node, or the plain value for a
  // non-visual arg (told apart by the mark >> puts on its uniform wrapper, shader-node.js).
  // paramSlot marks the seed for the stricter mul/add/set param rule in connectOp.js, where a call
  // given a value of its own keeps it.
  let paramChain = (ast, e, b, evalRecurse, paramSlot) => {
    let ev = ownEvent(e)
    let v = connectOp(implicitInputNode(paramSlot), ast, ev, b, memoScoped(evalRecurse, ev !== undefined && ev !== null))
    if (!isShaderNode(v)) { return v } // A piped call that was not shader aware at all (mul{time})
    return v._constWrapped === true ? v._constValue : v
  }

  // Each arg is a px chain fed that one channel, resolved as in paramChain. Undefined for a
  // non-visual arg (channels{rand}), which the build treats as an animated uniform.
  let channelChain = (ast, e, b, evalRecurse) => {
    if (ast === undefined) { return undefined }
    let v = paramChain(ast, e, b, evalRecurse)
    return isShaderNode(v) ? v : undefined
  }

  // Split the incoming value into its four channels, run an expression on each, and recombine;
  // eg px=channels{sin{id*1},sin{id*2},sin{id*3}}. A channel with no expression passes through.
  // Each channel is splatted across all four components on the way in, the same convention as a
  // single channel read (in.v), so `id` inside the expression behaves as a scalar; the matching
  // component of the result is taken back out, as it is for a channel param in emitChannels.
  let channels = (args, e, b, state, evalRecurse) => {
    let asts = channelArgs(args)
    let nodes = asts.map(ast => channelChain(ast, e, b, evalRecurse)) // Resolved in channel order: the source must stay deterministic
    return makeShaderNode((input, ctx) => {
      if (asts.every(a => a === undefined)) { return ctx.addStatement(input) } // Nothing named: pass through
      let parts = asts.map((ast, i) => {
        let channel = `(${input}).${components[i]}`
        if (ast === undefined) { return channel }
        if (nodes[i] === undefined) { return `${ctx.addUniform(ast)}.${components[i]}` }
        let splat = ctx.addStatement(`vec4(${channel})`)
        return `(${nodes[i].build(splat, ctx)}).${components[i]}`
      })
      return ctx.addStatement(`vec4(${parts.join(', ')})`)
    })
  }
  addNodeFunction('channels', channels)

  let isUserFunction = (v) => typeof v === 'function' && v.isUserFunction

  // pxfn{chain}: the sub-chain compiled to a real GLSL function, declared once and called at each
  // use (see shader-function.js). The arg is resolved by paramChain. An inline lambda literal is the
  // one thing >> never pipes into, so it is called here with a pass-through node, as loop{}'s map:
  // etc are (play/nodes/graph.js), with its own callsite id so its uniforms stay its own.
  let pxfn = (args, e, b, state, evalRecurse) => {
    let ast = args !== undefined && args !== null ? args.value : undefined
    if (ast === undefined) {
      warnOnce(`🟠 pxfn needs a chain, eg pxfn{sdsphere{1/2}}`)
      return implicitInputNode()
    }
    let chain = isUserFunction(ast)
      ? ast(ownEvent(e), b, evalParamFrame, {value:passthroughShaderNode(), __functionContext:'pxfn;'})
      : paramChain(ast, e, b, evalRecurse)
    // Not visual at all (pxfn{2}): hand the value back for >> to wrap into a uniform, as paramChain does
    if (!isShaderNode(chain)) { return chain }
    return functionShaderNode(chain)
  }
  addNodeFunction('pxfn', pxfn)

  // notes{player, {n}->chain, past:4, max:16, fold:{a,v}->...}: the chain once per event of another player
  // (or of each player a set-style matcher string such as '!p*' matches),
  // folded (sum by default); n reads that event's fields (n.age etc, shader-notes.js). The events
  // reach the shader as uniforms whose ASTs are frame functions over one shared snapshot per frame,
  // so the per frame upload (draw/visualsynth.js) and the hub75 stream carry them unchanged.
  let notes = (args, e, b, state, evalRecurse) => {
    let src = args !== undefined && args !== null ? args.value : undefined
    let playerId = (typeof src === 'function' && src.isVarLookup && !src.hasOwnArgs) ? src._name : evalRecurse(src, e, b)
    if (typeof playerId !== 'string') {
      warnOnce(`🟠 notes needs a player or matcher, eg notes{p1, {n}->...} or notes{'!p*', {n}->...}`)
      return implicitInputNode()
    }
    let past = evalRecurse(args.past, e, b)
    if (typeof past !== 'number') { past = 4 }
    let noteSlots = evalRecurse(args.max, e, b)
    noteSlots = typeof noteSlots === 'number' ? Math.max(1, Math.round(noteSlots)) : noteDefaultSlots
    if (noteSlots > noteMaxSlots) {
      warnOnce(`🟠 notes max is ${noteMaxSlots}`)
      noteSlots = noteMaxSlots
    }
    let record = noteRecordNode()
    let bodyAst = args.value1
    let body
    if (isUserFunction(bodyAst)) {
      let ev = ownEvent(e)
      body = bodyAst(ev, b, evalParamFrame, {value:record, __functionContext:'notes;'})
      if (typeof body === 'number') { body = constShaderNode(body) }
      else if (!isShaderNode(body)) { body = constShaderNode((e2,b2,er2) => bodyAst(ev, b2, er2, {value:record, __functionContext:'notes;'}), body) }
    } else if (bodyAst !== undefined) {
      body = paramChain(bodyAst, e, b, evalRecurse)
      if (!isShaderNode(body)) { body = constShaderNode(bodyAst) }
    } else {
      body = passthroughShaderNode()
    }
    let combine, accNode
    if (isUserFunction(args.fold)) {
      accNode = loopAccNode()
      let ev = ownEvent(e)
      combine = args.fold(ev, b, evalParamFrame, {value:accNode, value1:passthroughShaderNode(), __functionContext:'notesfold;'})
      if (!isShaderNode(combine)) { combine = undefined; accNode = undefined }
    }
    let self = e && e.player
    let snap = {b: undefined, list: []}
    let at = (b2) => {
      if (snap.b !== b2) { snap.b = b2; snap.list = notesAt(playerId, b2, past, noteSlots, self) }
      return snap.list
    }
    let slotA = (k) => (e2, b2) => { let n = at(b2)[k]; return n ? {x:n.age, y:n.dur, z:n.pitch, w:n.amp} : {x:0, y:0, z:0, w:0} }
    let slotB = (k) => (e2, b2) => { let n = at(b2)[k]; return n ? {x:n.left, y:n.voice, z:n.pan, w:n.seed} : {x:0, y:0, z:0, w:0} }
    let uniforms = {
      header: (e2, b2) => ({x: at(b2).length, y: 0, z: 0, w: 0}),
      a: Array.from({length: noteSlots}, (_, k) => slotA(k)),
      b: Array.from({length: noteSlots}, (_, k) => slotB(k)),
    }
    return notesShaderNode(body, record, uniforms, combine, accNode)
  }
  addNodeFunction('notes', notes)

  // Sample a texture at the incoming value's xy. Arg is a url string or a texture source like webcam{}.
  let tex = (args, e, b, state, evalRecurse) => {
    let src = evalRecurse(args.value, e, b)
    let t
    if (typeof src === 'string') {
      t = texture(src)
    } else if (typeof src === 'object' && src !== null && src.isVisualTextureSource) {
      t = src.acquire() // May be undefined until eg webcam enumeration completes
    }
    return makeShaderNode((input, ctx) => {
      let idx = ctx.textures.length
      let sampler = ctx.addTexture(t)
      ctx.addRaw(`vec2 uv${idx} = (${input}).xy;`)
      ctx.addRaw(`float ar${idx} = u_vsex${idx}.y > 0.0 ? u_vsex${idx}.x / u_vsex${idx}.y : 1.0;`)
      ctx.addRaw(`if (ar${idx} > 1.0) { uv${idx}.x /= ar${idx}; } else { uv${idx}.y *= ar${idx}; }`)
      ctx.addRaw(`uv${idx}.y = -uv${idx}.y;`)
      ctx.addRaw(`uv${idx} = uv${idx} * 0.5 + 0.5;`)
      return ctx.addStatement(`texture(${sampler}, fract(uv${idx}))`)
    })
  }
  addNodeFunction('tex', tex)

  // This player's previous frame, sampled at the incoming value's xy. Every use shares one slot.
  let pxprev = (args, e, b, state, evalRecurse) => {
    let blur = args !== undefined && args !== null ? args.blur : undefined
    return makeShaderNode((input, ctx) => {
      let slot = (marker) => {
        let i = ctx.textures.findIndex(t => t.texture === marker)
        return i >= 0 ? 'u_vstex' + i : ctx.addTexture(marker)
      }
      let sampler = slot(feedback.marker)
      ctx.addFunction(feedback.helper.name, feedback.helper.source)
      if (blur === undefined) { return ctx.addStatement(`l_pxprev(${sampler}, ${input})`) }
      let pyramid = slot(feedback.pyramidMarker)
      ctx.addFunction(srgb2linHelper.name, srgb2linHelper.source)
      ctx.addFunction(lin2srgbHelper.name, lin2srgbHelper.source)
      ctx.addFunction(feedback.lodHelper.name, feedback.lodHelper.source)
      return ctx.addStatement(`l_pxprevlod(${sampler}, ${pyramid}, ${input}, ${ctx.addUniform(blur)}.x)`)
    })
  }
  addNodeFunction('pxprev', pxprev)

  // What pxprev reads back next frame: the value at this point in the chain rather than the output.
  // Only the first pxrec records, so lit effects chained after one another all light from the scene
  // rather than from each other's output, which would feed back.
  let pxrec = (args, e, b, state, evalRecurse) => makeShaderNode((input, ctx) => {
    if (ctx.records) { return input }
    ctx.records = true
    ctx.addRaw(`l_rec = ${input};`)
    return input
  })
  addNodeFunction('pxrec', pxrec)

  // Look the incoming value up in a texture generated by sampling an expression over the unit
  // domain: tex1d on x, tex2d on xy, tex3d on xyz. The size is structural (a literal in the source).
  // Coordinates map onto texel centres so 0 and 1 land exactly on the first and last texel.
  let lookupExpr = (input, channel, size) => `(clamp((${input}).${channel}, 0.0, 1.0)*${(size-1).toFixed(1)} + 0.5)/${size.toFixed(1)}`
  let lutNode = (t, dims, size) => {
    return makeShaderNode((input, ctx) => {
      let sampler = ctx.addTexture(t, dims === 3 ? 'sampler3D' : 'sampler2D')
      let coords = components.slice(0, dims).map(c => lookupExpr(input, c, size))
      if (dims === 1) { coords.push('0.5') } // A 1d lut is a size x 1 texture: sample down its middle
      return ctx.addStatement(`texture(${sampler}, vec${dims === 3 ? 3 : 2}(${coords.join(', ')}))`)
    })
  }
  let lut = (dims) => (args, e, b, state, evalRecurse) => {
    let size = resolveSize(evalRecurse(args.size, e, b), dims)
    // Sampled and uploaded at event time: build must stay a pure string emitter
    return lutNode(lutTexture(args.value, dims, size, e, b), dims, size)
  }
  let tex1d = lut(1)
  let tex2d = lut(2)
  let tex3d = lut(3)
  addNodeFunction('tex1d', tex1d)
  addNodeFunction('tex2d', tex2d)
  addNodeFunction('tex3d', tex3d)

  // A colour ramp: evenly spaced stops, mixed in linear light, indexed by the x channel, so
  // px=sdstar>>pal{0,#408,red,1} runs black, purple, red, white. The stop count is structural, but
  // each stop is a uniform, so unlike tex1d the colours can animate. Each stop is resolved like a
  // mul/add/set param: it may be a node (pal{0,tex{'mask.png'},1}), while a call with a value of its
  // own (pal{0,rand,1}) keeps it.
  let palStops = (args, e, b, evalRecurse) => {
    let stops = []
    for (let i = 0; args['value'+(i||'')] !== undefined; i++) {
      let ast = args['value'+(i||'')]
      // A colour or map literal is already the value (though a chain inside it still builds into
      // the shader); anything else is an expression to resolve
      let isObject = typeof ast === 'object' && ast !== null
      let value = !isObject ? paramChain(ast, e, b, evalRecurse, true)
        : isShaderNode(ast) ? ast : mapNode(ast, e, b, evalRecurse)
      stops.push({ ast: ast, node: isShaderNode(value) ? value : undefined })
    }
    return stops
  }
  let pal = (args, e, b, state, evalRecurse) => {
    let stops = palStops(args, e, b, evalRecurse)
    return makeShaderNode((input, ctx) => {
      // A node stop builds from the same input pal itself sees; anything else becomes a uniform
      // from its raw AST, so it is re-evaluated per frame
      let stopExpr = (s) => s.node !== undefined ? `(${s.node.build(input, ctx)})` : ctx.addUniform(s.ast)
      if (stops.length === 0) { return ctx.addStatement(input) } // No stops: nothing to look up
      if (stops.length === 1) { return ctx.addStatement(stopExpr(stops[0])) } // One stop: flat colour
      let n = stops.length
      ctx.addFunction(srgb2linHelper.name, srgb2linHelper.source)
      ctx.addFunction(lin2srgbHelper.name, lin2srgbHelper.source)
      let linExpr = (s) => `l_srgb2lin(${stopExpr(s)})`
      // Stop k fades in over t running k-1 to k, so with t spanning 0 to n-1 each segment is its own
      // mix and the ends clamp flat
      let t = ctx.addStatement(`vec4(clamp((${input}).x, 0.0, 1.0) * ${(n-1).toFixed(1)})`)
      let out = linExpr(stops[0])
      for (let k = 1; k < n; k++) {
        out = ctx.addStatement(`mix(${out}, ${linExpr(stops[k])}, clamp(${t} - ${(k-1).toFixed(1)}, 0.0, 1.0))`)
      }
      return ctx.addStatement(`l_lin2srgb(${out})`)
    })
  }
  addNodeFunction('pal', pal)

  // Texture source for tex{}: webcam{'label'} or webcam{2}, with optional width/height/fps.
  // The mode params are evaluated rather than passed on as asts, both so they reach getUserMedia as
  // numbers and so that editing one on a live line reopens the camera in the new mode.
  let webcamSource = (args, e, b) => {
    let device = args.value !== undefined ? args.value : args.device
    return {
      isVisualTextureSource: true,
      acquire: () => webcam.acquireTexture(device,
        evalParamFrame(args.width, e, b),
        evalParamFrame(args.height, e, b),
        evalParamFrame(args.fps, e, b)),
    }
  }
  addVarFunction('webcam', webcamSource)

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let mockCtx = () => {
    let ctx = { statements: [], uniforms: [], textures: [], functions: [], rootInput: 'v0' }
    ctx.addStatement = (expr) => { ctx.statements.push(expr); return 'v' + ctx.statements.length }
    ctx.addUniform = (ast) => { ctx.uniforms.push(ast); return 'u_vs' + (ctx.uniforms.length-1) }
    ctx.addTexture = (tex, sampler) => { ctx.textures.push({texture:tex, sampler:sampler||'sampler2D'}); return 'u_vstex' + (ctx.textures.length-1) }
    ctx.addFunction = (name, source) => { if (!ctx.functions.some(f => f.name === name)) { ctx.functions.push({name:name, source:source}) } return name }
    return ctx
  }

  let ast = () => 0.5
  // Node functions take (args, event, beat, state, evalRecurse). Only the args and the recursive
  // eval matter here: it is what reads the channels off a param that isn't already a literal
  let ev = (v) => typeof v === 'function' ? v() : v
  let node = (fn, args) => fn(args, undefined, undefined, undefined, ev)

  let ctx = mockCtx()
  assert('v0', node(id, {}).build('v0', ctx))
  assert([], ctx.statements) // Passes its input straight through, emitting nothing at all
  assert(true, node(id, {})._implicitInput) // Marked as the chain seed, so >> knows it can withhold it

  // uv ignores the value flowing into it and gives the one the whole chain started with, emitting
  // nothing at all: the seed is in scope for the whole shader
  ctx = mockCtx()
  assert('v0', node(uv, {}).build('v3', ctx))
  assert([], ctx.statements)
  assert(undefined, node(uv, {})._implicitInput) // A value in its own right, not the chain seed

  ctx = mockCtx()
  assert('v1', node(mul, {value:ast}).build('v0', ctx))
  assert(['v0 * u_vs0'], ctx.statements)
  assert(true, ctx.uniforms[0] === ast) // Raw AST registered, so the param stays animatable

  ctx = mockCtx()
  assert('v1', node(add, {value:ast}).build('v0', ctx))
  assert(['v0 + u_vs0'], ctx.statements)
  assert(true, ctx.uniforms[0] === ast)

  ctx = mockCtx()
  node(add, {}).build('v0', ctx)
  assert(['v0 + u_vs0'], ctx.statements)
  assert(0, ctx.uniforms[0]) // No arg is neutral: add 0, not toVec4's missing-uniform fallback of 1

  ctx = mockCtx()
  node(mul, {}).build('v0', ctx)
  assert(['v0 * u_vs0'], ctx.statements)
  assert(undefined, ctx.uniforms[0]) // For mul the missing-uniform fallback of 1 is itself neutral

  // Named channels: only the named ones are touched, and each gets its own uniform so it animates
  // independently of the others
  ctx = mockCtx()
  assert('v1', node(set, {u:ast}).build('v0', ctx))
  assert(['vec4(u_vs0.x, (v0).y, (v0).z, (v0).w)'], ctx.statements)
  assert(true, ctx.uniforms[0] === ast) // Raw AST again, so a named channel stays animatable

  let ast2 = () => 0.25
  ctx = mockCtx()
  node(set, {y:ast, a:ast2}).build('v0', ctx)
  assert(['vec4((v0).x, u_vs0.y, (v0).z, u_vs1.w)'], ctx.statements) // Uniforms allocated in channel order
  assert(true, ctx.uniforms[0] === ast)
  assert(true, ctx.uniforms[1] === ast2)

  ctx = mockCtx()
  node(set, {s:ast, t:ast, p:ast, q:ast}).build('v0', ctx) // Every channel named, one shared AST
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, u_vs0.w)'], ctx.statements)
  assert(1, ctx.uniforms.length)

  // A positional value's own keys say which channels it touches; a colour literal parses to just
  // such an object, eg #.f.. is {g:1}
  ctx = mockCtx()
  node(set, {value:{g:1}}).build('v0', ctx)
  assert(['vec4((v0).x, u_vs0.y, (v0).z, (v0).w)'], ctx.statements)
  assert({g:1}, ctx.uniforms[0])

  ctx = mockCtx()
  node(set, {value:{g:1,a:1}}).build('v0', ctx) // #.f. is 3 digit, so it forces alpha too
  assert(['vec4((v0).x, u_vs0.y, (v0).z, u_vs0.w)'], ctx.statements)

  // An hsv or lab colour names r, g and b whatever its own keys are: s and v are its saturation
  // and value, not the x and y channels, and alpha is left alone unless it says otherwise
  ctx = mockCtx()
  node(set, {value:{h:1/3}}).build('v0', ctx)
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, (v0).w)'], ctx.statements)
  ctx = mockCtx()
  node(set, {value:{h:1/3,s:1/2,v:1}}).build('v0', ctx)
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, (v0).w)'], ctx.statements)
  ctx = mockCtx()
  node(set, {value:{h:1/3,a:1/2}}).build('v0', ctx)
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, u_vs0.w)'], ctx.statements)
  ctx = mockCtx()
  node(mul, {value:{labh:0}}).build('v0', ctx)
  assert(['vec4((v0).x * u_vs0.x, (v0).y * u_vs0.y, (v0).z * u_vs0.z, (v0).w)'], ctx.statements)

  // A colour with a chain in one of its components is converted in the shader instead of on the
  // CPU, and still masks the same channels
  let chanNode = () => makeShaderNode((input, c) => c.addStatement(`vec4((${input}).x)`)) // as id.u builds
  ctx = mockCtx()
  node(set, {value:{h:chanNode()}}).build('v0', ctx)
  assert(['vec4((v0).x)', 'vec4(l_hsv2rgb((v1).x, 1.0, 1.0), 1.0)', 'vec4((v2).x, (v2).y, (v2).z, (v0).w)'], ctx.statements)
  assert(['l_hsv2rgb'], ctx.functions.map(f => f.name))
  assert(0, ctx.uniforms.length) // Nothing left for a uniform to carry

  // The subparam spelling means the same thing, and generates the same source
  ctx = mockCtx()
  node(set, {h:chanNode()}).build('v0', ctx)
  assert(['vec4((v0).x)', 'vec4(l_hsv2rgb((v1).x, 1.0, 1.0), 1.0)', 'vec4((v2).x, (v2).y, (v2).z, (v0).w)'], ctx.statements)
  ctx = mockCtx()
  node(set, {h:1/3, s:1/2}).build('v0', ctx) // A constant colour still goes through one uniform
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, (v0).w)'], ctx.statements)
  assert([], ctx.functions)
  ctx = mockCtx()
  node(mul, {labh:0, l:1/2}).build('v0', ctx)
  assert(['vec4((v0).x * u_vs0.x, (v0).y * u_vs0.y, (v0).z * u_vs0.z, (v0).w)'], ctx.statements)

  ctx = mockCtx() // Without an h or a labh, s and v are still the x and y channels
  node(set, {s:1/2}).build('v0', ctx)
  assert(['vec4(u_vs0.x, (v0).y, (v0).z, (v0).w)'], ctx.statements)
  ctx = mockCtx() // and a channel that isn't part of the colour still applies on top of one
  node(set, {h:1/3, w:1/2}).build('v0', ctx)
  assert(['vec4(u_vs0.x, u_vs0.y, u_vs0.z, u_vs1.w)'], ctx.statements)

  ctx = mockCtx()
  node(set, {value:ast}).build('v0', ctx)
  assert(['u_vs0'], ctx.statements) // A value with no channels in it replaces the lot
  ctx = mockCtx()
  node(set, {}).build('v0', ctx)
  assert(['v0'], ctx.statements) // Nothing named at all: pass through

  ctx = mockCtx()
  node(set, {value:{r:1}, g:ast}).build('v0', ctx) // A named channel wins over the positional value
  assert(['vec4(u_vs0.x, u_vs1.y, (v0).z, (v0).w)'], ctx.statements)
  assert({r:1}, ctx.uniforms[0]) // Positional uniform first, so the source is deterministic
  assert(true, ctx.uniforms[1] === ast)

  // add/mul leave the channels their param doesn't name alone
  ctx = mockCtx()
  node(add, {value:{x:0.1}}).build('v0', ctx)
  assert(['vec4((v0).x + u_vs0.x, (v0).y, (v0).z, (v0).w)'], ctx.statements) // Not alpha
  ctx = mockCtx()
  node(mul, {value:{x:2}}).build('v0', ctx)
  assert(['vec4((v0).x * u_vs0.x, (v0).y, (v0).z, (v0).w)'], ctx.statements) // y and z untouched
  ctx = mockCtx()
  node(add, {u:ast}).build('v0', ctx)
  assert(['vec4((v0).x + u_vs0.x, (v0).y, (v0).z, (v0).w)'], ctx.statements)
  assert(1, ctx.uniforms.length) // No pointless +0 uniforms for the untouched channels

  // A channel's value can be a visual node instead of a param: it builds from the same incoming
  // value the node it belongs to sees, and the matching channel of its result is taken
  let {swizzleShaderNode} = require('draw/visualsynth/shader-node')
  let swapUV = () => swizzleShaderNode(passthroughShaderNode(), 'vu') // As `in.vu` evaluates to
  ctx = mockCtx()
  node(set, {u:swapUV()}).build('v0', ctx)
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', 'vec4((v2).x, (v0).y, (v0).z, (v0).w)'], ctx.statements)
  assert(0, ctx.uniforms.length) // A node is built, not made a uniform

  ctx = mockCtx()
  node(set, {u:swapUV(), v:ast}).build('v0', ctx) // A node channel and an ordinary param channel
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', 'vec4((v2).x, u_vs0.y, (v0).z, (v0).w)'], ctx.statements)
  assert(true, ctx.uniforms[0] === ast) // The other channel still animates

  ctx = mockCtx()
  node(mul, {value:swapUV()}).build('v0', ctx) // A node as the whole param: eg mul{tex{'mask.png'}}
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', 'v0 * (v2)'], ctx.statements)
  ctx = mockCtx()
  node(add, {value:swapUV()}).build('v0', ctx)
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', 'v0 + (v2)'], ctx.statements)
  ctx = mockCtx()
  node(set, {value:swapUV()}).build('v0', ctx)
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', '(v2)'], ctx.statements)

  // An arg shared by two channels is evaluated and built once
  ctx = mockCtx()
  let shared = swapUV()
  node(set, {u:shared, v:shared}).build('v0', ctx)
  assert(['v0', 'vec4((v1).y, (v1).x, (v1).z, (v1).w)', 'vec4((v2).x, (v2).y, (v0).z, (v0).w)'], ctx.statements)

  // The same expression must always generate the same source: the program cache is keyed on it
  let build = () => { let c = mockCtx(); node(set, {value:{b:1}, x:ast}).build('v0', c); return c.statements.join('') }
  assert(build(), build())
  let buildNode = () => { let c = mockCtx(); node(set, {u:swapUV(), g:ast}).build('v0', c); return c.statements.join('') }
  assert(buildNode(), buildNode())

  // Lookup textures. The incoming channels index the lut, clamped, and mapped onto texel centres so
  // the sampled expression's 0 and 1 land exactly on the first and last texel
  let stubLut = {tex:'stub'}
  ctx = mockCtx()
  assert('v1', lutNode(stubLut, 1, 4).build('v0', ctx))
  assert(['texture(u_vstex0, vec2((clamp((v0).x, 0.0, 1.0)*3.0 + 0.5)/4.0, 0.5))'], ctx.statements)
  assert('sampler2D', ctx.textures[0].sampler) // A 1d lut is a size x 1 2d texture: WebGL has no 1d textures
  assert(true, ctx.textures[0].texture === stubLut)

  ctx = mockCtx()
  lutNode(stubLut, 2, 4).build('v0', ctx)
  assert(['texture(u_vstex0, vec2((clamp((v0).x, 0.0, 1.0)*3.0 + 0.5)/4.0, (clamp((v0).y, 0.0, 1.0)*3.0 + 0.5)/4.0))'], ctx.statements)
  assert('sampler2D', ctx.textures[0].sampler)

  ctx = mockCtx()
  lutNode(stubLut, 3, 2).build('v0', ctx)
  assert(['texture(u_vstex0, vec3((clamp((v0).x, 0.0, 1.0)*1.0 + 0.5)/2.0, (clamp((v0).y, 0.0, 1.0)*1.0 + 0.5)/2.0, (clamp((v0).z, 0.0, 1.0)*1.0 + 0.5)/2.0))'], ctx.statements)
  assert('sampler3D', ctx.textures[0].sampler) // Only a 3d lut needs the 3d sampler

  // The size is baked in, so a different size is a different program, and the source stays
  // byte-identical for the same size: the program cache is keyed on it
  let buildLut = (size) => { let c = mockCtx(); lutNode(stubLut, 1, size).build('v0', c); return c.statements.join('') }
  assert(buildLut(8), buildLut(8))
  assert(true, buildLut(8) !== buildLut(16))

  // pal{}: a ramp of evenly spaced colour stops. Only the count is structural — it is baked in as
  // the scale on t and the offset on each segment — so the stops themselves stay uniforms and can
  // animate, which is the difference from a lut.
  ctx = mockCtx()
  assert('v3', node(pal, {value:0, value1:1}).build('v0', ctx))
  assert([
    'vec4(clamp((v0).x, 0.0, 1.0) * 1.0)',
    'mix(l_srgb2lin(u_vs0), l_srgb2lin(u_vs1), clamp(v1 - 0.0, 0.0, 1.0))',
    'l_lin2srgb(v2)', // Stops blend in linear light, not in their sRGB encoding
  ], ctx.statements)
  assert(['l_srgb2lin', 'l_lin2srgb'], ctx.functions.map(f => f.name))
  assert([0, 1], ctx.uniforms) // Each stop keeps its own raw AST, so it is re-evalled per frame

  // Four stops: three segments, t spanning 0 to 3, each stop faded in over one of them
  ctx = mockCtx()
  node(pal, {value:0, value1:{r:1}, value2:{g:1}, value3:1}).build('v0', ctx)
  assert([
    'vec4(clamp((v0).x, 0.0, 1.0) * 3.0)',
    'mix(l_srgb2lin(u_vs0), l_srgb2lin(u_vs1), clamp(v1 - 0.0, 0.0, 1.0))',
    'mix(v2, l_srgb2lin(u_vs2), clamp(v1 - 1.0, 0.0, 1.0))',
    'mix(v3, l_srgb2lin(u_vs3), clamp(v1 - 2.0, 0.0, 1.0))',
    'l_lin2srgb(v4)',
  ], ctx.statements)

  // One stop is a flat colour, and no stops at all passes the value through: neither needs a t
  ctx = mockCtx()
  assert('v1', node(pal, {value:{r:1}}).build('v0', ctx))
  assert(['u_vs0'], ctx.statements)
  assert([], ctx.functions) // A flat colour needs no round trip through linear light
  ctx = mockCtx()
  assert('v1', node(pal, {}).build('v0', ctx))
  assert(['v0'], ctx.statements)

  // A stop may be a node, and it builds from the same input pal itself sees rather than chaining
  ctx = mockCtx()
  node(pal, {value:0, value1:swapUV(), value2:1}).build('v0', ctx)
  assert([
    'vec4(clamp((v0).x, 0.0, 1.0) * 2.0)',
    'v0', // The pass-through the swizzle reads: the node stop sees v0, the same input pal does
    'vec4((v2).y, (v2).x, (v2).z, (v2).w)',
    'mix(l_srgb2lin(u_vs0), l_srgb2lin((v3)), clamp(v1 - 0.0, 0.0, 1.0))',
    'mix(v4, l_srgb2lin(u_vs1), clamp(v1 - 1.0, 0.0, 1.0))',
    'l_lin2srgb(v5)',
  ], ctx.statements)
  assert([0, 1], ctx.uniforms)

  // Deterministic, and a different stop count is a different program: the cache is keyed on it
  let buildPal = (args) => { let c = mockCtx(); node(pal, args).build('v0', c); return c.statements.join('') }
  assert(buildPal({value:0, value1:{r:1}, value2:1}), buildPal({value:0, value1:{r:1}, value2:1}))
  assert(true, buildPal({value:0, value1:1}) !== buildPal({value:0, value1:{r:1}, value2:1}))

  // End to end: an arithmetic expression compiles to the same shader as the >> form it reads like,
  // because the call at its head takes the incoming pixel value (expressionHead in connectOp.js).
  // Both spellings are parsed and evalled here exactly as a px param is, seed and all.
  require('functions/maths') // Side-effect: register floor/sin, used below
  require('predefined-vars').apply(require('vars').all())
  let parseExpression = require('expression/parse-expression')
  let {evalParamEvent} = require('player/eval-param')
  let {buildSource} = require('draw/visualsynth/codegen')
  let pxSource = (text) => buildSource(evalParamEvent(parseExpression('id>>'+text), {idx:0,count:0})).source
  assert(pxSource('floor{1/8}>>add{1/2}'), pxSource('floor{1/8}+1/2'))
  assert(pxSource('sin>>add{1/4}'), pxSource('sin+1/4'))
  // mul{#0f0} takes the masked-channel path where * does not, so these two are equivalent rather
  // than identical: what matters is that sin is applied to the incoming value (v1, the pass-through
  // of v0 that any piped call is handed) rather than being called with nothing
  assert(true, pxSource('sin*#0f0').includes('sin(v1)'))
  // lin/srgb pipe bare and nest, and declare their helper once
  assert(true, pxSource('lin').includes('l_srgb2lin(v1)'))
  assert(1, pxSource('srgb{lin{id}+lin{uv}}').split('vec4 l_srgb2lin(').length - 1)
  assert(true, pxSource('srgb{lin{id}+lin{uv}}').includes('l_lin2srgb('))

  // A chain nested inside another one is seeded like any other, so the call at its head takes the
  // incoming value (expressionHead walks >> too). Bracketing a chain changes nothing.
  assert(pxSource('floor{1/8}>>add{1/2}'), pxSource('(floor{1/8}>>add{1/2})'))

  // channels{}: each channel is splatted in on its own, the arg's expression runs on it, and the
  // matching component comes back out. Untouched channels are read straight off the input.
  let src = pxSource('channels{sin{id*2}}')
  assert(true, src.includes('vec4((v0).x)')) // Channel 0 splatted across all four
  assert(true, src.includes('sin(')) // The expression compiled in
  assert(true, /vec4\(\(v\d+\)\.x, \(v0\)\.y, \(v0\)\.z, \(v0\)\.w\)/.test(src)) // Recombined; the other three pass through
  assert(false, src.includes('vec4((v0).y)')) // No arg for them, so nothing emitted for them either

  // An arg follows the same rules a px value does, because it is resolved through >> from the chain
  // seed: a bare call takes the channel, and an arithmetic expression feeds the call at its head
  // (both of which would otherwise compile to nothing at all, having been called with no value)
  src = pxSource('channels{sin}')
  assert(true, src.includes('vec4((v0).x)') && src.includes('sin('))
  src = pxSource('channels{floor{1/8}+1/2}')
  assert(true, src.includes('vec4((v0).x)') && src.includes('floor('))
  assert(pxSource('channels{floor{1/8}>>add{1/2}}'), src) // The >> spelling of the same thing
  src = pxSource('channels{id^2}') // And an expression naming the channel with id
  assert(true, src.includes('vec4((v0).x)') && src.includes('pow('))

  src = pxSource('channels{sin{id},sin{id}}') // Two channels mapped, each with its own splat
  assert(2, (src.match(/sin\(/g) || []).length)
  assert(true, src.includes('vec4((v0).x)') && src.includes('vec4((v0).y)'))
  assert(true, /vec4\(\(v\d+\)\.x, \(v\d+\)\.y, \(v0\)\.z, \(v0\)\.w\)/.test(src))

  src = pxSource('channels{g:sin{id}}') // Named channel: only that one is touched
  assert(true, src.includes('vec4((v0).y)'))
  assert(true, /vec4\(\(v0\)\.x, \(v\d+\)\.y, \(v0\)\.z, \(v0\)\.w\)/.test(src))
  assert(pxSource('channels{g:sin{id}}'), pxSource('channels{value1:sin{id}}')) // Same slot either way

  src = pxSource('channels{1/2}') // Not visual: a constant is a literal
  assert(true, /vec4\(vec4\(0\.5\)\.x, \(v0\)\.y, \(v0\)\.z, \(v0\)\.w\)/.test(src))
  assert(true, /vec4\(u_vs0\.x, \(v0\)\.y, \(v0\)\.z, \(v0\)\.w\)/.test(pxSource('channels{time}'))) // and anything else is a uniform, so it still animates
  assert(false, src.includes('sin(')) // Nothing else compiled in

  assert(pxSource('set{}'), pxSource('channels{}')) // No args at all: straight through, as set{} is

  assert(pxSource('channels{sin{id},g:id^2}'), pxSource('channels{sin{id},g:id^2}')) // Deterministic: the program cache is keyed on the source

  // A param that is a chain must cost what the same chain costs written bare. This only shows
  // through a user defined function with repeated references (see ownEvent).
  let uniformCount = (source) => (source.match(/^uniform vec4 /gm) || []).length
  let userVars = require('vars').all()
  userVars['dup2'] = parseExpression('{q}->min{q.x+q.y, q.x-q.y}') // Names its arg four times
  assert(4, uniformCount(pxSource('mul{time}>>mul{time*2}>>mul{time*3}>>mul{time*4}'))) // uniformCount itself
  assert(0, uniformCount(pxSource('mul{1}>>mul{2}>>mul{3}>>mul{4}'))) // Constants are literals, not uniforms
  let bare = pxSource('dup2{id*2}')
  assert(uniformCount(bare), uniformCount(pxSource('set{v:dup2{id*2}}'))) // As a set param
  assert(uniformCount(bare), uniformCount(pxSource('mul{dup2{id*2}}'))) // and as a mul param
  assert(uniformCount(bare), uniformCount(pxSource('add{dup2{id*2}}'))) // and an add param
  assert(pxSource('set{v:dup2{id*2}}'), pxSource('set{v:dup2{id*2}}')) // Still byte identical: the cache key
  // Nesting compounds it, so a function calling a function is the case that actually bites
  userVars['dup4'] = parseExpression('{p}->min{dup2{p*2}, dup2{p/2}}')
  assert(uniformCount(pxSource('dup4{id}')), uniformCount(pxSource('set{v:dup4{id}}')))
  assert(pxSource('set{v:dup4{id}}'), pxSource('set{v:dup4{id}}'))
  // `let` resolves its bound expression the same way and had the same fault
  // (expression/let-node.js), so it is covered here too, where the helpers already exist
  assert(uniformCount(bare), uniformCount(pxSource("let{'a', dup2{id*2}}")))
  assert(uniformCount(pxSource('dup4{id}')), uniformCount(pxSource("let{'a', dup4{id}}")))
  assert(pxSource("let{'a', dup2{id*2}}"), pxSource("let{'a', dup2{id*2}}")) // and deterministic
  delete userVars['dup2']
  delete userVars['dup4']

  // A value threaded into many places costs one uniform, not one per reference (codegen.js).
  userVars['seed1'] = parseExpression('{in:id, s:0} -> pxhash{in, s}')
  userVars['seed4'] = parseExpression('{in:id, s:0} -> pxhash{in, s} + pxhash{in, s} + pxhash{in, s} + pxhash{in, s}')
  assert(0, uniformCount(pxSource('seed1'))) // A constant default is a literal, however deep it is threaded
  assert(0, uniformCount(pxSource('seed4')))
  assert(pxSource('seed4'), pxSource('seed4')) // and still byte identical: the cache key
  assert(0, uniformCount(pxSource('seed4{2}'))) // However the arg arrives
  assert(1, uniformCount(pxSource('seed1{time}')))
  assert(1, uniformCount(pxSource('seed4{time}'))) // An animated one shares too: it is one expression

  // Through parallel, where the repeats are the thing that multiplied it. The index-dependent arg
  // still gets a uniform per repeat: 2^i is an expression rather than a constant, so it is not folded.
  userVars['seedoct'] = parseExpression('{in:id, s:time} -> parallel{{i} -> pxhash{in*(2^i), s}, 4}')
  assert(5, uniformCount(pxSource('seedoct'))) // One shared seed, plus 2^i once per octave
  assert(pxSource('seedoct'), pxSource('seedoct'))
  userVars['seedoct8'] = parseExpression('{in:id, s:time} -> parallel{{i} -> pxhash{in*(2^i), s}, 8}')
  assert(9, uniformCount(pxSource('seedoct8'))) // Twice the octaves, still one seed

  // The same goes for a literal written once inside a function and reached once per call: it cannot
  // read the call context, so it means the same thing wherever it turns up. These are the lattice
  // offsets, 28 of them in the Fire chain for four distinct literals.
  userVars['off'] = parseExpression('{q:id} -> pxhash{q+{x:1,w:0}}')
  assert(0, uniformCount(pxSource('off'))) // Now a literal outright
  assert(0, uniformCount(pxSource('off{id} + off{id*2}')))
  delete userVars['seed1']
  delete userVars['seed4']
  delete userVars['seedoct']
  delete userVars['seedoct8']
  delete userVars['off']

  // uv: the value the whole chain started with, still reachable once nodes downstream have
  // replaced the value flowing through them. At the head of a chain it is exactly what id is.
  assert(pxSource('uv'), pxSource('id'))
  assert(true, pxSource('uv').includes('fragColor = v0;')) // And neither emits anything at all

  // id is the audio identity when evaluated for an audio player
  {
    let {isConnectable} = require('play/nodes/connect')
    let idFor = (player) => evalParamEvent(parseExpression('id*2'), {idx:0,count:0,_player:player})
    assert(true, isConnectable(idFor({visual:false})))
    assert(false, isShaderNode(idFor({visual:false})))
    assert(true, isShaderNode(idFor({visual:true})))
    assert(true, isShaderNode(idFor(undefined)))
  }

  src = pxSource('mul{2}>>mul{y:uv.v}') // The coordinates, not the multiplied value
  assert(true, src.includes('vec4 v1 = v0 * vec4(2.0);'))
  assert(true, src.includes('vec4 v2 = vec4((v0).y);')) // Read off the seed
  assert(false, src.includes('vec4((v1).y);')) // Not off what is coming down the chain
  assert(true, src.includes('vec4 v3 = vec4((v1).x, (v1).y * (v2).y, (v1).z, (v1).w);'))

  // It works anywhere an expression does, so a 0 to 1 ramp is uv.v/2+1/2
  src = pxSource('pxhash>>mul{uv.v/2+1/2}')
  assert(true, src.includes('vec4((v0).y)') && src.includes('l_pxhash('))

  // And inside a channels{} arg it is still the whole chain's coordinates, where id there is the
  // one channel: that is the whole point of having it
  src = pxSource('mul{2}>>channels{g:uv.u}')
  assert(true, src.includes('vec4((v1).y)')) // The channel splatted in, off the chain value
  assert(true, src.includes('vec4((v0).x)')) // uv, off the seed

  assert(pxSource('mul{y:uv.v}'), pxSource('mul{y:uv.v}')) // Deterministic: the program cache is keyed on the source

  // pxhash: a per pixel hash of the value coming down the chain, declared as a helper function and
  // called on the incoming value. Random rgb with the incoming alpha kept, as dot does.
  let declarations = (src, name) => (src.match(new RegExp('vec4 '+name+'\\(vec4 p, vec4 s\\)', 'g')) || []).length
  src = pxSource('pxhash')
  assert(true, src.includes('vec4 v2 = vec4(l_pxhash(v1, vec4(0.0)).rgb, (v1).a);'))
  assert(1, declarations(src, 'l_pxhash'))
  assert(true, src.indexOf('vec4 l_pxhash(') < src.indexOf('void main()')) // Declared before it is called
  assert(pxSource('id>>pxhash'), src) // Writing the chain seed out changes nothing, as ever

  // The argument form has the value already, so it is not piped one: no pass-through, and it hashes
  // the incoming value directly
  assert(true, pxSource('pxhash{id}').includes('vec4 v1 = vec4(l_pxhash(v0, vec4(0.0)).rgb, (v0).a);'))
  src = pxSource('pxhash{id*3}') // And it can hash an expression of the incoming value
  assert(true, src.includes('vec4 v1 = v0 * vec4(3.0);') && src.includes('l_pxhash(v1, vec4(0.0))'))

  // Quantise the coordinates first for blocky noise: the floor comes before the hash. Compared
  // within main, since the helper's own declaration necessarily comes before all of it
  let body = (s) => s.slice(s.indexOf('void main()'))
  src = body(pxSource('floor{1/8}>>pxhash'))
  assert(true, src.indexOf('floor(v1 / vec4(0.125))') < src.indexOf('l_pxhash('))

  // An animated seed becomes a uniform; a constant one, or none, is a literal
  assert(true, pxSource('pxhash{seed:time}').includes('l_pxhash(v1, u_vs0)'))
  assert(true, pxSource('pxhash{seed:2}').includes('l_pxhash(v1, vec4(2.0))'))
  assert(pxSource('pxhash{seed:2}'), pxSource('id>>pxhash{2}')) // Named or second positional: same slot
  assert(true, pxSource('pxhash') !== pxSource('pxhash{seed:2}'))

  // Used twice the helper is still declared once; the two hashes each get their own call
  src = pxSource('pxhash>>pxhash')
  assert(1, declarations(src, 'l_pxhash'))
  assert(2, (src.match(/l_pxhash\(v\d+,/g) || []).length)

  // pxhashf is the same node with the cheaper hash, and the two coexist
  assert(true, pxSource('pxhashf').includes('vec4 v2 = vec4(l_pxhashf(v1, vec4(0.0)).rgb, (v1).a);'))
  src = pxSource('pxhash+pxhashf{id}')
  assert(1, declarations(src, 'l_pxhash'))
  assert(1, declarations(src, 'l_pxhashf'))

  // A param is a px chain in its own right, so a call that was not given a value of its own takes
  // the incoming one: the bare mul{pxhash} is the per pixel multiply, and so are the two spellings
  // that had to say so explicitly. A named arg leaves the value slot free, so seeding it is right.
  assert(true, pxSource('mul{pxhash{id}}').includes('vec4 v1 = vec4(l_pxhash(v0, vec4(0.0)).rgb, (v0).a);'))
  assert(true, pxSource('mul{pxhash}').includes('l_pxhash('))
  assert(true, pxSource('mul{pxhash{seed:2}}').includes('l_pxhash('))
  assert(true, pxSource('mul{id>>pxhash}').includes('l_pxhash('))
  assert(true, pxSource('mul{sin}').includes('sin(')) // Any shader aware call, not just the node ones
  assert(true, pxSource('mul{id>>floor{1/8}}').includes('floor('))
  assert(true, pxSource('mul{floor{id,1/8}}').includes('floor('))

  // But a call that was given a value keeps it, so an ordinary animated scalar param still reads as
  // one: sin{time} is the sine of the time, not of the pixel. That is where a param slot parts
  // company with a chain head, which would take the value and shift time along to sin's second arg.
  src = pxSource('mul{sin{time}}')
  assert(false, src.includes('sin(')) // Evaluated, and the raw AST registered as a uniform
  assert(true, src.includes('vec4 v1 = v0 * u_vs0;'))
  assert(pxSource('mul{floor{1/8}}'), src) // Same for anything else with its value slot filled
  assert(pxSource('mul{rand}'), src) // And a call that isn't shader aware at all

  // A channels{} arg is a px chain in its own right, so a bare pxhash does take the channel there
  src = pxSource('channels{a:pxhash}')
  assert(true, src.includes('vec4 v1 = vec4((v0).w);') && src.includes('l_pxhash(v2, vec4(0.0))'))

  assert(pxSource('pxhash{seed:2}'), pxSource('pxhash{seed:2}')) // Deterministic: the program cache is keyed on the source

  // pal{} end to end. It is a node function, so >> composes it and the ramp reads the value coming
  // down the chain rather than an argument of its own.
  src = pxSource('pal{0,#408,red,1}')
  assert(true, src.includes('vec4 v1 = vec4(clamp((v0).x, 0.0, 1.0) * 3.0);'))
  assert(3, (src.match(/vec4 v\d+ = mix\(/g) || []).length) // One segment per gap between stops
  assert(1, (src.match(/uniform vec4 u_vs\d+;/g) || []).length) // Constant stops are literals; red is a lookup, so a uniform
  // A stop that can change is a uniform, so ramps of the same length with animated stops share a program
  assert(pxSource('pal{#f00,[0:1]l4}'), pxSource('pal{#f00,[0:2]l4}'))
  assert(true, pxSource('pal{#f00,#00f}') !== pxSource('pal{#0f0,#ff0}')) // where constant stops are in the source
  assert(true, pxSource('pal{#f00,#00f}') !== pxSource('pal{#f00,#0f0,#00f}'))
  // Piped, the ramp reads what the chain gives it, not the raw coordinate
  src = pxSource('sin>>pal{0,1}')
  assert(false, src.includes('clamp((v0).x'))
  assert(true, /clamp\(\(v\d+\)\.x, 0\.0, 1\.0\) \* 1\.0/.test(src))



  // pxfn{} end to end. The sub-chain is written into the shader once as a real GLSL function and
  // called wherever the value is used, where everything else in the system inlines at every use.
  let fnDecls = (src) => (src.match(/^vec4 l_fn\d+\(vec4 l_p\d+\) \{$/gm) || []).length
  let fnCalls = (src, i) => (src.match(new RegExp('l_fn'+(i||0)+'\\(', 'g')) || []).length - 1 // Less its declaration
  let stmtCount = (src) => (src.match(/vec4 v\d+ = (?!vec4\(fragCoord)/g) || []).length // Less the seed

  src = pxSource('pxfn{mul{2}}')
  assert(1, fnDecls(src))
  assert(1, fnCalls(src))
  assert(true, src.includes('vec4 l_fn0(vec4 l_p0) {\n  vec4 v1 = l_p0 * vec4(2.0);\n  return v1;\n}')) // The chain, as its body
  assert(true, src.includes('vec4 v2 = l_fn0(v0);')) // and a call in its place
  assert(true, src.indexOf('vec4 l_fn0(') < src.indexOf('void main()')) // Declared before it is called
  assert(pxSource('pxfn{mul{2}}'), pxSource('pxfn{mul{2}}')) // Deterministic: the program cache is keyed on the source

  // The arg is a px chain in its own right, resolved as a channels{} arg is, so a bare call takes
  // the incoming value and a chain written out inside it is seeded like any other
  assert(true, pxSource('pxfn{sin}').includes('vec4 v2 = sin(v1);')) // v1 being the pass-through of the parameter

  // notes{}: one loop over 16 slots, a header and two vec4s per slot, fields read off the slot
  let notesBuilt = buildSource(evalParamEvent(parseExpression('id>>notes{p1, {n}->id*n.age, past:2}'), {idx:0,count:0}))
  assert(33, notesBuilt.uniforms.length)
  assert(true, notesBuilt.source.includes('for (int l_i0 = 0; l_i0 < 16; l_i0++) {'))
  assert(true, notesBuilt.source.includes('vec4(u_vsa1[l_i0].x)'))
  assert(true, notesBuilt.source.includes('uniform vec4 u_vsa1[16];'))
  assert(pxSource('notes{p1, {n}->id*n.age}'), pxSource('notes{p1, {n}->id*n.age}')) // Deterministic
  assert({x:0, y:0, z:0, w:0}, evalParamFrame(notesBuilt.uniforms[0].ast, {}, 0)) // No such player: no notes
  assert(true, pxSource('notes{p1, {n}->id*n.on, fold:{a,v}->max{a,v}}').includes('l_i0 == 0 ?'))
  assert(true, pxSource('notes{p1, {n}->id*n.age, max:40}').includes('l_i0 < 40;'))
  assert(true, pxSource('notes{p1, {n}->id*n.age, max:1000}').includes('l_i0 < 64;'))
  assert(true, pxSource('notes{p1, {n}->id*n.age, max:0}').includes('l_i0 < 1;'))
  // A wrapper's own max param passed through, as lib/visual.limut's pianoroll does, despite max{} being a builtin
  userVars['notesmaxwrap'] = parseExpression('{player, max:16} -> notes{player, {n}->id*n.age, max:max}')
  let unpiped = (text) => buildSource(evalParamEvent(parseExpression(text), {idx:0,count:0})).source
  assert(true, unpiped('notesmaxwrap{p1, max:24}').includes('l_i0 < 24;'))
  assert(true, unpiped('notesmaxwrap{p1}').includes('l_i0 < 16;'))
  delete userVars['notesmaxwrap']
  assert(true, pxSource('pxfn{floor{1/8}>>add{1/2}}').includes('floor(v1 / vec4(0.125))'))
  assert(true, pxSource('pxfn{floor{1/8}+1/2}').includes('floor(v1 / vec4(0.125))')) // expressionHead reaches in too

  // A named user defined function is piped the value, and an inline lambda literal — the one thing
  // >> never pipes into — is called with it here instead
  userVars['half'] = parseExpression('{p}->p*2')
  assert(1, fnDecls(pxSource('pxfn{half}')))
  assert(pxSource('pxfn{half}'), pxSource('pxfn{{p}->p*2}'))
  delete userVars['half']

  // The headline: a sub-chain used at four different inputs is declared once and called four
  // times, where the inlined spelling writes its whole body out four times over
  userVars['inlined'] = parseExpression('dup2{id*2}')
  userVars['wrapped'] = parseExpression('pxfn{dup2{id*2}}')
  userVars['dup2'] = parseExpression('{q}->min{q.x+q.y, q.x-q.y}')
  let four = (name) => pxSource(`${name} + (id*2>>${name}) + (id*3>>${name}) + (id*4>>${name})`)
  let inl = four('inlined'), wrp = four('wrapped')
  assert(0, fnDecls(inl))
  assert([1, 4], [fnDecls(wrp), fnCalls(wrp)])
  assert([16, 29], [stmtCount(wrp), stmtCount(inl)]) // The body written once rather than four times
  assert([0, 0], [uniformCount(wrp), uniformCount(inl)]) // Its constants are literals either way
  assert(wrp, four('wrapped')) // and still byte identical: the cache key

  // Through parallel{}, which is the shape the octave sums in lib/visual.limut have: a repeat
  // resolves its own event with a callsite id of its own, so nothing is memoised across the repeats
  // and each one asks for a declaration of its own — and gets the first one back, because the bodies
  // say the same thing (codegen.js's shareBody). One declaration, one call per octave, against a
  // whole copy of the body per octave inlined. This is what takes fbm3 from 32 hashes to 4.
  userVars['wrappedbare'] = parseExpression('pxfn{dup2}')
  let octaves = (name) => pxSource(`parallel{{i} -> (id*(2^i))>>${name}, 4}`)
  let inlOct = octaves('dup2'), wrpOct = octaves('wrappedbare')
  assert(0, fnDecls(inlOct))
  assert([1, 4], [fnDecls(wrpOct), fnCalls(wrpOct)])
  // The body itself written once against once per octave, which is the whole point
  assert([1, 4], [(wrpOct.match(/min\(/g) || []).length, (inlOct.match(/min\(/g) || []).length])
  assert(true, stmtCount(wrpOct) < stmtCount(inlOct))
  assert(wrpOct, octaves('wrappedbare')) // and deterministic, as every repeat build must be
  // The bodies must agree about their uniform slots, and a constant is a literal, so a body carrying
  // one shares too. A body reading a value that really differs per repeat still cannot.
  assert(1, fnDecls(octaves('wrapped')))
  delete userVars['wrappedbare']
  delete userVars['inlined']
  delete userVars['wrapped']
  delete userVars['dup2']

  // uv reaches into a body, which is what the seed being hoisted to file scope is for. Only a
  // shader that declares a function pays for that: every other one generates what it always did.
  src = pxSource('pxfn{mul{uv}}')
  assert(true, src.includes('vec4 v0;\n')) // Declared at file scope
  assert(true, src.includes('void main() {\n  v0 = vec4(fragCoord, 0.0, 1.0);')) // and assigned, not redeclared
  assert(true, src.includes('vec4 v1 = l_p0 * (v0);')) // the parameter times the seed
  assert(false, pxSource('mul{uv}').includes('vec4 v0;\n'))
  assert(true, pxSource('mul{uv}').includes('vec4 v0 = vec4(fragCoord, 0.0, 1.0);'))

  // An arg that is not visual at all is handed back for >> to wrap into a uniform, as a
  // mul/add/set param is, rather than becoming a function with nothing in it
  src = pxSource('pxfn{2}')
  assert(0, fnDecls(src))
  assert(true, src.includes('fragColor = v1;') && src.includes('vec4 v1 = u_vs0;'))
  // and with no arg at all it warns and carries the chain through unchanged
  assert(true, node(pxfn, {})._implicitInput)
  assert(true, node(pxfn, undefined)._implicitInput)

  // pxprev samples at the incoming value, and every use shares one sampler slot and one helper
  ctx = mockCtx()
  node(pxprev, {}).build('v3', ctx)
  node(pxprev, {}).build('v4', ctx)
  assert(1, ctx.textures.length)
  assert(true, ctx.textures[0].texture === feedback.marker)
  assert(['l_pxprev'], ctx.functions.map(f => f.name))
  assert(['l_pxprev(u_vstex0, v3)', 'l_pxprev(u_vstex0, v4)'], ctx.statements)
  src = pxSource('floor{1/8} >> mul{uv>>mul{0.99}>>pxprev}')
  assert(true, src.includes('uniform vec4 u_vsfb;'))
  assert(1, src.split('vec4 l_pxprev(').length - 1)
  // pxprev{blur:} shares the history slot, adds one pyramid slot, and needs l_pxprev's u_vsfb first
  ctx = mockCtx()
  node(pxprev, {}).build('v3', ctx)
  node(pxprev, {blur:() => 1/8}).build('v4', ctx)
  node(pxprev, {blur:() => 1/4}).build('v5', ctx)
  assert(2, ctx.textures.length)
  assert(true, ctx.textures[0].texture === feedback.marker)
  assert(true, ctx.textures[1].texture === feedback.pyramidMarker)
  assert(['l_pxprev', 'l_srgb2lin', 'l_lin2srgb', 'l_pxprevlod'], ctx.functions.map(f => f.name))
  assert('l_pxprev(u_vstex0, v3)', ctx.statements[0])
  assert(true, /^l_pxprevlod\(u_vstex0, u_vstex1, v4, \S+\.x\)$/.test(ctx.statements[1]))
  ctx = mockCtx()
  node(pxprev, {blur:() => 1/8}).build('v3', ctx)
  assert(['l_pxprev', 'l_srgb2lin', 'l_lin2srgb', 'l_pxprevlod'], ctx.functions.map(f => f.name))
  assert(2, ctx.textures.length)
  src = pxSource('uv>>pxprev{blur:1/8}')
  assert(true, src.includes('l_pxprevlod(u_vstex0, u_vstex1, v0, vec4(0.125).x)'))
  assert(true, src.indexOf('uniform vec4 u_vsfb;') < src.indexOf('vec4 l_pxprevlod('))
  assert(true, /l_pxprevlod\(u_vstex0, u_vstex1, v0, u_vs0\.x\)/.test(pxSource('uv>>pxprev{blur:[0:1]l4}')))

  // pxrec passes its input on and adds a second output only when used
  src = pxSource('uv>>mul{2}>>pxrec>>add{1}')
  assert(true, src.includes('layout(location = 1) out vec4 fragRecord;'))
  assert(true, src.includes('l_rec = v1;'))
  assert(true, src.includes('vec4 v2 = v1 + vec4(1.0);'))
  assert(true, src.includes('fragColor = v2;\n  fragRecord = l_rec;'))
  assert(false, pxSource('uv>>mul{2}>>add{1}').includes('fragRecord'))
  assert(true, pxSource('uv>>mul{2}>>add{1}').includes('\nout vec4 fragColor;'))
  // and it can be set from inside a function body, since l_rec is at file scope
  assert(true, pxSource('pxfn{mul{2}>>pxrec}').includes('l_rec = v'))
  // only the first in the chain records
  src = pxSource('uv>>mul{2}>>pxrec>>add{1}>>pxrec>>add{3}')
  assert(1, src.match(/l_rec = v[0-9]/g).length)
  assert(true, src.includes('l_rec = v1;'))

  console.log('Visual synth nodes tests complete')
  }

  return {
    id: id,
    uv: uv,
    mul: mul,
    add: add,
    set: set,
    channels: channels,
    tex: tex,
    tex1d: tex1d,
    tex2d: tex2d,
    tex3d: tex3d,
    webcam: webcamSource,
  }
})
