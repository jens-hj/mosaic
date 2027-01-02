# Mosaic web ABI v7

The stream uses f32 words, logical pixels, straight linear RGBA, and UTF-8 byte spans.
The header is the opcode and a two-word length including the header. Each u32 is
two 16-bit limbs and each u64 is four, least significant first. Decode u64 as
BigInt. The first 23 metadata words retain their positions, and five follow them.
Word pair 10 counts both estimated runs and pending masks. The host rejects other
ABI versions.

## Optional fragment fills

Set `Shape.fragment` on an ordinary box or full ellipse. Keep `Shape.fill` as its
fallback paint. For example, given a rectangle and a colour in linear space,
the following shape passes the colour in lane zero.

```blood
let shape = mosaic_render.Shape.ellipse(rect, .Solid(color))
let zero: [f32; 4] = [0.0, 0.0, 0.0, 0.0]
shape.fragment = .Some(mosaic_render.FragmentFill {
    id: 1, params: [[color.r, color.g, color.b, color.a], zero, zero, zero, zero, zero, zero, zero],
})
```

Register trusted, build-time source with the page. IDs are unique u32 values.
Only the selected backend's function is compiled. Keep both versions together.

```js
const fragments = [{
    id: 1, name: "Highlight",
    wgsl: `fn mosaic_fill(uv: vec2f, sizePx: vec2f, dpr: f32, p: array<vec4f, 8>) -> vec4f {
        return vec4f(p[0].rgb * (1.0 - 0.5 * uv.y), p[0].a);
    }`,
    glsl: `vec4 mosaic_fill(vec2 uv, vec2 sizePx, float dpr, vec4 p[8]) {
        return vec4(p[0].rgb * (1. - .5 * uv.y), p[0].a);
    }`,
}];
const host = await mountMosaicHost(canvas, wasmUrl, { fragments });
```

The function receives unrotated local UVs, with (0, 0) at top left and +Y down.
It can run over the whole enclosing quad, including outside the silhouette.
Guard operations such as square roots at a sphere's limb. `sizePx` is the final
logical rectangle size before rotation. Include camera scale in that rectangle.
`sizePx * dpr` gives the physical sampling dimensions. Evaluate in highp GLSL ES
3.00 or WGSL f32 and return straight linear RGBA. The WebGL2 wrapper declares
`precision highp float;` and `precision highp int;` before the supplied source.
Keep integer arithmetic at high precision for 32-bit procedural noise. A
standalone GLSL function may repeat both declarations. In WGSL use `i32` and
`u32` for the corresponding integer operations. Mosaic applies coverage,
premultiplication and sRGB encoding for an 8-bit colour target. The fragment
wrapper adds no dither. Use explicit parameters for time and animation.

Supply only a colour function and its helpers. Omit the GLSL version directive,
entry points, bindings, textures and discard. Keep shader source independent of
user input. The shader receives no backdrop or depth buffer. Ordinary clips,
strokes, shadows, opacity layers and later glass captures still apply. A
material surface on the same shape, paths, partial arcs, native renderers and
Canvas 2D use the ordinary paint. For a display-space radial fallback, set
`space: .Srgb` and give the gradient centre in scene coordinates, including
when using `Visual.custom_shapes`. The centre may be outside the shape.

The page prepares programs at mount and after device restoration. Consecutive
compatible instances can share a draw. Changing parameters needs no new
program and schedules no animation by itself. A missing or failed program uses
the fallback paint. The host reports the reason once per program and backend
through `onReduced(message)` and `host.reduced`. The default callback logs a warning.

### Negotiation and record layout

After creation and before the first tick, the host calls the optional export
`mosaic_web_enable_fragment_fills_v1(handle)` if present. The standard module
provides it. A Mode B module can follow its existing handle ownership pattern.

```blood
@export("mosaic_web_enable_fragment_fills_v1")
pub fn enable_fragment_fills_v1(handle: u64) {
    let b = take_browser(handle)
    b.host.enable_fragment_fills()
    put_browser(handle, move b)
}
```

