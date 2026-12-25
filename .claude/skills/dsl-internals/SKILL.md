---
name: dsl-internals
description: Internals of the limut DSL parser, lambda/user-function machinery, player overrides, pattern timing, and sections. Use when modifying anything under expression/ (especially parse-expression.js, parse-var.js, parse-map.js, lookupOp.js), section/sections.js, player/callstack.js, player/standard.js, player/player.js, parse-line.js, or pattern/pattern.js — or when debugging issues with lambdas/user-defined functions, `set` overrides not taking effect, `dur` timing oddities, chord/stutter/delay expansion, or sections (active/next tracking, section params).
---

# limut DSL internals

## Expression operator precedence

Defined in `expression/operators.js`. Lower number = tighter binding (evaluated first):

| Precedence | Operators |
|---|---|
| 1 | `.` (property/subparam lookup) |
| 2 | `\|` |
| 3 | `^` |
| 4 | `%`, `/`, `*` |
| 5 | `-`, `+` |
| 6 | `==`, `!=`, `<`, `>`, `<=`, `>=` |
| 7 | `>>` (audio node connect, and the general pipe) |
| 8 | `??` |
| 9 | `?:` |

So `(1+osc.saw>>gain)*0.003` parses as `((1+(osc.saw))>>gain)*0.003` — `.` first, then `+`, then `>>`, then `*`.

## Unary minus

There **is** one, so write `-x` rather than `0-x` (`lib/sdf.limut` was rewritten off the latter). It
is not a real prefix operator: where a value is expected (start of an expression, of a `{}` argument,
or just after another operator) `parse-expression.js` pushes `-1` and `*` into the operator list, so
`-x` is `-1 * x` and binds at `*`'s precedence 4. Being at 4 rather than tighter than everything is
almost never visible, since `.` `|` `^` all bind tighter and so stay inside the negation.

The exception is when the `-` is followed by a **digit**: `parse-expression.js:136` skips the unary
branch and lets `parse-number.js` absorb the sign into the literal (it also absorbs a following `/`,
so `-1/2` is the fraction -0.5, not `-1` divided by 2). That makes `^` the one place the two spellings
disagree, because the sign then sits inside the power's base:

| | |
|---|---|
| `-2^2` = **4** | sign absorbed into the literal: `(-2)^2` |
| `-two^2` = **-4** | unary branch: `-1 * (two^2)` |
| `0-2^2` = **-4** | plain subtraction |

Only when a value is expected: with a value already parsed, `-` is matched as the binary operator
first, so `a-2` is a subtraction and only `a - -2` reaches the number literal.

On the shader path a negation is a uniform and a `*` statement like any other binary op
(`shaderNodeOps`, `binaryShaderNode`) — GLSL's own unary `-` is never emitted, so `-x` and `0-x` cost
exactly the same there.

## `>>` as a pipe

`>>` means "feed the left into the right": a wire when the right side is a node function, an argument otherwise. `expression/connectOp.js` decides from the **unevaluated** RHS, before evaluating it — so there is no double evaluation and no memoisation trap (`evalParamValueWithMemoisation` would hand back the un-piped result for a second call at the same beat).

```
l >> r
  r is a node function call (audio or visual)  ->  connect / compose    (r._chordPlaceholder)
  l evaluates to something connectable         ->  connect
  r is any other callable var lookup           ->  call r with l as its first argument
```

Both guards matter. Node functions are marked `_chordPlaceholder` by `addNodeFunction` (`play/nodes/node-var.js`) and `parse-var.js` passes the mark onto the parsed lookup, which is what keeps `osc{}>>lpf{500}` a wire. The connectable-LHS guard is what keeps DSL-defined effects connecting — `>>` into a *lambda* is pervasive in `lib/effects.limut` (`shifter{r}>>reverb{len}`, `mod>>bwlpf{hi}>>follower{}`) and in every case the left side evaluates to an AudioNode. While `expandingChords`, the placeholder-aware `isConnectableOrPlaceholder` is used so a `0` placeholder counts as connectable and nothing is piped mid-expansion.

