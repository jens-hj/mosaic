#ifndef MOSAIC_WGPU_H
#define MOSAIC_WGPU_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum MosaicWgpuSurfaceKind {
    MOSAIC_SURFACE_NONE = 0,
    MOSAIC_SURFACE_WAYLAND = 1,
    MOSAIC_SURFACE_XLIB = 2,
    MOSAIC_SURFACE_METAL = 3,
    MOSAIC_SURFACE_WIN32 = 4,
    MOSAIC_SURFACE_ANDROID = 5,
    MOSAIC_SURFACE_HEADLESS = 6
} MosaicWgpuSurfaceKind;

typedef struct MosaicSurfaceHandle {
    uint32_t kind;
    uint32_t _pad;
    uint64_t handle_a;
    uint64_t handle_b;
} MosaicSurfaceHandle;

typedef struct MosaicPathPointGpu {
    float x;
    float y;
    uint32_t contour_end; /* absolute exclusive index */
    uint32_t closed;
} MosaicPathPointGpu;

typedef struct MosaicClipGpu {
    float bounds[4];
    float radii[4];
    float exps[4];
    float rot[4]; /* cos, sin, inverted, next index (-1 ends the chain) */
} MosaicClipGpu;

typedef struct MosaicShapeInstanceGpu {
    float bounds[4];
    float radii[4];
    float exps[4];
    float color[4];
    float params[4];
    float rot_misc[4];
    float clip_bounds[4];
    float clip_radii[4];
    float clip_exps[4];
    float clip_rot[4];
    float spill_a[4];
    float spill_b[4];
    float spill_aux[4];
} MosaicShapeInstanceGpu;

typedef struct MosaicGlyphDrawGpu {
    uint64_t key;
    uint32_t pad0;
    uint32_t pad1;
    float bounds[4];
    float color[4];
    float paint[4];
    float clip_bounds[4];
    float clip_radii[4];
    float clip_exps[4];
    float clip_rot[4];
    float quad_rot[4];
} MosaicGlyphDrawGpu;

typedef struct MosaicImageDrawGpu {
    uint64_t key;
    uint32_t pad0;
    uint32_t pad1;
    float bounds[4];
    float uv[4];
    float clip_bounds[4];
    float clip_radii[4];
    float clip_exps[4];
    float clip_rot[4];
    float quad_rot[4];
} MosaicImageDrawGpu;

typedef struct MosaicTextureUploadHeaderGpu {
    uint64_t key;
    uint32_t width;
    uint32_t height;
    uint32_t pixel_offset;
    uint32_t pad;
} MosaicTextureUploadHeaderGpu;

typedef struct MosaicMaskOpGpu {
    float bounds[4];
    float uv[4];
    float mask_bounds[4];
    float params[4];
    float color[4];
    uint64_t image_key;
    uint32_t composite; /* 0=Add, 1=Subtract, 2=Intersect, 3=Exclude */
    uint32_t pad;       /* Inversion: image params[2], paint params[3]. */
} MosaicMaskOpGpu;

typedef struct MosaicLayerCompositeGpu {
    float opacity_min[4];
    float max_origin[4];
    float outline_bounds[4];
    float outline_radii[4];
    float outline_exps[4];
    float outline_rotation[4];
    float mask_bounds[4];
    float mask_params[4];
    float mask_color[4];
    uint32_t mask_range[4]; /* (mask_op_start, mask_op_count, 0, 0) */
} MosaicLayerCompositeGpu;

typedef struct MosaicFrameTimings {
    uint64_t encode_us;
    uint32_t shape_count;
    uint32_t glyph_count;
    uint32_t backdrop_count;
    uint32_t batch_count;
    /* CPU time spent uploading and recording each stage. */
    uint64_t shapes_us;
    uint64_t glyphs_us;
    uint64_t backdrops_us;
    uint64_t masks_us;
    uint64_t culled_count;
} MosaicFrameTimings;