Only an enabled handle emits opcode 26. After its three-word header come
the program ID (two u16 limbs), 32 finite f32 values in lane order and the full
payload of opcode 2, starting with the outline and including a nonempty fill.
The decoder checks the exact length. No source travels in these records.
Without negotiation the module emits ordinary opcode 2, so either side can
upgrade independently on v7. For a static integration check, mount the standard
module with `proof: "fragment"` and register program 65537 for the first circle.
The other two circles use ID 2 to exercise fallback and diagnostic deduplication.

## Semantics in version 7

`mosaic_web_tick_and_encode(handle,dt,semantics,ptr,words)` takes the revision of the
accessibility tree that the page shows, or 0 for none. Metadata has 28 words. Word pairs
23 and 25 hold the words and text bytes that draw the frame. Decode records only up to
there. Word 27 is the revision that the page shows once it has applied what follows, or 0
when nothing follows. Records 1–25 are unchanged. Frames no longer carry the text that is
scrolled out of view, because the tree has it.

The semantics are one delta against the acknowledged revision. Pass that revision to the
next tick only after applying the delta. Until then every frame repeats the whole
difference, so a frame that was discarded for measuring loses nothing. A view in motion
sends at most two deltas a second. A new focus and a view that comes to rest send theirs
at once. An idle view sends nothing and causes no frame.

An element is its index u32 and generation u32. A list is a count u32 and its items.

| Part | Content, in order |
|---|---|
| gone | list of elements that left the tree |
| top | list of the outermost elements, overlays last |
| focus | one f32 flag, then an element, which is zero without a focus |
| nodes | list of new or different nodes, each before its children |

A node is element, role f32, flags u32, bounds xywh, number, min, max, label span, value
span, then the list of its children. Bounds are logical pixels of the view after scrolling.
Roles are 1 window, 2 group, 3 button, 4 text, 5 text input, 6 checkbox, 7 radio button,
8 slider, 9 switch, 10 list, 11 list item, 12 tab, 13 dialog, 14 image and 15 color well.

| Flag | Meaning |
|---|---|
| 1, 2 | disabled, selected |
| 4, 8 | can be on or off, is on |
| 16, 32 | can expand, is expanded |
| 64 | number, min and max count |
| 128 | takes the focus |
| 256, 512 | password, more than one line |
| 1024, 2048 | select, tab bar. The value has the labels, joined by U+001F, and the number is the index of the chosen one |
| 4096 | clips its children |

A password field has no value. Groups, texts and images without a name are left out, and
their children take their place.

`mosaic_web_semantic_action(handle,ptr,len,index,generation,action)` does what a screen
reader asks for. Actions are 1 press, 2 focus, 3 set to the value at `ptr`, 4 step up,
5 step down and 6 scroll into view. It returns whether the view reacted with an event.

`mosaic_aria.js` builds one transparent element per node over the canvas, with native
inputs for text, sliders, colors and selects. Pointer events on them go to the view as if
they had hit the canvas. The click that follows such a press is dropped. A click without a
press comes from a screen reader or a script and becomes action 1. The canvas is the only
tab stop. The view moves its own focus, and the page follows it.

## Records added or extended

| Opcode | Payload after the header, in order |
|---|---|
| 8 Backdrop and 10 PushForeground | Existing fields through optional border, then one f32 `easePx` |
| 15 UploadQuadBatch | id u64, revision u64, count u32, count × 16 contiguous f32 |
| 16 DrawQuadBatch | id u64, revision u64, then the 25 f32 below |
| 17 ReleaseQuadBatch | id u64 |
| 18 TextMask | key u64, width u32, height u32, existing font record, text span |
| 19 OpenURL | id u64, URL span, new-tab flag |
| 20 CopyText | id u64, text span |
| 21 UploadContour | id u64, revision u64, viewBox xywh, fillRule, contourCount u32, then pointCount u32 and xy pairs per ring |
| 22 ReleaseContour | id u64 |
| 23 DrawSurface | outline, geometry, paint, strokes, shadows, flags u32, optional material/glass/medium, directCount u32 and lights, spillCount u32 and spills |
| 24 PushForegroundSurface | same body as 23, glass required, closed by 11 |
| 25 PushContourClip | outline, id u64, revision u64, inverted, closed by 5 |