The one behaviour change: `<non-connectable> >> <lambda>` used to gain-wrap and connect, and now calls. Nothing in `lib/`, `preset/` or `personal/` does that (they all have a node expression on the left), but `2>>lpf{500}` now means `lpf{2,500}`.

**The piping mechanism is shared with `.`** (`expression/lookupOp.js`), which already did `r.args = l` → `parse-var.js` puts it in the callee's `value` slot. What changed is that positional args now **shift** instead of being clobbered: `x.foo{2}` / `x>>foo{2}` are `foo{x,2}`, not `foo{x}` with the 2 silently dropped (`shiftPositionalArgs` in parse-var.js). Two things to know about `.`:

- `lookupOp` returns the call result only when the RHS is a `_finalResult` value **or** `isVarFunctionCall` — a var-function lookup *with* an argument list, and not a chord on the left. A bare `x.foo` (no args) still falls through to the map/player/chord lookup, and a chord LHS keeps its index-by-value meaning, which is what `(1,2,3,4).rand{seed:1}` and `(1,2).time{per:1}` rely on (there the `{...}` holds time modifiers, not call args).
- That is also why the maths functions return `{value:…, _finalResult:true}` — without it `(1).sin` returns the LHS via lookupOp's final fallback.

`connectOp` saves and restores `r.args` around the call: unlike lookupOp's use, the same parse instance is also reachable down paths that don't pipe, where a stale `args` would be applied.

## User-defined functions / lambdas

Files: `expression/parse-expression.js`, `expression/parse-var.js`, `player/callstack.js`.

DSL lambda syntax: `{args}->body`. Eg `{value}->value*2`, `{x,y}->x+y`, `{x:3}->x^2` (default arg). The parser sees `{`, parses a map, then checks for `->` — if present, treats the map's keys as argument names and parses the body.

Keyless map values get keys `value`, `value1`, `value2`, etc. (see `expression/parse-map.js`). So `{i}->...` declares one positional arg `i`; calling `f{3}` passes `{value: 3}` and the body can reference `i` by name or `value` by position.

### Parsed lambda is a wrapper function

(`parse-expression.js`, lambda branch of `expression`):

```js
let userDefinedFunctionWrapper = (e,b,er,args) => {
  // aliases keyless slots (value, value1, ...) onto declared arg names in place
  pushCallContext(args)
  let r = er(body,e,b)
  popCallContext()
  return r
}
```

With flags `.isUserFunction = true`, `.isVarFunction = true`, `.isNormalCallFunction = true`, `.passCallsiteId = true`, `.dontEvalArgs = true`.

### How DSL-level calls bind args (three paths)

A call like `f{3}` reaches the wrapper differently depending on what `f` is:

1. **Lambda literal**: `({v}->v*2){3}` — `addModifiers` attaches `{value:3}` as `.modifiers` on the wrapper itself; `evalFunctionWithModifiers` (player/eval-param.js) evaluates the modifiers and passes them as the wrapper's 4th arg.
2. **Named var**: `foo{3}` where `set foo={v}->...` — `parseVarLookup` (parse-var.js) sees `dontEvalArgs` and passes the **raw unevaluated** args plus a `__functionContext` callsite id, calling `vr(event,b,evalRecurse,modifiers)`. A function can also set `wantsRawArgs` to get the raw arg expressions as `modifiers.__rawArgs` *alongside* the evaluated ones (used by the visual maths functions, whose non-node args become uniforms re-evalled every frame); it is only added when there are args, so the empty-modifiers check that returns the bare key string still works.
3. **Lambda held in a function arg** (higher-order): `{f}->f{3}` or via inherited args from an enclosing lambda — resolved by `userFunctionArgumentLookup` / `inheritedLookup` (parse-var.js). These receive the **evaluated** mods as their 4th param and invoke `isUserFunction` values with them, tagging `mods.__functionContext` with a callsite id. (Before 2026-06 they ignored the 4th param and called the wrapper bare via `er(value,e,b)` — args were evaluated then silently dropped, so every param in the body was `undefined`. Symptom: `parallel{}`/`multiband{}` copies all collapsing to the same value when the chain lambda was called through a wrapper function.)