typedef struct MosaicPaintLayerGpu {
    uint32_t kind;
    uint32_t space;
    uint32_t extend;
    uint32_t layer_count;
    float geom[4];
    float aux[4];
    uint32_t data_start;
    uint32_t data_count;
    uint32_t child_a;
    uint32_t child_b;
} MosaicPaintLayerGpu;

typedef struct MosaicPaintStopGpu {
    float color[4];
    float offset;
    float pad0;
    float pad1;
    float pad2;
} MosaicPaintStopGpu;

typedef struct MosaicSurfaceGpu {
    float tile[4], mapping[4], local[4], profile[4], response[4], optics[4], liquid[4], plane[4];
    float lights[16][4];
} MosaicSurfaceGpu;

typedef struct MosaicContourTile {
    float rect[4], scale, gutter;
} MosaicContourTile;

typedef struct MosaicBackdropParamsGpu {
    uint32_t marks[4]; /* underlay start/count, trim start/count */
    float bounds[4];
    float radii[4];
    float exps[4];
    float rotation[4];
    float transform[4];
    float clip_bounds[4];
    float clip_radii[4];
    float clip_exps[4];
    float clip_rotation[4];
    float refraction[4];
    float displacement[4]; /* (amp, spectral_strength, _, blur_sigma) */
    float uniform0[4];
    float uniform1[4];
    float uniform2[4];
    float uniform3[4];
    float lighting[4]; /* light count, gloss, dispersion, ease_px */
    float lights[16][4];
} MosaicBackdropParamsGpu;

/* `pad` bits on backdrop batches. */
#define MOSAIC_BACKDROP_BEHIND 1u /* sample the snapshot shared by a run of `.Behind` siblings */
#define MOSAIC_BACKDROP_REUSE 2u  /* that snapshot is already current: skip the copy */

typedef struct MosaicQuadInstanceGpu {
    float a[4], b[4], surface[4], color[4];
} MosaicQuadInstanceGpu;

typedef struct MosaicQuadDrawGpu {
    float bounds[4], origin_time[4], light[4], color[4], material[4], shadow[4];
    MosaicClipGpu clip;
} MosaicQuadDrawGpu;

typedef struct MosaicDrawBatchGpu {
    uint32_t kind; /* 0=shapes, 1=backdrop, 2=glyphs, 3=image, 4=push_layer, 5=pop_layer,
                      6=push_foreground_backdrop, 7=pop_foreground_backdrop, 8=lit quads */
    uint32_t start;
    uint32_t count;
    uint32_t pad; /* shapes: pipeline variant; backdrop: MOSAIC_BACKDROP_* bits; quads: shadow=1, halo=2 */
    uint64_t key_hash; /* CPU only: dynamic backdrop identity or quad batch id */
} MosaicDrawBatchGpu;

typedef struct MosaicFrameDesc {
    float logical_width;
    float logical_height;
    float scale;
    uint32_t load_clear;
    float clear_rgba[4];

    const MosaicShapeInstanceGpu *shapes;
    uint32_t shape_count;

    const MosaicPathPointGpu *path_points;
    uint32_t path_point_count;

    const MosaicClipGpu *clips;
    uint32_t clip_count;

    const MosaicGlyphDrawGpu *glyphs;
    uint32_t glyph_count;

    const MosaicTextureUploadHeaderGpu *glyph_uploads;
    uint32_t glyph_upload_count;
    const uint8_t *glyph_upload_pixels;
    uint32_t glyph_upload_pixel_len;

    const MosaicImageDrawGpu *images;
    uint32_t image_count;

    const MosaicTextureUploadHeaderGpu *image_uploads;
    uint32_t image_upload_count;
    const uint8_t *image_upload_pixels;
    uint32_t image_upload_pixel_len;

    const MosaicLayerCompositeGpu *layers;
    uint32_t layer_count;

    const MosaicMaskOpGpu *mask_ops;
    uint32_t mask_op_count;

    const MosaicPaintLayerGpu *paint_layers;
    uint32_t paint_layer_count;

    const MosaicPaintStopGpu *paint_stops;
    uint32_t paint_stop_count;

    const MosaicBackdropParamsGpu *backdrops;
    uint32_t backdrop_count;

    const MosaicDrawBatchGpu *batches;
    uint32_t batch_count;
} MosaicFrameDesc;