`Refraction.ease_px` is a logical pixel distance. Zero keeps both existing
deflection fades. For positive values keep signed distance for coverage, use
`hypot(d, ease_px) / bezel` for dome depth, retain the two-sample slope and inner
fade, and omit the outer deflection fade. Clamp bezel to half-size and bypass
bending at zero bezel or thickness. WebGPU and WebGL2 average up to 16 samples
along the normal where an eased rim maps one pixel across multiple texels.

## Surfaces and contours in version 6

Version 6 keeps the metadata and records 1–20 unchanged. Deploy matching WASM and JS.
All tags and booleans occupy one f32. Counts, flags and ids use the limb encodings above.
Keep all scalars finite. A contour reference is an id and revision, both u64.

Each ring has at least three noncollinear points and repeats its first vertex at the end.
The point budget is 65,536 per upload including closing vertices. All vertices lie within
the positive local view box. Fill rules are 0 NonZero and 1 EvenOdd. Fit uniformly and
center within the outline rect, then apply its rotation. Outer and inner contours share
a local coordinate frame. Retain uploads by id and replace on revision change. A stale
reference fails frame decoding. Commit and reset use the same exports as retained batches.
The combined reset is still named `mosaic_web_reset_quad_batches`.

The shared Blood atlas builder is available as
`mosaic_web_contour_atlas(handle,id,revision,scale,padding,ptr,byteLength)` returning
a boolean. Use `MosaicModule.contourAtlas(upload,scale,padding)` outside a borrowed frame.
It returns owned RGBA8 bytes, dimensions, origin and scale or null for an unavailable
field. Scale is physical pixels per local unit. For each axis take ceil(view extent ×
scale) + 2 × (padding + 1) texels. Texel centers start half a pixel past the padded
origin. Decode distance as (R + 256G − 32768) / 8 physical pixels, negative inside.
Normalize (B/127.5 − 1, A/127.5 − 1) for the local outward gradient. Byte values
are 0–255. Quantization error at samples is at most 1/16 px. Decode before interpolation
and use exact segments for unresolved corners or fields outside the range. Key geometry by
revision, view, scale and padding independently of position, light and liquid level.

The outline is the same 13 scalars as opcode 2 (xywh, radii, exponents, rotation).
Geometry is 0 box, 1 full ellipse or 2 followed by a contour reference. The optional fill
paint (0 absent), counted strokes and counted shadows use opcode 2 encoding. Bits 0, 1,
2 indicate material, glass, medium respectively. Reject higher bits. Glass and medium
require material. A spill-only record can omit all three. Fields follow in this order.

* Material is 12 scalars in three vec4s. The first is (profile, bevel, depth, gloss),
  the second (ambient, diffuse, specular, Fresnel), the last (recessShadow, easePx, caustic, 0).
  Caustic is nonnegative, zero without glass, and enables internal focus on convex lenses.
  Profiles 0–9 are Flat, Convex, Concave, Lip, Dome, Cove, CoveLens, SmoothDome, Program
  and Carved. Program requires a native shader. In legacy glass only, 0 means no refraction.
* Glass is 19 scalars in order behind, sigma, scale, tx, ty, thickness, index, dispersion,
  amplitude, width, power, displacementKind, kernelKind, strength, programs, Tr, Tg, Tb,
  referenceThickness. Fresnel resolves to the material slot. Trim tint and border are
  included in the fill and strokes. Foreground records set behind to 0.