Memoisation (`evalParamValueWithMemoisation`) keys on the function object, the event (WeakMap), the beat, and `options + getCallTreeString()`. Only two beats are held per (function, event): the event's own (`beat === event.count`, kept for the event's life; this is what freezes an `@e` slider/midi value), and the latest other beat, wiped when a new beat arrives. So a re-evaluation at an older frame beat recomputes rather than hitting the memo; harmless for `accum`/`smooth` (they hold at `dt === 0`), but don't rely on the memo across beats. Non-function values never touch the memo. The call-tree string concatenates `__functionContext` ids up the chain — that's the only thing distinguishing `f{3}+f{4}` at the same event/beat, which is why every call path must supply a callsite id. Node functions (`parallel`, `series`) additionally clone the event per copy so memoisation can't collapse copies (the DSL `multiband` wrappers in `lib/effects.limut` inherit this via `parallel`).

### Per-frame evaluation inside lambda bodies

`doPerFrame` (play/eval-audio-params.js) snapshots `getCallTree()` when an audio param is set up, and `setCallTree`/`clearCallTree` brackets each per-frame re-evaluation. This is how a frame-varying param inside a lambda body (e.g. `bpf{[1/2:2]l4@f*(i+1)*50}`) still sees `i` on every frame: the pushed call contexts are captured at construction time.

### Eager modifier evaluation and lambda-valued args

