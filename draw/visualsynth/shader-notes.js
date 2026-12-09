'use strict'
define(function(require) {
  let {makeShaderNode} = require('draw/visualsynth/shader-node')

  // notes{}: a loop over another player's events, each a slot of two vec4 uniforms. The body runs
  // once per event from the same input, and the results fold (sum by default) as parallel{} does.
  // Uniforms rather than a data texture because the hub75 protocol's only per frame channel is the
  // uniform stream. The loop count is fixed (structural) and breaks early on the header's count.
  let defaultSlots = 16
  let maxSlots = 64 // WebGL2 only guarantees 224 fragment uniform vectors; each slot takes two

  // Field name -> GLSL over the slot's two vec4s. Names avoid the swizzle alphabet.
  let fields = {
    age: (a, b) => `${a}.x`,
    dur: (a, b) => `${a}.y`,
    pitch: (a, b) => `${a}.z`,
    amp: (a, b) => `${a}.w`,
    left: (a, b) => `${b}.x`,
    voice: (a, b) => `${b}.y`,
    pan: (a, b) => `${b}.z`,
    seed: (a, b) => `${b}.w`,
    on: (a, b) => `step(0.0, ${a}.x) * step(0.0, ${b}.x)`,
  }
  let fieldNames = Object.keys(fields)

  // The lambda's arg. Made at event time; the arrays and counter only exist during the build walk,
  // so they arrive through a box, as a loop index's expression does.
  let noteRecordNode = () => {
    let box = {a: undefined, b: undefined, i: undefined}
    let node = makeShaderNode((input, ctx) => ctx.addStatement(`${box.a}[${box.i}]`))
    node._noteRecordBox = box
    return node
  }

  let noteFieldNode = (record, name) => {
    let field = fields[name.toLowerCase()]
    if (field === undefined) { return undefined }
    let box = record._noteRecordBox
    return makeShaderNode((input, ctx) => ctx.addStatement(`vec4(${field(`${box.a}[${box.i}]`, `${box.b}[${box.i}]`)})`))
  }

  // uniforms: {header, a: [slots], b: [slots]} raw ASTs, header.x being the live count.
  // combine/accNode as loop{}'s fold; the first term seeds the total, so no identity is needed and
  // no notes gives zero.
  let notesShaderNode = (body, record, uniforms, combine, accNode) => {
    let box = record._noteRecordBox
    let accBox = accNode !== undefined ? accNode._loopAccBox : undefined
    return makeShaderNode((input, ctx) => {
      let header = ctx.addUniform(uniforms.header)
      let as = uniforms.a.map(u => ctx.addUniform(u))
      let bs = uniforms.b.map(u => ctx.addUniform(u))
      let i = ctx.loopVar()
      let arrA = i.replace('l_i', 'l_na')
      let arrB = i.replace('l_i', 'l_nb')
      ctx.addRaw(`vec4 ${arrA}[${as.length}] = vec4[${as.length}](${as.join(', ')});`)
      ctx.addRaw(`vec4 ${arrB}[${bs.length}] = vec4[${bs.length}](${bs.join(', ')});`)
      let total = ctx.addStatement('vec4(0.0)', true) // Folded into each iteration, so fresh
      let saved = Object.assign({}, box)
      let savedAcc = accBox !== undefined ? accBox.name : undefined
      try {
        box.a = arrA
        box.b = arrB
        box.i = i
        if (accBox !== undefined) { accBox.name = total }
        let block = ctx.captureBlock(() => {
          ctx.addRaw(`if (float(${i}) >= ${header}.x) { break; }`)
          let term = body.build(input, ctx)
          if (combine === undefined) {
            ctx.addRaw(`${total} += ${term};`)
          } else {
            ctx.addRaw(`${total} = ${i} == 0 ? ${term} : ${combine.build(term, ctx)};`)
          }
        })
        ctx.addRaw(`for (int ${i} = 0; ${i} < ${as.length}; ${i}++) {`)
        block.statements.forEach(s => ctx.addRaw('  ' + s))
        ctx.addRaw(`}`)
      } finally {
        Object.assign(box, saved)
        if (accBox !== undefined) { accBox.name = savedAcc }
      }
      return total
    })
  }

  // TESTS //
  if ((new URLSearchParams(window.location.search)).get('test') !== null) {

  let assert = (expected, actual) => {
    let x = JSON.stringify(expected)
    let a = JSON.stringify(actual)
    if (x !== a) { console.trace(`Assertion failed.\n>>Expected:\n  ${x}\n>>Actual:\n  ${a}`) }
  }
  let {makeContext} = require('draw/visualsynth/codegen')
  let {composeShaderNodes} = require('draw/visualsynth/shader-node')
  let {loopAccNode} = require('draw/visualsynth/shader-repeat')
  let fn = () => () => 0
  let uniforms = (n) => ({header: fn(), a: Array.from({length: n}, fn), b: Array.from({length: n}, fn)})
  let node = (tag) => makeShaderNode((input, ctx) => ctx.addStatement(`${tag}(${input})`))

  let rec = noteRecordNode()
  let body = makeShaderNode((input, ctx) => ctx.addStatement(`f(${input}, ${noteFieldNode(rec, 'age').build(input, ctx)})`))
  let ctx = makeContext()
  let out = notesShaderNode(body, rec, uniforms(2), undefined, undefined).build(ctx.rootInput, ctx)
  assert([
    'vec4 l_na0[2] = vec4[2](u_vs1, u_vs2);',
    'vec4 l_nb0[2] = vec4[2](u_vs3, u_vs4);',
    'vec4 v1 = vec4(0.0);',
    'for (int l_i0 = 0; l_i0 < 2; l_i0++) {',
    '  if (float(l_i0) >= u_vs0.x) { break; }',
    '  vec4 v2 = vec4(l_na0[l_i0].x);',
    '  vec4 v3 = f(v0, v2);',
    '  v1 += v3;',
    '}'], ctx.statements)
  assert('v1', out)
  assert(5, ctx.uniforms.length)
  assert(undefined, rec._noteRecordBox.a) // Restored afterwards

  // A combiner: the first term seeds the total
  let acc = loopAccNode()
  let rec2 = noteRecordNode()
  let comb = makeShaderNode((input, ctx) => ctx.addStatement(`max(${acc.build(input, ctx)}, ${input})`))
  ctx = makeContext()
  notesShaderNode(node('g'), rec2, uniforms(1), comb, acc).build(ctx.rootInput, ctx)
  assert(true, ctx.statements.includes('  v1 = l_i0 == 0 ? v2 : v3;'))
  assert(true, ctx.statements.includes('  vec4 v3 = max(v1, v2);'))

  // Fields
  assert(undefined, noteFieldNode(rec, 'nope'))
  ctx = makeContext()
  rec._noteRecordBox.a = 'A'; rec._noteRecordBox.b = 'B'; rec._noteRecordBox.i = 'i'
  assert('vec4 v1 = vec4(step(0.0, A[i].x) * step(0.0, B[i].x));', (noteFieldNode(rec, 'on').build('v0', ctx), ctx.statements[0]))
  assert('vec4 v2 = vec4(B[i].w);', (noteFieldNode(rec, 'Seed').build('v0', ctx), ctx.statements[1]))
  rec._noteRecordBox.a = undefined; rec._noteRecordBox.b = undefined; rec._noteRecordBox.i = undefined

  console.log('Shader notes tests complete')
  }

  return {
    defaultSlots: defaultSlots,
    maxSlots: maxSlots,
    fieldNames: fieldNames,
    noteRecordNode: noteRecordNode,
    noteFieldNode: noteFieldNode,
    notesShaderNode: notesShaderNode,
  }
})