* Medium is (inset, normalX, normalY, offset), (Tr,Tg,Tb,referenceThickness), innerKind
  and a contour reference only when innerKind is 1. Kind 0 uses the inset outer field.
  The normal points into the liquid from the nominal plane dot(local,normal) = offset.
  The free surface curves up at the wall. Use finite offsets outside the projected
  bounds for full and empty. Both transmissions are linear RGB in [0,1] at positive
  reference thickness. Convex relief and the refracted ray determine the local
  liquid path. Direct lights illuminate the meniscus and scatter in the medium.
  A glass caustic inside the liquid is filtered over the path from its midpoint.
* Up to four direct lights in declaration order each use (px,py,height,kind),
  (direction.xyz or aim.xy and cosHalfCone or zeros,reach), (RGB × alpha × intensity,wrap),
  (sinSpread,falloff,0,0). Kinds 0, 1, 2 are point, directional, spot. Positions and
  aim use world logical pixels. Directional lights ignore reach.
* Up to four spills in descending intensity × alpha with stable ties use the same
  first two vec4s with independent radius replacing reach. The last two vec4s are
  (RGB × alpha × spill intensity,outward reach), (falloff,tint,edgeSlope,profileTag).
  For transmission fraction t in [0,1], profileTag is 1+t with a profile and -t without.
  Zero transmission retains the original 1/0 tags. The transmitted share uses the incident
  light at the outline center and a cubic distance decay on the opposite edge.
  One unlit edge paint follows each spill. The spot cone gates the complete response.
  Add RGB with zero alpha.

Capture the source at the start of the group, before any spill or shadow. A Parent
read includes earlier siblings. A Behind run shares its initial source. Foreground
uses the isolated completed children. Composite spill, exterior shadow, sampled face,
trim and focus under the parent clip. Keep write bounds separate from expanded read
bounds. A surface without glass needs no snapshot.

`mosaic_gpu_contract.js` defines draw kind 4 and `packSurface`. Its 20 vec4 header
uses slots 0–1 for write/read device LTRB, 2–4 for logical rect/radii/exponents,
5 for rotation/geometry/flags/page, 6 for UV scale/bias, 7–9 material, 10–14 glass
(padded with zero), 15–16 medium, 17 inner page/outer scale/inner scale/DPR,
18 direct and spill spans, 19 paint and clip spans. All offsets are absolute vec4
indices. Each spill has a fifth vec4 for paint start, operation count and two zeros.
Legacy item and glass layouts stay unchanged. Capability flags are `surfaces`,
`contours` and `lightSpill`. Drivers advertise them only when their material path
is available. The temporary fallback reports unsupported effects and approximates
contours by their bounds.

Use `MosaicModule.open(800,500,"material")` for the shared proof fixture. The
corresponding WASM export is `mosaic_web_create_material_proof`.

## Retained batches

Use `Scene.upload_quad_batch` and `Scene.release_quad_batch` on the same scene
across frames. `Scene.clear` preserves the live table. A `QuadBatch` has
`id: QuadBatchId { raw: u64 }`, `revision: u64`, and `instances: Vec<QuadInstance>`.
Keep one immutable revision per id. A new revision replaces the old allocation.
Native renderers can reconcile the complete table on prepare and discard absent ids.

Each instance uses four vec4 attributes at byte offsets 0, 16, 32, and 48 with
stride 64. Use this same order for WGSL and GLSL ES 3.00.

| Attribute | Components |
|---|---|
| 0 | p0.x, p0.y, p1.x, p1.y |
| 1 | p2.x, p2.y, p3.x, p3.y |
| 2 | tilt_x, tilt_y, phase, mix_factor |
| 3 | color.r, color.g, color.b, color.a |

Convex corners run clockwise from top left in local y-down space. Tilt is in
slopes. Phase is normalized stagger and mix_factor controls material mixing.
Bevel width in logical pixels and normalized gloss are shared across the draw.

`UiTree.set_quad_batch(id, .Some(draw))` emits `PaintCmd.DrawQuadBatch` under the
element clip, before children. Origin and bounds are element-local. Zero bounds
select the layout rect. Both are translated to scene coordinates during paint,
including scroll. Detach with `.None` and release the payload once all uses end.
For a direct `Scene.draw_quad_batch` provide scene-space bounds.