uint64_t mosaic_wgpu_create_for_surface(
    const MosaicSurfaceHandle *surface,
    uint32_t phys_width,
    uint32_t phys_height,
    const char *shape_wgsl,
    const char *glyph_wgsl,
    const char *image_wgsl,
    const char *gaussian_wgsl,
    const char *backdrop_wgsl,
    const char *backdrop_spectral_wgsl,
    const char *backdrop_contour_wgsl,
    const char *backdrop_adjacent_wgsl,
    const char *layer_wgsl,
    const char *analytic_layer_wgsl,
    const char *mask_paint_wgsl,
    const char *mask_image_wgsl,
    const char *mask_combine_wgsl,
    const char *masked_layer_wgsl,
    const char *blit_wgsl,
    const char *quad_wgsl
);

uint64_t mosaic_wgpu_create_headless(
    uint32_t phys_width,
    uint32_t phys_height,
    const char *shape_wgsl,
    const char *glyph_wgsl,
    const char *image_wgsl,
    const char *gaussian_wgsl,
    const char *backdrop_wgsl,
    const char *backdrop_spectral_wgsl,
    const char *backdrop_contour_wgsl,
    const char *backdrop_adjacent_wgsl,
    const char *layer_wgsl,
    const char *analytic_layer_wgsl,
    const char *mask_paint_wgsl,
    const char *mask_image_wgsl,
    const char *mask_combine_wgsl,
    const char *masked_layer_wgsl,
    const char *blit_wgsl,
    const char *quad_wgsl
);

uint64_t mosaic_wgpu_adapter_name(uint64_t handle, uint8_t *out, uint64_t cap);
void mosaic_wgpu_headless_size(uint64_t handle, uint32_t *width, uint32_t *height);
void mosaic_wgpu_headless_dump(uint64_t handle, int32_t inspector);
// Borrowed texture and view, valid until resize or destruction.
uint64_t mosaic_wgpu_headless_texture(uint64_t handle);
void mosaic_wgpu_test_fail_alloc(int32_t nth);
uint64_t mosaic_wgpu_test_android_window(const MosaicSurfaceHandle *surface);
uint64_t mosaic_wgpu_headless_view(uint64_t handle);
// Write tightly packed, top-to-bottom RGBA8 pixels. Returns 0 on failure.
int32_t mosaic_wgpu_headless_read(uint64_t handle, uint8_t *out, uint64_t len);

uint64_t mosaic_wgpu_create_from_device(
    uint64_t device_ptr,
    uint64_t queue_ptr,
    uint32_t target_format,
    const char *shape_wgsl,
    const char *glyph_wgsl,
    const char *image_wgsl,
    const char *gaussian_wgsl,
    const char *backdrop_wgsl,
    const char *backdrop_spectral_wgsl,
    const char *backdrop_contour_wgsl,
    const char *backdrop_adjacent_wgsl,
    const char *layer_wgsl,
    const char *analytic_layer_wgsl,
    const char *mask_paint_wgsl,
    const char *mask_image_wgsl,
    const char *mask_combine_wgsl,
    const char *masked_layer_wgsl,
    const char *blit_wgsl,
    const char *quad_wgsl
);

void mosaic_wgpu_begin_frame(uint64_t handle, uint64_t *glyphs, uint32_t *glyph_count,
                             uint64_t *images, uint32_t *image_count);
/* Between begin_frame and submission, retain or upload each live scene batch,
 * then evict absent ids and write just the small per-draw parameters. */
