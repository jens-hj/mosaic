# Mosaic web ABI v5

The stream uses f32 words, logical pixels, straight linear RGBA, and UTF-8 byte spans.
The header is the opcode and a two-word length including the header. Each u32 is
two 16-bit limbs and each u64 is four, least significant first. Decode u64 as
BigInt. The 23 metadata words retain their positions. Word pair 10 now counts
both estimated runs and pending masks. The host rejects other ABI versions.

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

`Refraction.ease_px` is a logical pixel distance. Zero keeps both existing
deflection fades. For positive values keep signed distance for coverage, use
`hypot(d, ease_px) / bezel` for dome depth, retain the two-sample slope and inner
fade, and omit the outer deflection fade. Clamp bezel to half-size and bypass
bending at zero bezel or thickness. WebGPU and WebGL2 average up to 16 samples
along the normal where an eased rim maps one pixel across multiple texels.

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