`evalFunctionWithModifiers` evaluates `value.modifiers` before calling the function (needed for the time-modifier keys `time`/`per`/`step`/`overrides`, for chord-in-args expansion, and for the lambda-literal call path). But top-level modifier values flagged `isUserFunction` are **split out and reattached unevaluated** (`evalModifiers`, player/eval-param.js) — calling them bare would eval their body with no call context (orphan node chain per event, spurious `log{}` prints), and every callee that takes a lambda wants the raw function anyway (`dontEvalArgs` callees overwrite with raw args; node functions branch on `callback.isUserFunction`; `userFunctionArgumentLookup` invokes `isUserFunction` values itself). Limitations: a lambda nested inside a map-valued arg, or a *named* lambda passed by reference (`parallel{chain, 8}` — which doesn't work as a per-copy callback anyway), still gets called bare.

### Calling a lambda from JS code

(e.g. inside `expandStutter` to pass an index per event):

```js
let result = wrapper(event, event.count, evalParamFrame, {value: i})
```

- Arg name `i` is looked up first; if not found, falls back to positional `value`/`value1`/etc.
- `args` values are passed as-is; the wrapper just pushes them onto the call context.
- If the body is a map literal (e.g. `{oct:2+i}`), `er(body,e,b)` evaluates each map value, yielding `{oct: 5}` for `i=3`. That return value can be fed straight into `applyOverridesInPlace`.

### Args flow via callstack, not closure

(`player/callstack.js`): references to lambda args inside the body become `userFunctionArgumentLookup` (own args, current frame only) or `inheritedLookup` (enclosing lambdas' args, walks the chain via `findInCallChainByKey`) in `parse-var.js`, which read from the call context at eval time. This is why nested lambda calls work and why `pushCallContext`/`popCallContext` bracket each invocation.

`unPushCallContext`/`unPopCallContext` exist so that when an arg's *value* is itself an expression captured from an outer scope, evaluating that value temporarily steps out of the current frame so its own free variables resolve in the right scope.

## `evalParamFrame` options

`evalParamFrame(value, event, beat, options)` where `options` controls evaluation:

- **default (no options)**: full evaluation — functions called, objects iterated and each field evaluated via evalRecurse, arrays mapped and flattened.
- **`{evalToObjectOrPrimitive: true}`**: object fields pass through *unevaluated*. Used when you want to inspect the map structure (e.g. find subparams) without forcing evaluation. The `stutter` and `delay` param handlers use this to access `.dur`, `.add`, etc. as raw expressions.
- **`{withInterval: true}`**: wraps per-frame results with their interval metadata; used by per-frame audio param scheduling.
- **`{expandingChords: true}`**: returns `0` (a chord-slot placeholder) for any value marked `_chordPlaceholder` — node functions, node-valued vars, and `this.*` lookups — so chord expansion can detect array structure without prematurely building audio nodes or realising this-references. Set only by `player/expand-chords.js`. (Formerly `ignoreThisVars`; the flag it gates was formerly `_thisVar`.)

## `set` overrides and pattern timing

Files: `player/standard.js`, `player/player.js`.

Player overrides (`set p1 amp=2`) are stored in `players.overrides` by `parse-line.js` and applied to events in `player.processEvents()` via `applyOverrides()`. This happens **after** the pattern has already generated events with their timing.

### Why `dur` is special

The `dur` param controls both **pattern timing** (when events are scheduled, how many fit per beat) and **envelope sustain** (how long a note sounds). Pattern timing reads `dur` from `result.params.dur` in `pattern/pattern.js:32`.

For standard players, `player/standard.js` merges the `dur` override into the pattern params so it affects timing. To prevent double-application (which would corrupt compound overrides like `dur+=1`), `processEvents` in `player.js` skips the `dur` override for standard players (`player._standardPlayer = true`).

### Event generation pipeline for standard players

1. `standard.js` merges `dur` from `players.overrides` into pattern params
2. `pattern/pattern.js` generates events with correct timing and `event.dur` from timing math
3. Pattern copies non-dur params from `result.params` to events (line 44-46 skips `dur`, `_time`, `value`)
4. `player.getEventsForBeat()` adds `beat` info and computes `_time` from beat clock
5. `player.processEvents()` applies remaining overrides (excluding `dur` for standard players), expands chords, applies delay/stutter/swing

### Why `dur` needs special handling

Other overridden params (like `amp`) are simply set on the event in step 5. But `dur` must be known at step 2 to generate correctly-timed events. If only applied at step 5, the pattern timing uses the old `dur` while the envelope uses the new one — notes sound shorter/longer but still fire at the old rate.

## Sections

Sections are the large-scale-structure feature: named spans of the timeline (e.g. `intro`, `verse`, `drop`) that become active in sequence, exposing timing params (`riser`, `fall`, `time`) that DSL code reads to evolve a piece over its structure.

Files: `section/sections.js` (all state + lifecycle), `parse-line.js` (DSL define + `set section.*` dispatch), `expression/lookupOp.js` (expression access), `main.js` (per-frame `sections.update` + header readout), `update-code.js` (gc bracketing).

### DSL surface

- `section foo, length=16, next=bar, myparam=2` — define/redefine a section. `section` is a leading keyword like `set`/`preset`, matched by `sectionRegex` in `parse-line.js` before the player fallthrough. `length` defaults to 32 beats. `next` names the follow-on section. Any other params are stored on the section object and readable via expression lookup.
- `set section.active=foo` / `set section.next=foo` — force `foo` to become active now / queued next. Dispatched specially in `parse-line.js` (before the general `set namespace.key` path) via `sections.forceActive`/`forceNext`.
- Expression access (`lookupOp.js`): `section.riser` reads a param on the **currently active** section; `foo.riser` reads a param on the **named** section `foo`; `foo.exists` → 1 if a section (or player) named `foo` exists. Missing section / missing param / no active section all return `0`.

### Module state (singleton)

`sections.js` returns one shared object. Key fields: `instances` (name→section, lowercased keys), `active`, `next`, `pendingActive`, `activeStartBeat`, and `default` (`{name:'default', length:32}`, used when nothing else is queued). `getByName` lowercases its arg; all section names are stored lowercase.

### Lifecycle — `sections.update(beatCount)`

Called every frame from `main.js` (inside a try/catch that reports `Run Error from sections`). Precedence:

1. **`pendingActive` set** (a forced switch) → becomes active, `activeStartBeat = beatCount` (always restarts from now), then `applyNext`. Wins even mid-section and even if already past the boundary.
2. **No active section yet** (first run) → adopt `default`.
3. **Boundary reached** (`beatCount >= activeStartBeat + active.length`) → advance to `next` (or `default` if none), consume `next` (set to undefined), restart `activeStartBeat`, then `applyNext`.

`applyNext(section)` queues `section.nextName`'s section as `sections.next`. Because it runs *after* `next` is consumed, a section naming its own successor self-sequences: `verse`(next=chorus) → `chorus`(next=verse) → … loops forever. A section with no `next` falls back to `default` at its boundary.

### `next` is stored as a raw name, not evalled

`parse-line.js` extracts `next=` with a regex and stores it as `section.nextName` (lowercased), deleting it from the evalled params — same treatment as `set section.next=X`. This keeps `section verse, next=chorus` referring to the section literally rather than trying to evaluate `chorus` as an expression.

### Layers: `section *` and `section x like y`

`buildSection` in `parse-line.js` applies layers in order: built in length and standard params, `sections.defaultLayers` (from `section *` lines), the `like` base's `_layers` (minus `next`), then the section's own. A layer is one line's unfolded params (`{params, nextName, nextSpec}`). Always rebuild from layers rather than copying a section object, because the standard params close over their own section. `_body` holds the block's commands with the line number and url they came from; the base's come first.

- A `like` base must be `marked`, otherwise it is left over from the previous update and the code would only work second time round.
- `section *` rebuilds the built in default section unless the code has already defined one (`_layers` is only set on sections the code defined).
- Errors in a section block are reported inside `parseCommand`, not thrown, or its body lines would be parsed as top level code.
- `sections.js` keeps the running section's resolved random `length`/`repeat` in `held`, because `resetDefault` replaces the default section object before its line is re-parsed.

### Standard params (`addStandardParams`)

Every section gets default functions closing over the section + module state: `active`/`in` (1 if this is the active section), `exists` (always 1), `time` (beats elapsed, 0 if inactive), `riser`/`rise` (0→1 fraction through the section, clamped), `fall` (1→0 inverse). All are flagged `.interval = 'frame'` so they re-evaluate every frame and are **not memoised** — essential since their value depends on the live beat and which section is active. They read `section.length` dynamically, so a later length override is honoured. DSL params on the section line override these defaults (e.g. `section foo, riser=[0:1]l`).

### `set` overrides on sections

`set drop length=4` / `set default length=4` / `set section length=4`. These parse as ordinary player
overrides (`parse-line.js` writes `players.overrides[id]`) — routing to sections can't happen at parse
time because a `set` line may precede its `section` line. So `updateCode` calls
`sections.extractOverrides(players.overrides, playerExists)` **after** `expandOverrides` and
`gc_sweep`, moving section-named keys into `sections.overrides[name]` and `section`/`sx` keys into
`sections.activeOverrides`, returning what stays with players. `playerExists` is injected so
`sections.js` needs no dependency on `player/players`.

Precedence mirrors `lookupOp` exactly: a player of the same name wins; the `section`/`sx` keyword
wins over a same-named player. Wildcards (`set p* ...`) only ever match players.

Overrides are folded **at read time**, not resolved at activation the way `lengthSpec` is, so an edit
takes effect immediately mid-section. `foldOverride(section, key, value)` applies the name override
then the keyword one (keyword last: wins for `=`, composes for `+=`). Reads go through
`sections.getParam`/`hasParam` (unevaluated, for lookupOp) and `sections.getLength`/`getRepeat`
(evaluated numbers, same validity checks as `resolveActiveParams`). Rewired callers:
`addStandardParams`' `frac`/`rtime`, `update()`'s boundary and repeat checks, `applyNext`, and the
main.js readout. Cleared in `gc_reset`, so a deleted `set` line stops applying.

**Gotcha:** don't use `combineOverrides` for a per-read merge — `combineOverride` *mutates* the stored
array with `push`, so repeated reads would accumulate the override over and over. Hence the
throwaway holder object in `foldOverride` (`applyOverride` reads its base from `params[param]`).

A `next` override becomes the `nextSpec`: it went through the normal param parser, so it follows the
expression rules (a bare name evaluates to its own text) rather than the bare-name literal shortcut
the `section` line special-cases with a regex.

### Redefinition rebinds live pointers (gotcha)

`sections.define(name, section)` replaces `instances[name]` with a **new object**. If the old object was `active`/`next`/`pendingActive`, those pointers are rebound to the new object — so editing and re-running the code while a section is playing keeps it active with its timing intact, rather than stranding the live pointers on the stale object (and its now-orphaned standard params). This was a reported bug; there's a regression test for it in `sections.js`.

### GC (mark/sweep, like players)

`update-code.js` brackets a code run with `sections.gc_reset()` (clear all `marked`) before parsing and `sections.gc_sweep()` (delete unmarked, calling their `destroy()` if any) after. `define()` calls `gc_mark`, so a section absent from the latest code is swept away — same lifecycle as player instances.

### Section blocks (section-scoped code lines)

`section drop { <body lines> }, length=16` scopes body lines to the section — they only take effect while it is active. Mechanics:

- **Accumulation** (`update-code.js` `parseCommand`): an opener line matching exactly `section name {` (nothing after the brace) collects raw lines verbatim until a line *starting* with `}` (no brace counting — lambdas in body lines are safe, but a multi-line expression whose own `}` starts a line would falsely close the block). Params after the closer can span lines. The whole block is joined with `\n` and passed to `parseLine` as one command; unterminated blocks throw.
- **Dispatch** (`parse-line.js` section branch): a line containing `\n` is the block form. Header gives the name, closer tail gives the params (always parsed, so lengths/`next` chains exist regardless of active state), body lines are grouped into commands with the same `isLineStart` continuation rule and parsed via recursive `parseLine` **only if `sections.active.name === name`** (name comparison so the built-in `default` object matches). Nested section definitions throw. Parsing a block sets `sections.hasBlocks`.
- **Auto rerun on section change**: `sections.update(beatCount)` returns true when `active` changed to a *different* object (default→default self-advance and re-forcing the current section return false). In `main.js`, when it returns true and `sections.hasBlocks` is set, `rerunForSectionChange()` (update-code.js, re-runs the remembered `latestCode` through the full `updateCode` GC cycle with `{auto:true}`) runs first and the beat's player events are played in `.then()` — so the new section's players still sound from the boundary beat. The existing GC/override machinery does the rest: players only defined in the now-inactive section are swept (destroyed), scoped overrides drop out because overrides are cleared and re-parsed each update, and `define` rebinding keeps the live section's timing across the re-parse.
- **`suppressForce`**: during auto reruns `sections.suppressForce` is set (try/finally in `updateCode`), making `forceActive`/`forceNext` no-ops — otherwise `set section.active/next=` lines in the code would refire on every section change and break self-sequencing.
- `sections.hasBlocks` is cleared in `sections.gc_reset()` and re-set during parse, so programs without blocks never trigger reruns.

### Triggering from the UI (`section/section-buttons.js`)

`set section.next=X` is a **parse-time side effect**, and `updateCode` re-parses every line from scratch on every code update (all vars/overrides are wiped and rebuilt), so such a line refires on every Ctrl-Enter — hence the row of buttons, which triggers a section exactly once per click.

- `buttonState()` is the pure core: `[{name, active, queued}]` derived from `instances`/`active`/`next`/`pendingActive` (pending counts as queued so a shift-click reads back before the next beat). `update()` diffs against what it last rendered and is called **per frame** from `main.js` `tick`, outside the `if (beat)` block; it no-ops when `#section-buttons` is absent, so module-level harness pages don't break.
- Click → `forceNext(name, true)`; click on the queued section → `sections.clearNext()`; shift-click → `forceActive(name, true)`. The second `fromUi` arg **bypasses `suppressForce`**: the auto rerun is async, so a click can land while it is set, and a click must never be swallowed. Existing DSL call sites pass no second arg and keep the suppression behaviour above.
- Handlers are on `mousedown` with `preventDefault()` so clicking never pulls focus (or the caret) out of the editor.
- The row hides itself (via the shared `.closed` class) when `default` is the only section. Note the CSS needs an explicit `p#section-buttons.closed` rule — a bare `.closed` loses to the id selector that sets `display:flex`.