| Draw f32 offset | Blood fields | Decoded JS fields |
|---|---|---|
| 0–3 | bounds (x, y, width, height) | bounds |
| 4–7 | origin.xy, light_pos.xy | origin, lightPos |
| 8–11 | light_color | lightColor |
| 12–15 | grout_color | groutColor |
| 16–19 | light_height, ambient, time, progress | lightHeight, ambient, time, progress |
| 20–23 | bevel, gloss, shadow_offset.xy | bevel, gloss, shadowOffset |
| 24 | bloom | bloom |

The leading Blood fields are `batch_id` and `revision`, decoded as `id` and
`revision`. Point light position is relative to origin. Time is seconds, progress
is normalized. Zero shadow offset or bloom disables that effect. Transparent
grout leaves previous paint visible. Skip stale revisions.

`WebAppHost.scene` holds the CPU data. Every encode compares against the last
committed revisions. Call `mosaic_web_commit_frame(handle)` only after consuming
the final frame. Discarded measurement ticks and short copies leave all uploads
and releases pending. Call `mosaic_web_reset_quad_batches(handle)` when the GPU
is replaced to replay every live revision on the next tick.

## Platform services

- Call `host.services.request_text_mask(req)` with a stable u64 key for the
  text, font and layout. Request fields are text, font_family, font_weight
  (u16), font_size (f32), width and height (u32). Use loaded fonts. Limit
  each dimension to 16384 and the area to 16777216 pixels.
  `mosaic_web_measure_requests` emits 18 beside 14. Fit the ink uniformly
  without enlarging it, then center it by rounding each half-margin to the
  nearest pixel (ties up). Supply tightly packed row-major A8 with
  `mosaic_web_supply_text_mask(handle,key,width,height,ink_x,ink_y,ink_w,ink_h,ptr,len)`.
  Ink bounds cover nonzero pixels, or all zero for empty ink. Take the
  `TextMaskResult` with `take_text_mask(key)`. The result owns its alpha bytes.
- Queue `open_url(url,new_tab)` or `copy_text(id,text)` during input dispatch.
  URLs get an id automatically. Duplicate outstanding ids are refused.
  Trusted pointer and key handlers drain `mosaic_web_take_effects` synchronously
  using the same sizes and copy protocol as measurements. The browser allows
  HTTP(S) and `mailto:` URLs and resolves relative paths against the page.
  Mail links ignore the new-tab flag. It reports each
  outcome via `mosaic_web_effect_result(handle,id,ok)`. Consume results once
  with `take_effect_result(id)`.
- `mosaic_web_set_reduced_motion(handle,flag)` updates the preference.
  `mosaic_web_set_time(handle,seconds)` sets the RAF clock once per frame.
  `wake_at(absolute_seconds)` chooses the earliest deadline. Metadata word 15
  gives the shorter of that delay and the widget wake in milliseconds.

## Backend and proof

See [the GPU interface](mosaic_gpu_contract.js). Pass an async
`initGpu(canvas,onLost)` factory to `mountMosaicHost` to choose another backend.
Return null if unavailable. Call onLost on device loss. The renderer reconnects
and requests replay. Draws must finish before the host blits the transparent
target. Instance views expire on the next WASM call.

Use `mountMosaicHost(canvas,wasmUrl,{ proof: true, initGpu })` with an 800 × 500
logical viewport. The same fixture runs natively in the `quad proof` runtime
integration test. Mount `mosaic_widgets.QuadProof.mount(mut ui, mut scene)` once,
then clear the scene, call `proof.update(mut ui,seconds)`, and lay out and paint
`proof.root`. At zero seconds the lens is at (300,150) with diameter 200.
The fixture emits 4,000 instances, a seam, labels, a button and a final eased
lens. WebGPU, WebGL2 and native wgpu render retained lit quad batches and
eased glass. By default the web host tries WebGPU, WebGL2 and then Canvas2D.
Set `forceBackend` to `"webgpu"`, `"webgl2"` or `"canvas"` to select a renderer.