int32_t mosaic_wgpu_retain_contour(uint64_t handle, uint64_t id, uint64_t revision,
                                   float scale, float padding, MosaicContourTile *tile);
int32_t mosaic_wgpu_upload_contour(uint64_t handle, uint64_t id, uint64_t revision,
                                   MosaicContourTile *tile, const uint8_t *pixels, uint64_t len);
int32_t mosaic_wgpu_finish_materials(uint64_t handle, const MosaicSurfaceGpu *data, uint64_t count);
void mosaic_wgpu_contour_stats(uint64_t handle, uint32_t *uploads, uint32_t *resident, uint64_t *copied);
void mosaic_wgpu_quad_stats(uint64_t handle, uint32_t *uploads, uint32_t *resident);
int32_t mosaic_wgpu_retain_quads(uint64_t handle, uint64_t id, uint64_t revision);
int32_t mosaic_wgpu_upload_quads(uint64_t handle, uint64_t id, uint64_t revision,
                                 const MosaicQuadInstanceGpu *data, uint64_t count);
int32_t mosaic_wgpu_finish_quads(uint64_t handle, const MosaicQuadDrawGpu *draws, uint64_t count);
void mosaic_wgpu_set_image_budget(uint64_t handle, uint64_t bytes);
void mosaic_wgpu_destroy(uint64_t handle);
/* Between frames, before releasing the native window. Retains the device and all caches. */
void mosaic_wgpu_detach_surface(uint64_t handle);
int32_t mosaic_wgpu_recreate_surface(uint64_t handle, const MosaicSurfaceHandle *surface,
                                     uint32_t phys_width, uint32_t phys_height);
int32_t mosaic_wgpu_has_surface(uint64_t handle);
int32_t mosaic_wgpu_is_detached(uint64_t handle);
void mosaic_wgpu_resize(uint64_t handle, uint32_t phys_width, uint32_t phys_height);
/* Compiles (or returns cached LRU slot for) a custom WGSL backdrop shader; returns 10+slot or 0 on error. */
uint32_t mosaic_wgpu_compile_backdrop(uint64_t handle, uint64_t key_hash, const char *wgsl);
void mosaic_wgpu_last_timings(uint64_t handle, MosaicFrameTimings *out);
uint64_t mosaic_wgpu_now_us(void);
/* Records scene flattening that began at `start_us` (from `mosaic_wgpu_now_us`) for the next frame. */
void mosaic_wgpu_note_flatten(uint64_t handle, uint64_t start_us, uint64_t culled_count, uint32_t paint_truncated);
uint64_t mosaic_wgpu_last_flatten_us(uint64_t handle);

int32_t mosaic_wgpu_render_surface(
    uint64_t handle,
    float logical_width,
    float logical_height,
    float scale,
    uint32_t load_clear,
    float clear_r,
    float clear_g,
    float clear_b,
    float clear_a,
    const MosaicShapeInstanceGpu *shapes,
    uint32_t shape_count,
    const MosaicPathPointGpu *path_points,
    uint32_t path_point_count,
    const MosaicClipGpu *clips,
    uint32_t clip_count,
    const MosaicGlyphDrawGpu *glyphs,
    uint32_t glyph_count,
    const MosaicTextureUploadHeaderGpu *glyph_uploads,
    uint32_t glyph_upload_count,
    const uint8_t *glyph_upload_pixels,
    uint32_t glyph_upload_pixel_len,
    const MosaicImageDrawGpu *images,
    uint32_t image_count,
    const MosaicTextureUploadHeaderGpu *image_uploads,
    uint32_t image_upload_count,
    const uint8_t *image_upload_pixels,
    uint32_t image_upload_pixel_len,
    const MosaicLayerCompositeGpu *layers,
    uint32_t layer_count,
    const MosaicMaskOpGpu *mask_ops,
    uint32_t mask_op_count,
    const MosaicPaintLayerGpu *paint_layers,
    uint32_t paint_layer_count,
    const MosaicPaintStopGpu *paint_stops,
    uint32_t paint_stop_count,
    const MosaicBackdropParamsGpu *backdrops,
    uint32_t backdrop_count,
    const MosaicDrawBatchGpu *batches,
    uint32_t batch_count
);

/* Load with backdrops needs a borrowed single-sample CopySrc texture matching the target. */
int32_t mosaic_wgpu_encode_into_with_source(
    uint64_t handle,
    uint64_t target_view_ptr,
    uint64_t source_texture_ptr,
    uint32_t phys_width,
    uint32_t phys_height,
    float logical_width,
    float logical_height,
    float scale,
    uint32_t load_clear,
    float clear_r,
    float clear_g,
    float clear_b,
    float clear_a,
    const MosaicShapeInstanceGpu *shapes,
    uint32_t shape_count,
    const MosaicPathPointGpu *path_points,
    uint32_t path_point_count,
    const MosaicClipGpu *clips,
    uint32_t clip_count,
    const MosaicGlyphDrawGpu *glyphs,
    uint32_t glyph_count,
    const MosaicTextureUploadHeaderGpu *glyph_uploads,
    uint32_t glyph_upload_count,
    const uint8_t *glyph_upload_pixels,
    uint32_t glyph_upload_pixel_len,
    const MosaicImageDrawGpu *images,
    uint32_t image_count,
    const MosaicTextureUploadHeaderGpu *image_uploads,
    uint32_t image_upload_count,
    const uint8_t *image_upload_pixels,
    uint32_t image_upload_pixel_len,
    const MosaicLayerCompositeGpu *layers,
    uint32_t layer_count,
    const MosaicMaskOpGpu *mask_ops,
    uint32_t mask_op_count,
    const MosaicPaintLayerGpu *paint_layers,
    uint32_t paint_layer_count,
    const MosaicPaintStopGpu *paint_stops,
    uint32_t paint_stop_count,
    const MosaicBackdropParamsGpu *backdrops,
    uint32_t backdrop_count,
    const MosaicDrawBatchGpu *batches,
    uint32_t batch_count
);

int32_t mosaic_wgpu_encode_into(
    uint64_t handle,
    uint64_t target_view_ptr,
    uint32_t phys_width,
    uint32_t phys_height,
    float logical_width,
    float logical_height,
    float scale,
    uint32_t load_clear,
    float clear_r,
    float clear_g,
    float clear_b,
    float clear_a,
    const MosaicShapeInstanceGpu *shapes,
    uint32_t shape_count,
    const MosaicPathPointGpu *path_points,
    uint32_t path_point_count,
    const MosaicClipGpu *clips,
    uint32_t clip_count,
    const MosaicGlyphDrawGpu *glyphs,
    uint32_t glyph_count,
    const MosaicTextureUploadHeaderGpu *glyph_uploads,
    uint32_t glyph_upload_count,
    const uint8_t *glyph_upload_pixels,
    uint32_t glyph_upload_pixel_len,
    const MosaicImageDrawGpu *images,
    uint32_t image_count,
    const MosaicTextureUploadHeaderGpu *image_uploads,
    uint32_t image_upload_count,
    const uint8_t *image_upload_pixels,
    uint32_t image_upload_pixel_len,
    const MosaicLayerCompositeGpu *layers,
    uint32_t layer_count,
    const MosaicMaskOpGpu *mask_ops,
    uint32_t mask_op_count,
    const MosaicPaintLayerGpu *paint_layers,
    uint32_t paint_layer_count,
    const MosaicPaintStopGpu *paint_stops,
    uint32_t paint_stop_count,
    const MosaicBackdropParamsGpu *backdrops,
    uint32_t backdrop_count,
    const MosaicDrawBatchGpu *batches,
    uint32_t batch_count
);

#ifdef __cplusplus
}
#endif

#endif /* MOSAIC_WGPU_H */
