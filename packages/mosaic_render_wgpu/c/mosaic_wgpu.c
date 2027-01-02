#include "mosaic_wgpu.h"

#include <webgpu/webgpu.h>
#include <webgpu/wgpu.h>

#include <math.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#else
#include <time.h>
#endif

#if defined(__ANDROID__) && __has_include(<android/log.h>)
#include <android/log.h>
#define MOSAIC_LOG(...) __android_log_print(ANDROID_LOG_INFO, "Mosaic", __VA_ARGS__)
#else
/* Keep stderr for Apple device consoles, desktop hosts and SDK-less builds. */
#define MOSAIC_LOG(...) fprintf(stderr, __VA_ARGS__)
#endif

typedef struct FrameUniformsGpu {
    float viewport[2];
    float scale;
    uint32_t clip_start; /* first clip in geometry_buf, in vec4s */
    float region[4];
} FrameUniformsGpu;

typedef struct BlurInstanceGpu {
    float params[4];
    float rect[4];
} BlurInstanceGpu;

typedef struct MaskInstGpu {
    float a[4];
    float b[4];
    float c[4];
    float d[4];
} MaskInstGpu;

typedef struct GlyphInstanceGpu {
    float bounds[4];
    float uv[4];
    float color[4];
    float paint[4];
    float clip_bounds[4];
    float clip_radii[4];
    float clip_exps[4];
    float clip_rot[4];
    float quad_rot[4];
} GlyphInstanceGpu;

/* Path points and clips share one array of vec4. */
#define GEOMETRY_STRIDE 16u

/* Storage strides and packed vec4 vertex lanes shared with flatten.blood and WGSL. */
_Static_assert(sizeof(MosaicPathPointGpu) == GEOMETRY_STRIDE, "PathPoint storage stride");
_Static_assert(sizeof(MosaicClipGpu) == 4 * GEOMETRY_STRIDE, "ClipGpu storage stride");
_Static_assert(sizeof(MosaicShapeInstanceGpu) == 13 * 16, "shape attributes");
_Static_assert(sizeof(GlyphInstanceGpu) == 9 * 16, "glyph and image attributes");
_Static_assert(sizeof(MaskInstGpu) == 4 * 16, "raster mask attributes");

#define MOSAIC_BLUR_LEVELS 4
#define MOSAIC_ATLAS_DIM 2048
#define MOSAIC_INITIAL_PROGRAMS 64

typedef struct DynamicBackdropSlot {
    uint64_t key_hash;
    uint64_t last_use;
    WGPURenderPipeline pipeline;
    uint8_t occupied;
} DynamicBackdropSlot;

typedef struct AtlasEntry {
    uint64_t key, last_used;
    uint32_t x, y, w, h; /* Zero width denotes an empty slot. */
} AtlasEntry;

typedef struct Shelf {
    uint32_t x, y, row_h;
} Shelf;

typedef struct Atlas {
    WGPUTexture tex;
    WGPUTextureView view;
    WGPUBindGroup bg;
    AtlasEntry *table;
    size_t count, cap;
    Shelf shelf;
    uint32_t dim;
} Atlas;

typedef struct ImageCacheEntry {
    uint64_t key, last_used, bytes;
    WGPUTexture tex;
    WGPUTextureView view;
    WGPUBindGroup bg;
} ImageCacheEntry;

typedef struct Target {
    WGPUTexture tex;
    WGPUTextureView view;
    WGPUBindGroup bg, sample_bg;
    WGPUColor clear;
    int populated;
} Target;

typedef enum GroupKind { GROUP_LAYER = 4, GROUP_FOREGROUND = 6 } GroupKind;

typedef struct OpenGroup {
    GroupKind kind;
    Target target;
    uint32_t params;
} OpenGroup;

_Static_assert(sizeof(MosaicQuadInstanceGpu) == 64, "quad vertex stride");
_Static_assert(sizeof(MosaicQuadDrawGpu) == 160, "quad storage stride");

typedef struct QuadBatch {
    uint64_t id, revision, last_used;
    WGPUBuffer vertices;
    uint32_t count;
} QuadBatch;

_Static_assert(sizeof(MosaicSurfaceGpu) == 24 * 16 && offsetof(MosaicSurfaceGpu, lights) == 8 * 16, "surface storage");
_Static_assert(sizeof(MosaicBackdropParamsGpu) == 33 * 16 && offsetof(MosaicBackdropParamsGpu, lights) == 17 * 16, "backdrop storage");
_Static_assert(sizeof(MosaicContourTile) == 24, "contour tile ABI");

#define CONTOUR_DIM 4096u
typedef struct ContourEntry {
    uint64_t id, revision, retained, used;
    MosaicContourTile tile;
} ContourEntry;

typedef struct MosaicWgpuCtx {
    WGPUTexture contour_tex;
    WGPUTextureView contour_view;
    WGPUBuffer material_buf;
    size_t material_cap, contour_cap, contour_count;
    ContourEntry *contours;
    uint32_t contour_dim, contour_uploads;
    uint64_t copied_pixels;
    WGPUInstance instance;
    WGPUSurface surface;
    int detached;
    WGPUTexture headless_tex;
    WGPUTextureView headless_view;
    WGPUAdapter adapter;
    WGPUDevice device;
    WGPUQueue queue;
    int owns_device;

    WGPUTextureFormat format;
    WGPUPresentMode present_mode;
    WGPUCompositeAlphaMode alpha_mode;
    uint32_t phys_width;
    uint32_t phys_height;

    WGPULimits limits;
    WGPUSampler linear_sampler;
    WGPUBuffer uniform_buf;

    WGPUBindGroupLayout uniform_bgl;
    WGPUBindGroupLayout paint_bgl;
    WGPUBindGroupLayout tex_bgl;
    WGPUBindGroupLayout layer_tex_bgl;
    WGPUBindGroupLayout backdrop_params_bgl;

    WGPUBindGroup uniform_bg;
    WGPUBindGroup paint_bg;
    WGPUBindGroup backdrop_params_bg;

    QuadBatch *quads;
    size_t quad_cap, quad_count, quad_draw_cap;
    uint32_t quad_uploads, quad_draw_count;
    WGPUBuffer quad_draw_buf;
    WGPUBindGroup quad_bg;
    WGPURenderPipeline quad_pipeline, quad_encoded_pipeline;
    WGPUTextureFormat quad_encoded_format;
    WGPUTextureView canvas_encoded;
    WGPURenderPipeline shape_pipeline;
    WGPURenderPipeline solid_box_pipeline;
    WGPURenderPipeline box_pipeline;
    WGPURenderPipeline glyph_pipeline;
    WGPURenderPipeline image_pipeline;
    WGPURenderPipeline blur_pipeline;
    WGPURenderPipeline downsample_pipeline;
    WGPUPipelineLayout backdrop_pl;
    WGPURenderPipeline backdrop_pipeline;
    WGPURenderPipeline backdrop_spectral_pipeline;
    WGPURenderPipeline backdrop_contour_pipeline;
    WGPURenderPipeline backdrop_adjacent_pipeline;
    WGPURenderPipeline layer_pipeline;
    WGPURenderPipeline analytic_layer_pipeline;
    WGPURenderPipeline mask_paint_pipeline;
    WGPURenderPipeline mask_image_pipeline;
    WGPURenderPipeline mask_combine_add_pipeline;
    WGPURenderPipeline mask_combine_sub_pipeline;
    WGPURenderPipeline mask_combine_intersect_pipeline;
    WGPURenderPipeline mask_combine_exclude_pipeline;
    WGPURenderPipeline masked_layer_pipeline;
    WGPURenderPipeline blit_clear_pipeline;
    WGPURenderPipeline blit_blend_pipeline;

    DynamicBackdropSlot *dyn_backdrops;
    size_t dyn_cap;
    MosaicFrameTimings last_timings;
    uint64_t last_flatten_us;
    uint64_t last_culled_count;

    uint64_t frame_token;
    Atlas atlas;
    int warned_atlas_full;
    ImageCacheEntry *images, *staged_images;
    size_t image_count, image_cap, staged_cap;
    uint64_t image_bytes, image_budget;

    /* Grow-only dynamic upload buffers. */
    WGPUBuffer shape_buf;
    size_t shape_cap;
    WGPUBuffer geometry_buf; /* path points, then clips */
    size_t geometry_cap;
    WGPUBuffer glyph_buf;
    size_t glyph_cap;
    GlyphInstanceGpu *glyph_cpu_scratch;
    size_t glyph_cpu_cap;
    WGPUBuffer image_inst_buf;
    size_t image_inst_cap;
    GlyphInstanceGpu *image_cpu_scratch;
    size_t image_cpu_cap;
    MosaicBackdropParamsGpu *patched_backdrops;
    size_t patched_cap;
    BlurInstanceGpu *blur_insts;
    size_t blur_cpu_cap;
    int *bd_levels;
    size_t level_cap;
    MaskInstGpu *mask_insts;
    size_t mask_cpu_cap;
    WGPUBuffer layer_inst_buf;
    size_t layer_inst_cap;
    WGPUBuffer mask_inst_buf;
    size_t mask_inst_cap;
    WGPUBuffer paint_layer_buf;
    size_t paint_layer_cap;
    WGPUBuffer paint_stop_buf;
    size_t paint_stop_cap;
    WGPUBuffer backdrop_buf;
    size_t backdrop_cap;
    WGPUBuffer blur_inst_buf;
    size_t blur_inst_cap;

    /* Offscreen backdrop & layer targets (resized only on window resize). */
    uint32_t offscreen_w;
    uint32_t offscreen_h;
    WGPUTexture canvas_tex;
    WGPUTextureView canvas_view;
    WGPUBindGroup canvas_bg;
    WGPUTexture snapshot_tex;
    WGPUTextureView snapshot_view;
    WGPUBindGroup snapshot_bg;
    /* Snapshot shared by a run of `.Behind` siblings; allocated on first use. */
    WGPUTexture behind_tex;
    WGPUTextureView behind_view;
    WGPUBindGroup behind_bg;

    /* Group targets are pooled by depth, independent of the kind currently using them. */
    OpenGroup *groups;
    size_t group_cap;
    int warned_missing_source;
    int warned_paint_depth;

    /* Pooled RGBA8Unorm mask accumulation + staging targets for multi-mask layers. */
    WGPUTexture mask_accum_tex;
    WGPUTextureView mask_accum_view;
    WGPUBindGroup mask_accum_bg;
    WGPUTexture mask_tmp_tex;
    WGPUTextureView mask_tmp_view;
    WGPUBindGroup mask_tmp_bg;

    /* Pooled ping-pong scratch targets per blur reduction level (0=1x, 1=1/2x, 2=1/4x). */
    WGPUTexture scratch_tex[MOSAIC_BLUR_LEVELS][2];
    WGPUTextureView scratch_view[MOSAIC_BLUR_LEVELS][2];
    WGPUBindGroup scratch_bg[MOSAIC_BLUR_LEVELS][2];
    uint32_t scratch_w[MOSAIC_BLUR_LEVELS];
    uint32_t scratch_h[MOSAIC_BLUR_LEVELS];
} MosaicWgpuCtx;

static WGPUStringView sv(const char *s) {
    WGPUStringView v = WGPU_STRING_VIEW_INIT;
    v.data = s;
    v.length = s ? strlen(s) : 0;
    return v;
}

typedef struct AdapterResult {
    WGPUAdapter adapter;
    int done;
} AdapterResult;

static void on_adapter(
    WGPURequestAdapterStatus status,
    WGPUAdapter adapter,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    AdapterResult *res = (AdapterResult *)userdata1;
    if (status == WGPURequestAdapterStatus_Success) {
        res->adapter = adapter;
    } else if (message.data) {
        MOSAIC_LOG("mosaic_wgpu: adapter error: %.*s\n", (int)message.length, message.data);
    }
    res->done = 1;
}

typedef struct DeviceResult {
    WGPUDevice device;
    int done;
} DeviceResult;

static void on_device(
    WGPURequestDeviceStatus status,
    WGPUDevice device,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)userdata2;
    DeviceResult *res = (DeviceResult *)userdata1;
    if (status == WGPURequestDeviceStatus_Success) {
        res->device = device;
    } else if (message.data) {
        MOSAIC_LOG("mosaic_wgpu: device error: %.*s\n", (int)message.length, message.data);
    }
    res->done = 1;
}

static void on_uncaptured_error(
    WGPUDevice const *device,
    WGPUErrorType type,
    WGPUStringView message,
    void *userdata1,
    void *userdata2
) {
    (void)device;
    (void)userdata1;
    (void)userdata2;
    MOSAIC_LOG("mosaic_wgpu: uncaptured error (%u): %.*s\n",
            (unsigned)type, (int)message.length, message.data ? message.data : "");
}

static WGPUShaderModule create_shader(WGPUDevice device, const char *label, const char *wgsl) {
    WGPUShaderSourceWGSL wgsl_desc = WGPU_SHADER_SOURCE_WGSL_INIT;
    wgsl_desc.code = sv(wgsl);
    WGPUShaderModuleDescriptor desc = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    desc.label = sv(label);
    desc.nextInChain = &wgsl_desc.chain;
    return wgpuDeviceCreateShaderModule(device, &desc);
}

static WGPUBlendState premul_blend_state(void) {
    WGPUBlendState bs = {0};
    bs.color.operation = WGPUBlendOperation_Add;
    bs.color.srcFactor = WGPUBlendFactor_One;
    bs.color.dstFactor = WGPUBlendFactor_OneMinusSrcAlpha;
    bs.alpha.operation = WGPUBlendOperation_Add;
    bs.alpha.srcFactor = WGPUBlendFactor_One;
    bs.alpha.dstFactor = WGPUBlendFactor_OneMinusSrcAlpha;
    return bs;
}

static WGPUBindGroup make_tex_bg(MosaicWgpuCtx *ctx, WGPUTextureView view) {
    WGPUBindGroupEntry entries[2];
    entries[0] = WGPU_BIND_GROUP_ENTRY_INIT;
    entries[0].binding = 0;
    entries[0].textureView = view;
    entries[1] = WGPU_BIND_GROUP_ENTRY_INIT;
    entries[1].binding = 1;
    entries[1].sampler = ctx->linear_sampler;
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = ctx->tex_bgl;
    d.entryCount = 2;
    d.entries = entries;
    return wgpuDeviceCreateBindGroup(ctx->device, &d);
}

static WGPUBindGroup make_layer_tex_bg(MosaicWgpuCtx *ctx, WGPUTextureView view) {
    WGPUBindGroupEntry entry = WGPU_BIND_GROUP_ENTRY_INIT;
    entry.binding = 0;
    entry.textureView = view;
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = ctx->layer_tex_bgl;
    d.entryCount = 1;
    d.entries = &entry;
    return wgpuDeviceCreateBindGroup(ctx->device, &d);
}

static _Thread_local int32_t fail_alloc;

void mosaic_wgpu_test_fail_alloc(int32_t nth) {
    fail_alloc = nth;
}

static int fail_reservation(void) {
    return fail_alloc > 0 && --fail_alloc == 0;
}

/* Failure never invalidates the previous allocation. The test hook only counts growth. */
static int reserve_array(void **p, size_t *cap, size_t needed, size_t elem) {
    if (!elem || needed > SIZE_MAX / elem) return 0;
    if (needed <= *cap) return 1;
    if (fail_reservation()) return 0;
    size_t next = *cap ? *cap : 16;
    while (next < needed) {
        if (next > SIZE_MAX / 2) { next = needed; break; }
        next *= 2;
    }
    if (next > SIZE_MAX / elem) next = needed;
    void *grown = realloc(*p, next * elem);
    if (!grown) return 0;
    *p = grown;
    *cap = next;
    return 1;
}

/* Stage through a real void pointer: a typed pointer's address cannot alias void **. */
#define RESERVE_OR_RETURN(array, capacity, count) do { \
    void *base = (array); \
    if (!reserve_array(&base, &(capacity), (count), sizeof(*(array)))) return 0; \
    (array) = base; \
} while (0)

/* Invalidate dependent bindings immediately, even if a later reservation fails. */
static int ensure_buffer(MosaicWgpuCtx *ctx, WGPUBuffer *buf, size_t *cap,
                         size_t count, size_t stride, WGPUBufferUsage usage,
                         const char *label, WGPUBindGroup *dependent) {
    if (!count) {
        if (!dependent || dependent == &ctx->backdrop_params_bg) return 1;
        count = 1; /* The paint group always binds four storage buffers. */
    }
    if (count > SIZE_MAX / stride) return 0;
    size_t needed = count * stride;
    if (*buf && *cap >= needed) return 1;
    uint64_t limit = ctx->limits.maxBufferSize;
    if (usage == WGPUBufferUsage_Storage && ctx->limits.maxStorageBufferBindingSize < limit)
        limit = ctx->limits.maxStorageBufferBindingSize;
    if (needed > limit || fail_reservation()) return 0;
    size_t next = *cap ? *cap : 256;
    while (next < needed) {
        if (next > SIZE_MAX / 2 || next > limit / 2) { next = needed; break; }
        next *= 2;
    }
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.label = sv(label);
    desc.size = next;
    desc.usage = usage | WGPUBufferUsage_CopyDst;
    WGPUBuffer grown = wgpuDeviceCreateBuffer(ctx->device, &desc);
    if (!grown) return 0;
    if (dependent && *dependent) {
        wgpuBindGroupRelease(*dependent);
        *dependent = NULL;
    }
    if ((buf == &ctx->geometry_buf || buf == &ctx->material_buf) && ctx->quad_bg) {
        wgpuBindGroupRelease(ctx->quad_bg);
        ctx->quad_bg = NULL;
    }
    if ((buf == &ctx->geometry_buf || buf == &ctx->material_buf) && ctx->backdrop_params_bg) {
        wgpuBindGroupRelease(ctx->backdrop_params_bg);
        ctx->backdrop_params_bg = NULL;
    }
    if (*buf) wgpuBufferRelease(*buf);
    *buf = grown;
    *cap = next;
    return 1;
}

static int reserve_frame(MosaicWgpuCtx *ctx, const MosaicFrameDesc *f) {
    if (f->clip_count && !f->clips) return 0;
    if (f->backdrop_count > UINT32_MAX / 3) return 0;
    size_t blur_count = (size_t)f->backdrop_count * 3;
    RESERVE_OR_RETURN(ctx->glyph_cpu_scratch, ctx->glyph_cpu_cap, f->glyph_count);
    RESERVE_OR_RETURN(ctx->image_cpu_scratch, ctx->image_cpu_cap, f->image_count);
    RESERVE_OR_RETURN(ctx->patched_backdrops, ctx->patched_cap, f->backdrop_count);
    RESERVE_OR_RETURN(ctx->blur_insts, ctx->blur_cpu_cap, blur_count);
    RESERVE_OR_RETURN(ctx->bd_levels, ctx->level_cap, f->backdrop_count);
    RESERVE_OR_RETURN(ctx->mask_insts, ctx->mask_cpu_cap, f->mask_op_count);

    return ensure_buffer(ctx, &ctx->shape_buf, &ctx->shape_cap, f->shape_count, sizeof(MosaicShapeInstanceGpu),
                         WGPUBufferUsage_Vertex, "mosaic_shapes", NULL) &&
           ensure_buffer(ctx, &ctx->glyph_buf, &ctx->glyph_cap, f->glyph_count, sizeof(GlyphInstanceGpu),
                         WGPUBufferUsage_Vertex, "mosaic_glyphs", NULL) &&
           ensure_buffer(ctx, &ctx->image_inst_buf, &ctx->image_inst_cap, f->image_count, sizeof(GlyphInstanceGpu),
                         WGPUBufferUsage_Vertex, "mosaic_images", NULL) &&
           ensure_buffer(ctx, &ctx->layer_inst_buf, &ctx->layer_inst_cap, f->layer_count, sizeof(MosaicLayerCompositeGpu),
                         WGPUBufferUsage_Vertex, "mosaic_layers", NULL) &&
           ensure_buffer(ctx, &ctx->mask_inst_buf, &ctx->mask_inst_cap, f->mask_op_count, sizeof(MaskInstGpu),
                         WGPUBufferUsage_Vertex, "mosaic_masks", NULL) &&
           ensure_buffer(ctx, &ctx->geometry_buf, &ctx->geometry_cap, (size_t)f->path_point_count + (size_t)f->clip_count * 4,
                         GEOMETRY_STRIDE, WGPUBufferUsage_Storage, "mosaic_geometry", &ctx->paint_bg) &&
           ensure_buffer(ctx, &ctx->paint_layer_buf, &ctx->paint_layer_cap, f->paint_layer_count, sizeof(MosaicPaintLayerGpu),
                         WGPUBufferUsage_Storage, "mosaic_paint_layers", &ctx->paint_bg) &&
           ensure_buffer(ctx, &ctx->paint_stop_buf, &ctx->paint_stop_cap, f->paint_stop_count, sizeof(MosaicPaintStopGpu),
                         WGPUBufferUsage_Storage, "mosaic_paint_stops", &ctx->paint_bg) &&
           ensure_buffer(ctx, &ctx->backdrop_buf, &ctx->backdrop_cap, f->backdrop_count, sizeof(MosaicBackdropParamsGpu),
                         WGPUBufferUsage_Storage, "mosaic_backdrops", &ctx->backdrop_params_bg) &&
           ensure_buffer(ctx, &ctx->blur_inst_buf, &ctx->blur_inst_cap, blur_count, sizeof(BlurInstanceGpu),
                         WGPUBufferUsage_Vertex, "mosaic_blur_insts", NULL);
}

static uint32_t hash_u64(uint64_t k) {
    k ^= k >> 33;
    k *= 0xff51afd7ed558ccdULL;
    k ^= k >> 33;
    k *= 0xc4ceb9fe1a85ec53ULL;
    k ^= k >> 33;
    return (uint32_t)k;
}

/* Tables are powers of two at most half full. No tombstones: eviction rebuilds the table. */
static AtlasEntry *atlas_slot(const Atlas *a, uint64_t key) {
    size_t i = hash_u64(key) & (a->cap - 1);
    while (a->table[i].w && a->table[i].key != key) i = (i + 1) & (a->cap - 1);
    return &a->table[i];
}

static void release_atlas(Atlas *a) {
    if (a->bg) wgpuBindGroupRelease(a->bg);
    if (a->view) wgpuTextureViewRelease(a->view);
    if (a->tex) wgpuTextureRelease(a->tex);
    free(a->table);
    *a = (Atlas){0};
}

static int create_atlas_texture(MosaicWgpuCtx *ctx, Atlas *a) {
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_glyph_atlas");
    td.size = (WGPUExtent3D){a->dim, a->dim, 1};
    td.format = WGPUTextureFormat_R8Unorm;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst | WGPUTextureUsage_CopySrc;
    a->tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (a->tex) a->view = wgpuTextureCreateView(a->tex, NULL);
    if (a->view) a->bg = make_tex_bg(ctx, a->view);
    return a->bg != NULL;
}

/* Leave a zero texel on all sides. No region is reused within a texture's lifetime:
 * new WebGPU textures are zero-initialized, including the gutters between copies. */
static int place_glyph(Shelf *s, uint32_t dim, AtlasEntry *e) {
    if (e->w > dim - 2 || e->h > dim - 2) return 0;
    if (s->x + e->w + 2 > dim) {
        s->x = 0;
        s->y += s->row_h;
        s->row_h = 0;
    }
    if (s->y + e->h + 2 > dim) return 0;
    e->x = s->x + 1;
    e->y = s->y + 1;
    s->x += e->w + 2;
    if (s->row_h < e->h + 2) s->row_h = e->h + 2;
    return 1;
}

static int allocate_index(Atlas *a, size_t count) {
    if (!count || count > SIZE_MAX / 2) return 0;
    RESERVE_OR_RETURN(a->table, a->cap, count * 2);
    memset(a->table, 0, a->cap * sizeof(AtlasEntry));
    return 1;
}

static int append_glyphs(Atlas *a, const MosaicFrameDesc *f, uint64_t token) {
    for (uint32_t i = 0; i < f->glyph_upload_count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &f->glyph_uploads[i];
        AtlasEntry *e = atlas_slot(a, h->key);
        if (e->w) continue;
        *e = (AtlasEntry){.key=h->key, .last_used=token, .w=h->width, .h=h->height};
        if (!place_glyph(&a->shelf, a->dim, e)) return 0;
        a->count++;
    }
    return 1;
}

static int copy_live_glyphs(MosaicWgpuCtx *ctx, const Atlas *next) {
    const Atlas *old = &ctx->atlas;
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(ctx->device, NULL);
    if (!enc) return 0;
    for (size_t i = 0; i < old->cap; i++) {
        const AtlasEntry *e = &old->table[i];
        if (!e->w || e->last_used != ctx->frame_token) continue;
        const AtlasEntry *dest = atlas_slot(next, e->key);
        WGPUTexelCopyTextureInfo src = {.texture=old->tex, .origin={e->x, e->y, 0}, .aspect=WGPUTextureAspect_All};
        WGPUTexelCopyTextureInfo dst = {.texture=next->tex, .origin={dest->x, dest->y, 0}, .aspect=WGPUTextureAspect_All};
        WGPUExtent3D ext = {e->w, e->h, 1};
        wgpuCommandEncoderCopyTextureToTexture(enc, &src, &dst, &ext);
    }
    WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(enc, NULL);
    wgpuCommandEncoderRelease(enc);
    if (!cmd) return 0;
    wgpuQueueSubmit(ctx->queue, 1, &cmd);
    wgpuCommandBufferRelease(cmd);
    return 1;
}

/* Plan the entire upload batch before writing a texel. On overflow, repack only live
 * draws and pending uploads. New glyphs are written after the old-to-new copy. */
static int prepare_atlas(MosaicWgpuCtx *ctx, const MosaicFrameDesc *f) {
    Atlas *a = &ctx->atlas;
    if (!f->glyph_upload_count) return 1;
    Shelf trial = a->shelf;
    int compact = 0;
    size_t additions = 0;
    for (uint32_t i = 0; i < f->glyph_upload_count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &f->glyph_uploads[i];
        AtlasEntry *resident = atlas_slot(a, h->key);
        if (resident->w == h->width && resident->h == h->height) {
            resident->last_used = ctx->frame_token;
            continue;
        }
        if (resident->w) {
            resident->last_used = 0; /* Replaced by a differently sized upload. */
            compact = 1;
        }
        AtlasEntry e = {.w=h->width, .h=h->height};
        if (!place_glyph(&trial, a->dim, &e)) compact = 1;
        additions++;
    }
    if (additions > SIZE_MAX - a->count) return 0;
    if (!compact) {
        if (a->count + additions > a->cap / 2) {
            Atlas index = {0};
            if (!allocate_index(&index, a->count + additions)) return 0;
            for (size_t i = 0; i < a->cap; i++) {
                if (a->table[i].w) *atlas_slot(&index, a->table[i].key) = a->table[i];
            }
            free(a->table);
            a->table = index.table;
            a->cap = index.cap;
        }
        return append_glyphs(a, f, ctx->frame_token);
    }

    Atlas next = {.dim=a->dim};
    if (!allocate_index(&next, a->count + additions)) return 0;
    for (;;) {
        int fits = 1;
        for (size_t i = 0; i < a->cap; i++) {
            AtlasEntry e = a->table[i];
            if (!e.w || e.last_used != ctx->frame_token) continue;
            if (!place_glyph(&next.shelf, next.dim, &e)) { fits = 0; break; }
            *atlas_slot(&next, e.key) = e;
            next.count++;
        }
        if (fits && append_glyphs(&next, f, ctx->frame_token)) break;
        uint32_t limit = ctx->limits.maxTextureDimension2D;
        if (next.dim >= limit) {
            if (!ctx->warned_atlas_full) {
                MOSAIC_LOG("mosaic_wgpu: glyph working set exceeds %u x %u atlas\n", limit, limit);
                ctx->warned_atlas_full = 1;
            }
            release_atlas(&next);
            return 0;
        }
        next.dim = next.dim > limit / 2 ? limit : next.dim * 2;
        next.shelf = (Shelf){0};
        next.count = 0;
        memset(next.table, 0, next.cap * sizeof(AtlasEntry));
    }
    if (!create_atlas_texture(ctx, &next) || !copy_live_glyphs(ctx, &next)) {
        release_atlas(&next);
        return 0;
    }
    release_atlas(a);
    *a = next;
    return 1;
}

static ImageCacheEntry *image_find(MosaicWgpuCtx *ctx, uint64_t key) {
    for (size_t i = 0; i < ctx->image_count; i++) {
        if (ctx->images[i].key == key) return &ctx->images[i];
    }
    return NULL;
}

static WGPUBindGroup image_find_bg(MosaicWgpuCtx *ctx, uint64_t key) {
    ImageCacheEntry *e = image_find(ctx, key);
    return e ? e->bg : NULL;
}

void mosaic_wgpu_begin_frame(uint64_t handle, uint64_t *glyphs, uint32_t *glyph_count,
                             uint64_t *images, uint32_t *image_count) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    ctx->frame_token++;
    ctx->contour_uploads = 0;
    ctx->copied_pixels = 0;
    ctx->quad_uploads = ctx->quad_draw_count = 0;
    uint32_t ng = 0, ni = 0;
    for (uint32_t i = 0; i < *glyph_count; i++) {
        AtlasEntry *e = atlas_slot(&ctx->atlas, glyphs[i]);
        if (e->w) e->last_used = ctx->frame_token;
        else glyphs[ng++] = glyphs[i];
    }
    for (uint32_t i = 0; i < *image_count; i++) {
        ImageCacheEntry *e = image_find(ctx, images[i]);
        if (e) e->last_used = ctx->frame_token;
        else images[ni++] = images[i];
    }
    *glyph_count = ng;
    *image_count = ni;
}

static QuadBatch *find_quads(MosaicWgpuCtx *ctx, uint64_t id) {
    for (size_t i = 0; i < ctx->quad_count; ++i)
        if (ctx->quads[i].id == id) return &ctx->quads[i];
    return NULL;
}

void mosaic_wgpu_quad_stats(uint64_t handle, uint32_t *uploads, uint32_t *resident) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    *uploads = ctx->quad_uploads;
    *resident = (uint32_t)ctx->quad_count;
}

int32_t mosaic_wgpu_retain_quads(uint64_t handle, uint64_t id, uint64_t revision) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    QuadBatch *batch = find_quads(ctx, id);
    if (!batch || batch->revision != revision) return 0;
    batch->last_used = ctx->frame_token;
    return 1;
}

int32_t mosaic_wgpu_upload_quads(uint64_t handle, uint64_t id, uint64_t revision,
                                 const MosaicQuadInstanceGpu *data, uint64_t count) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    if (count > UINT32_MAX || count > SIZE_MAX / sizeof(*data) || (count && !data)) return 0;
    if (mosaic_wgpu_retain_quads(handle, id, revision)) return 1;
    QuadBatch *batch = find_quads(ctx, id);
    if (!batch) {
        if (ctx->quad_count == UINT32_MAX) return 0;
        RESERVE_OR_RETURN(ctx->quads, ctx->quad_cap, ctx->quad_count + 1);
    }
    // Allocate before replacing the old revision so a failed update is retryable.
    WGPUBuffer vertices = NULL;
    size_t bytes = 0;
    if (count) {
        if (!ensure_buffer(ctx, &vertices, &bytes, (size_t)count, sizeof(*data),
                           WGPUBufferUsage_Vertex, "mosaic_quads", NULL)) return 0;
        wgpuQueueWriteBuffer(ctx->queue, vertices, 0, data, (size_t)count * sizeof(*data));
        ctx->quad_uploads++;
    }
    if (!batch) batch = &ctx->quads[ctx->quad_count++];
    else if (batch->vertices) wgpuBufferRelease(batch->vertices);
    *batch = (QuadBatch){id, revision, ctx->frame_token, vertices, (uint32_t)count};
    return 1;
}

int32_t mosaic_wgpu_finish_quads(uint64_t handle, const MosaicQuadDrawGpu *draws, uint64_t count) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    for (size_t i = 0; i < ctx->quad_count;) {
        QuadBatch *batch = &ctx->quads[i];
        if (batch->last_used == ctx->frame_token) { ++i; continue; }
        if (batch->vertices) wgpuBufferRelease(batch->vertices);
        *batch = ctx->quads[--ctx->quad_count];
    }
    if (!count) return 1;
    if (!draws || count > UINT32_MAX / 18 ||
        !ensure_buffer(ctx, &ctx->quad_draw_buf, &ctx->quad_draw_cap, (size_t)count, sizeof(*draws),
                       WGPUBufferUsage_Storage, "mosaic_quad_draws", &ctx->quad_bg)) return 0;
    ctx->quad_draw_count = (uint32_t)count;
    wgpuQueueWriteBuffer(ctx->queue, ctx->quad_draw_buf, 0, draws, (size_t)count * sizeof(*draws));
    return 1;
}

void mosaic_wgpu_set_image_budget(uint64_t handle, uint64_t bytes) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (ctx) ctx->image_budget = bytes;
}

static void release_image(ImageCacheEntry *e) {
    if (e->bg) wgpuBindGroupRelease(e->bg);
    if (e->view) wgpuTextureViewRelease(e->view);
    if (e->tex) wgpuTextureRelease(e->tex);
    *e = (ImageCacheEntry){0};
}

static void evict_images(MosaicWgpuCtx *ctx) {
    while (ctx->image_bytes > ctx->image_budget) {
        ImageCacheEntry *oldest = NULL;
        for (size_t i = 0; i < ctx->image_count; i++) {
            ImageCacheEntry *e = &ctx->images[i];
            if (ctx->frame_token - e->last_used > 2 && (!oldest || e->last_used < oldest->last_used))
                oldest = e;
        }
        if (!oldest) return;
        ctx->image_bytes -= oldest->bytes;
        release_image(oldest);
        *oldest = ctx->images[--ctx->image_count];
    }
}

static int valid_uploads(const MosaicTextureUploadHeaderGpu *headers, uint32_t count,
                         const uint8_t *pixels, uint32_t len, uint32_t channels) {
    if (count && (!headers || !pixels)) return 0;
    for (uint32_t i = 0; i < count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &headers[i];
        uint32_t end = i + 1 < count ? headers[i + 1].pixel_offset : len;
        if (!h->width || !h->height || end > len || h->pixel_offset > end ||
            (uint64_t)h->width * h->height > (end - h->pixel_offset) / channels) return 0;
    }
    return 1;
}

static int stage_images(MosaicWgpuCtx *ctx, const MosaicFrameDesc *f) {
    if (f->image_upload_count > SIZE_MAX - ctx->image_count) return 0;
    RESERVE_OR_RETURN(ctx->images, ctx->image_cap, ctx->image_count + f->image_upload_count);
    RESERVE_OR_RETURN(ctx->staged_images, ctx->staged_cap, f->image_upload_count);
    for (uint32_t i = 0; i < f->image_upload_count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &f->image_uploads[i];
        ImageCacheEntry *e = &ctx->staged_images[i];
        *e = (ImageCacheEntry){.key=h->key, .last_used=ctx->frame_token, .bytes=(uint64_t)h->width * h->height * 4};
        WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
        td.label = sv("mosaic_image");
        td.size = (WGPUExtent3D){h->width, h->height, 1};
        td.format = WGPUTextureFormat_RGBA8UnormSrgb;
        td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
        if (h->width <= ctx->limits.maxTextureDimension2D && h->height <= ctx->limits.maxTextureDimension2D)
            e->tex = wgpuDeviceCreateTexture(ctx->device, &td);
        if (e->tex) e->view = wgpuTextureCreateView(e->tex, NULL);
        if (e->view) e->bg = make_tex_bg(ctx, e->view);
        if (!e->bg) {
            for (uint32_t j = 0; j <= i; j++) release_image(&ctx->staged_images[j]);
            return 0;
        }
    }
    return 1;
}

static void write_texture(MosaicWgpuCtx *ctx, WGPUTexture tex, uint32_t x, uint32_t y,
                          const MosaicTextureUploadHeaderGpu *h, const uint8_t *pixels, uint32_t channels) {
    WGPUTexelCopyTextureInfo dst = {.texture=tex, .origin={x, y, 0}, .aspect=WGPUTextureAspect_All};
    WGPUTexelCopyBufferLayout layout = {.bytesPerRow=h->width * channels, .rowsPerImage=h->height};
    WGPUExtent3D ext = {h->width, h->height, 1};
    wgpuQueueWriteTexture(ctx->queue, &dst, pixels + h->pixel_offset,
                          (size_t)layout.bytesPerRow * h->height, &layout, &ext);
}

/* One non-sRGB texture for every pipeline that can walk clips. Keep the
 * placeholder tiny for renderers that never encounter a contour. */
static int contour_texture(MosaicWgpuCtx *ctx, uint32_t dim) {
    if (ctx->contour_dim >= dim) return 1;
    if (dim > ctx->limits.maxTextureDimension2D || fail_reservation()) return 0;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_contours");
    td.size = (WGPUExtent3D){dim, dim, 1};
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    WGPUTexture tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!tex) return 0;
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);
    if (!view) { wgpuTextureRelease(tex); return 0; }
    if (ctx->paint_bg) wgpuBindGroupRelease(ctx->paint_bg);
    if (ctx->quad_bg) wgpuBindGroupRelease(ctx->quad_bg);
    if (ctx->backdrop_params_bg) wgpuBindGroupRelease(ctx->backdrop_params_bg);
    ctx->paint_bg = ctx->quad_bg = ctx->backdrop_params_bg = NULL;
    if (ctx->contour_view) wgpuTextureViewRelease(ctx->contour_view);
    if (ctx->contour_tex) wgpuTextureRelease(ctx->contour_tex);
    ctx->contour_view = view;
    ctx->contour_tex = tex;
    ctx->contour_dim = dim;
    return 1;
}

void mosaic_wgpu_contour_stats(uint64_t handle, uint32_t *uploads, uint32_t *resident, uint64_t *copied) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    *uploads = ctx->contour_uploads;
    *resident = (uint32_t)ctx->contour_count;
    *copied = ctx->copied_pixels;
}

int32_t mosaic_wgpu_retain_contour(uint64_t handle, uint64_t id, uint64_t revision,
                                   float scale, float padding, MosaicContourTile *tile) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    for (size_t i = 0; i < ctx->contour_count; ++i) {
        ContourEntry *e = &ctx->contours[i];
        if (e->id != id || e->revision != revision) continue;
        e->retained = ctx->frame_token;
        if (scale == 0) return 1; /* retained by Scene.clear, eligible for LRU */
        if (scale > e->tile.scale || padding * e->tile.scale > e->tile.gutter - 1) return 0;
        *tile = e->tile;
        e->used = ctx->frame_token;
        return 1;
    }
    return 0;
}

/* First fit at existing bottom and right edges. No repack can move a tile
 * already referenced in this submission. Evict cold entries only on misses. */
static int place_contour(MosaicWgpuCtx *ctx, MosaicContourTile *tile) {
    for (;;) {
        size_t oldest = SIZE_MAX;
        for (size_t row = 0; row <= ctx->contour_count; ++row) {
            uint32_t x = 0, y = 0;
            if (row) {
                const ContourEntry *e = &ctx->contours[row - 1];
                y = (uint32_t)(e->tile.rect[1] + e->tile.rect[3]);
                if (e->used != ctx->frame_token && (oldest == SIZE_MAX || e->used < ctx->contours[oldest].used))
                    oldest = row - 1;
            }
            if (y + tile->rect[3] > CONTOUR_DIM) continue;
            while (x + tile->rect[2] <= CONTOUR_DIM) {
                uint32_t prev = x;
                for (size_t j = 0; j < ctx->contour_count; ++j) {
                    const float *r = ctx->contours[j].tile.rect;
                    if (y < r[1] + r[3] && y + tile->rect[3] > r[1] &&
                        x < r[0] + r[2] && x + tile->rect[2] > r[0]) x = (uint32_t)(r[0] + r[2]);
                }
                if (prev == x) { tile->rect[0] = (float)x; tile->rect[1] = (float)y; return 1; }
            }
        }
        if (oldest == SIZE_MAX) return 0;
        ctx->contours[oldest] = ctx->contours[--ctx->contour_count];
    }
}

int32_t mosaic_wgpu_upload_contour(uint64_t handle, uint64_t id, uint64_t revision,
                                   MosaicContourTile *tile, const uint8_t *pixels, uint64_t len) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    if (!pixels || !tile || !(tile->scale > 0) || !(tile->gutter >= 1)) return 0;
    float w = tile->rect[2], h = tile->rect[3];
    if (!(w >= 2 && h >= 2 && w <= CONTOUR_DIM && h <= CONTOUR_DIM) ||
        w != floorf(w) || h != floorf(h) || len != (uint64_t)w * (uint64_t)h * 4) return 0;
    if (!contour_texture(ctx, CONTOUR_DIM)) return 0;
    RESERVE_OR_RETURN(ctx->contours, ctx->contour_cap, ctx->contour_count + 1);
    for (size_t i = 0; i < ctx->contour_count; ++i) {
        if (ctx->contours[i].id == id) {
            if (ctx->contours[i].used == ctx->frame_token) return 0;
            ctx->contours[i] = ctx->contours[--ctx->contour_count];
            break;
        }
    }
    if (!place_contour(ctx, tile)) return -1; /* pinned atlas full, evaluate segments */
    MosaicTextureUploadHeaderGpu header = {.width=(uint32_t)w, .height=(uint32_t)h};
    write_texture(ctx, ctx->contour_tex, (uint32_t)tile->rect[0], (uint32_t)tile->rect[1], &header, pixels, 4);
    ctx->contours[ctx->contour_count++] = (ContourEntry){id, revision, ctx->frame_token, ctx->frame_token, *tile};
    ctx->contour_uploads++;
    return 1;
}

int32_t mosaic_wgpu_finish_materials(uint64_t handle, const MosaicSurfaceGpu *data, uint64_t count) {
    MosaicWgpuCtx *ctx = (void *)(uintptr_t)handle;
    for (size_t i = 0; i < ctx->contour_count;) {
        if (ctx->contours[i].retained == ctx->frame_token) { ++i; continue; }
        ctx->contours[i] = ctx->contours[--ctx->contour_count];
    }
    if (!data || !count || count > 16777216 ||
        !ensure_buffer(ctx, &ctx->material_buf, &ctx->material_cap, (size_t)count, sizeof(*data),
                       WGPUBufferUsage_Storage, "mosaic_materials", &ctx->paint_bg)) return 0;
    if (count > 1) wgpuQueueWriteBuffer(ctx->queue, ctx->material_buf, 0, data, (size_t)count * sizeof(*data));
    return 1;
}

static int upload_textures(MosaicWgpuCtx *ctx, const MosaicFrameDesc *f) {
    if (!valid_uploads(f->glyph_uploads, f->glyph_upload_count, f->glyph_upload_pixels, f->glyph_upload_pixel_len, 1) ||
        !valid_uploads(f->image_uploads, f->image_upload_count, f->image_upload_pixels, f->image_upload_pixel_len, 4) ||
        !stage_images(ctx, f)) return 0;
    if (!prepare_atlas(ctx, f)) {
        for (uint32_t i = 0; i < f->image_upload_count; i++) release_image(&ctx->staged_images[i]);
        return 0;
    }
    for (uint32_t i = 0; i < f->glyph_upload_count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &f->glyph_uploads[i];
        const AtlasEntry *e = atlas_slot(&ctx->atlas, h->key);
        write_texture(ctx, ctx->atlas.tex, e->x, e->y, h, f->glyph_upload_pixels, 1);
    }
    for (uint32_t i = 0; i < f->image_upload_count; i++) {
        const MosaicTextureUploadHeaderGpu *h = &f->image_uploads[i];
        ImageCacheEntry *entry = image_find(ctx, h->key);
        if (entry) {
            ctx->image_bytes -= entry->bytes;
            release_image(entry);
        } else {
            entry = &ctx->images[ctx->image_count++];
        }
        *entry = ctx->staged_images[i];
        ctx->image_bytes += entry->bytes;
        write_texture(ctx, entry->tex, 0, 0, h, f->image_upload_pixels, 4);
    }
    return 1;
}

static void release_offscreen(MosaicWgpuCtx *ctx) {
    if (ctx->canvas_bg) { wgpuBindGroupRelease(ctx->canvas_bg); ctx->canvas_bg = NULL; }
    if (ctx->canvas_encoded) { wgpuTextureViewRelease(ctx->canvas_encoded); ctx->canvas_encoded = NULL; }
    if (ctx->canvas_view) { wgpuTextureViewRelease(ctx->canvas_view); ctx->canvas_view = NULL; }
    if (ctx->canvas_tex) { wgpuTextureRelease(ctx->canvas_tex); ctx->canvas_tex = NULL; }
    if (ctx->snapshot_bg) { wgpuBindGroupRelease(ctx->snapshot_bg); ctx->snapshot_bg = NULL; }
    if (ctx->snapshot_view) { wgpuTextureViewRelease(ctx->snapshot_view); ctx->snapshot_view = NULL; }
    if (ctx->snapshot_tex) { wgpuTextureRelease(ctx->snapshot_tex); ctx->snapshot_tex = NULL; }
    if (ctx->behind_bg) { wgpuBindGroupRelease(ctx->behind_bg); ctx->behind_bg = NULL; }
    if (ctx->behind_view) { wgpuTextureViewRelease(ctx->behind_view); ctx->behind_view = NULL; }
    if (ctx->behind_tex) { wgpuTextureRelease(ctx->behind_tex); ctx->behind_tex = NULL; }
    for (size_t d = 0; d < ctx->group_cap; d++) {
        Target *t = &ctx->groups[d].target;
        if (t->bg) wgpuBindGroupRelease(t->bg);
        if (t->sample_bg) wgpuBindGroupRelease(t->sample_bg);
        if (t->view) wgpuTextureViewRelease(t->view);
        if (t->tex) wgpuTextureRelease(t->tex);
        *t = (Target){0};
    }
    if (ctx->mask_accum_bg) { wgpuBindGroupRelease(ctx->mask_accum_bg); ctx->mask_accum_bg = NULL; }
    if (ctx->mask_accum_view) { wgpuTextureViewRelease(ctx->mask_accum_view); ctx->mask_accum_view = NULL; }
    if (ctx->mask_accum_tex) { wgpuTextureRelease(ctx->mask_accum_tex); ctx->mask_accum_tex = NULL; }
    if (ctx->mask_tmp_bg) { wgpuBindGroupRelease(ctx->mask_tmp_bg); ctx->mask_tmp_bg = NULL; }
    if (ctx->mask_tmp_view) { wgpuTextureViewRelease(ctx->mask_tmp_view); ctx->mask_tmp_view = NULL; }
    if (ctx->mask_tmp_tex) { wgpuTextureRelease(ctx->mask_tmp_tex); ctx->mask_tmp_tex = NULL; }
    for (int lvl = 0; lvl < MOSAIC_BLUR_LEVELS; lvl++) {
        for (int i = 0; i < 2; i++) {
            if (ctx->scratch_bg[lvl][i]) { wgpuBindGroupRelease(ctx->scratch_bg[lvl][i]); ctx->scratch_bg[lvl][i] = NULL; }
            if (ctx->scratch_view[lvl][i]) { wgpuTextureViewRelease(ctx->scratch_view[lvl][i]); ctx->scratch_view[lvl][i] = NULL; }
            if (ctx->scratch_tex[lvl][i]) { wgpuTextureRelease(ctx->scratch_tex[lvl][i]); ctx->scratch_tex[lvl][i] = NULL; }
        }
        ctx->scratch_w[lvl] = 0;
        ctx->scratch_h[lvl] = 0;
    }
    ctx->offscreen_w = 0;
    ctx->offscreen_h = 0;
}

static int ensure_offscreen(MosaicWgpuCtx *ctx, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (ctx->canvas_tex && ctx->offscreen_w == w && ctx->offscreen_h == h) {
        return 1;
    }
    release_offscreen(ctx);

    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = w;
    td.size.height = h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = ctx->format;

    td.label = sv("mosaic_canvas");
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
    // A compatible UNORM view lets quads match Canvas2D's encoded sRGB
    // blending in place. Glass still samples the original linear-light view.
    if (ctx->quad_encoded_pipeline) {
        td.viewFormatCount = 1;
        td.viewFormats = &ctx->quad_encoded_format;
    }
    ctx->canvas_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    td.viewFormatCount = 0;
    td.viewFormats = NULL;
    if (!ctx->canvas_tex) return 0;
    ctx->canvas_view = wgpuTextureCreateView(ctx->canvas_tex, NULL);
    if (!ctx->canvas_view) return 0;
    ctx->canvas_bg = make_tex_bg(ctx, ctx->canvas_view);
    if (!ctx->canvas_bg) return 0;

    td.label = sv("mosaic_snapshot");
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst | WGPUTextureUsage_RenderAttachment;
    ctx->snapshot_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!ctx->snapshot_tex) return 0;
    ctx->snapshot_view = wgpuTextureCreateView(ctx->snapshot_tex, NULL);
    if (!ctx->snapshot_view) return 0;
    ctx->snapshot_bg = make_tex_bg(ctx, ctx->snapshot_view);
    if (!ctx->snapshot_bg) return 0;

    ctx->offscreen_w = w;
    ctx->offscreen_h = h;
    return 1;
}

static int ensure_behind_snapshot(MosaicWgpuCtx *ctx) {
    if (ctx->behind_tex) return 1;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_behind_snapshot");
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = ctx->offscreen_w;
    td.size.height = ctx->offscreen_h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst | WGPUTextureUsage_RenderAttachment;
    ctx->behind_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!ctx->behind_tex) return 0;
    ctx->behind_view = wgpuTextureCreateView(ctx->behind_tex, NULL);
    if (!ctx->behind_view) return 0;
    ctx->behind_bg = make_tex_bg(ctx, ctx->behind_view);
    if (!ctx->behind_bg) return 0;
    return 1;
}

static int ensure_layer_target(MosaicWgpuCtx *ctx, Target *t) {
    if (t->bg) return 1;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_layer");
    td.size = (WGPUExtent3D){ctx->offscreen_w, ctx->offscreen_h, 1};
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopySrc;
    t->tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (t->tex) t->view = wgpuTextureCreateView(t->tex, NULL);
    if (t->view) {
        t->bg = make_layer_tex_bg(ctx, t->view);
        t->sample_bg = make_tex_bg(ctx, t->view);
    }
    return t->bg && t->sample_bg;
}

static int ensure_mask_targets(MosaicWgpuCtx *ctx) {
    if (ctx->mask_accum_tex && ctx->mask_tmp_tex) return 1;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = ctx->offscreen_w;
    td.size.height = ctx->offscreen_h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = WGPUTextureFormat_RGBA8Unorm;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding;

    td.label = sv("mosaic_mask_accum");
    ctx->mask_accum_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!ctx->mask_accum_tex) return 0;
    ctx->mask_accum_view = wgpuTextureCreateView(ctx->mask_accum_tex, NULL);
    if (!ctx->mask_accum_view) return 0;
    ctx->mask_accum_bg = make_layer_tex_bg(ctx, ctx->mask_accum_view);
    if (!ctx->mask_accum_bg) return 0;

    td.label = sv("mosaic_mask_tmp");
    ctx->mask_tmp_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!ctx->mask_tmp_tex) return 0;
    ctx->mask_tmp_view = wgpuTextureCreateView(ctx->mask_tmp_tex, NULL);
    if (!ctx->mask_tmp_view) return 0;
    ctx->mask_tmp_bg = make_layer_tex_bg(ctx, ctx->mask_tmp_view);
    if (!ctx->mask_tmp_bg) return 0;
    return 1;
}

static int ensure_scratch_level(MosaicWgpuCtx *ctx, int lvl, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (ctx->scratch_tex[lvl][0] && ctx->scratch_w[lvl] == w && ctx->scratch_h[lvl] == h) {
        return 1;
    }
    for (int i = 0; i < 2; i++) {
        if (ctx->scratch_bg[lvl][i]) { wgpuBindGroupRelease(ctx->scratch_bg[lvl][i]); ctx->scratch_bg[lvl][i] = NULL; }
        if (ctx->scratch_view[lvl][i]) { wgpuTextureViewRelease(ctx->scratch_view[lvl][i]); ctx->scratch_view[lvl][i] = NULL; }
        if (ctx->scratch_tex[lvl][i]) { wgpuTextureRelease(ctx->scratch_tex[lvl][i]); ctx->scratch_tex[lvl][i] = NULL; }
    }
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = w;
    td.size.height = h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding;
    for (int i = 0; i < 2; i++) {
        td.label = sv(i == 0 ? "mosaic_blur_0" : "mosaic_blur_1");
        ctx->scratch_tex[lvl][i] = wgpuDeviceCreateTexture(ctx->device, &td);
        if (!ctx->scratch_tex[lvl][i]) return 0;
        ctx->scratch_view[lvl][i] = wgpuTextureCreateView(ctx->scratch_tex[lvl][i], NULL);
        if (!ctx->scratch_view[lvl][i]) return 0;
        ctx->scratch_bg[lvl][i] = make_tex_bg(ctx, ctx->scratch_view[lvl][i]);
        if (!ctx->scratch_bg[lvl][i]) return 0;
    }
    ctx->scratch_w[lvl] = w;
    ctx->scratch_h[lvl] = h;
    return 1;
}

static int init_pipelines(
    MosaicWgpuCtx *ctx,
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
) {
    ctx->limits = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(ctx->device, &ctx->limits) != WGPUStatus_Success) return 0;
    WGPUSamplerDescriptor samp_desc = WGPU_SAMPLER_DESCRIPTOR_INIT;
    samp_desc.label = sv("mosaic_linear_clamp");
    samp_desc.addressModeU = WGPUAddressMode_ClampToEdge;
    samp_desc.addressModeV = WGPUAddressMode_ClampToEdge;
    samp_desc.addressModeW = WGPUAddressMode_ClampToEdge;
    samp_desc.magFilter = WGPUFilterMode_Linear;
    samp_desc.minFilter = WGPUFilterMode_Linear;
    samp_desc.mipmapFilter = WGPUMipmapFilterMode_Linear;
    samp_desc.maxAnisotropy = 1;
    ctx->linear_sampler = wgpuDeviceCreateSampler(ctx->device, &samp_desc);

    WGPUBufferDescriptor udesc = WGPU_BUFFER_DESCRIPTOR_INIT;
    udesc.label = sv("mosaic_uniforms");
    udesc.size = sizeof(FrameUniformsGpu);
    udesc.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst;
    ctx->uniform_buf = wgpuDeviceCreateBuffer(ctx->device, &udesc);
    if (!ctx->uniform_buf || !ctx->linear_sampler) return 0;

    /* Group 0: Uniforms. */
    {
        WGPUBindGroupLayoutEntry e = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        e.binding = 0;
        e.visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
        e.buffer.type = WGPUBufferBindingType_Uniform;
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_uniform_bgl");
        d.entryCount = 1;
        d.entries = &e;
        ctx->uniform_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);

        WGPUBindGroupEntry ge = WGPU_BIND_GROUP_ENTRY_INIT;
        ge.binding = 0;
        ge.buffer = ctx->uniform_buf;
        ge.offset = 0;
        ge.size = sizeof(FrameUniformsGpu);
        WGPUBindGroupDescriptor gd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        gd.label = sv("mosaic_uniform_bg");
        gd.layout = ctx->uniform_bgl;
        gd.entryCount = 1;
        gd.entries = &ge;
        ctx->uniform_bg = wgpuDeviceCreateBindGroup(ctx->device, &gd);
    }

    if (!contour_texture(ctx, 1) ||
        !ensure_buffer(ctx, &ctx->material_buf, &ctx->material_cap, 1, sizeof(MosaicSurfaceGpu),
                       WGPUBufferUsage_Storage, "mosaic_materials", &ctx->paint_bg)) return 0;
    WGPUBindGroupLayoutEntry fields = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
    fields.binding = 4;
    fields.visibility = WGPUShaderStage_Fragment;
    fields.texture.sampleType = WGPUTextureSampleType_Float;
    fields.texture.viewDimension = WGPUTextureViewDimension_2D;
    WGPUBindGroupLayoutEntry materials = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
    materials.binding = 5;
    materials.visibility = WGPUShaderStage_Fragment;
    materials.buffer.type = WGPUBufferBindingType_ReadOnlyStorage;

    /* Paint group: paint_layers (0), paint_stops (1), geometry (2), contour_map (4), materials (5).
     * open_device allows four storage buffers per stage. */
    {
        WGPUBindGroupLayoutEntry entries[5];
        for (int i = 0; i < 3; i++) {
            entries[i] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
            entries[i].binding = (uint32_t)i;
            entries[i].visibility = WGPUShaderStage_Fragment;
            entries[i].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
        }
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_paint_bgl");
        entries[3] = fields;
        entries[4] = materials;
        d.entryCount = 5;
        d.entries = entries;
        ctx->paint_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);
    }

    /* Texture + Sampler BGL. */
    {
        WGPUBindGroupLayoutEntry entries[2];
        entries[0] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        entries[0].binding = 0;
        entries[0].visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
        entries[0].texture.sampleType = WGPUTextureSampleType_Float;
        entries[0].texture.viewDimension = WGPUTextureViewDimension_2D;

        entries[1] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        entries[1].binding = 1;
        entries[1].visibility = WGPUShaderStage_Fragment;
        entries[1].sampler.type = WGPUSamplerBindingType_Filtering;

        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_tex_bgl");
        d.entryCount = 2;
        d.entries = entries;
        ctx->tex_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);
    }

    /* Layer texture-only BGL (uses textureLoad, no sampler). */
    {
        WGPUBindGroupLayoutEntry e = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        e.binding = 0;
        e.visibility = WGPUShaderStage_Fragment;
        e.texture.sampleType = WGPUTextureSampleType_Float;
        e.texture.viewDimension = WGPUTextureViewDimension_2D;
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_layer_tex_bgl");
        d.entryCount = 1;
        d.entries = &e;
        ctx->layer_tex_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);
    }

    /* Backdrop or quad params (0) and shared geometry and field bindings (2, 4, 5). */
    {
        WGPUBindGroupLayoutEntry entries[4];
        entries[0] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        entries[0].binding = 0;
        entries[0].visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
        entries[0].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
        entries[1] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        entries[1].binding = 2;
        entries[1].visibility = WGPUShaderStage_Fragment;
        entries[1].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_backdrop_params_bgl");
        entries[2] = fields;
        entries[3] = materials;
        d.entryCount = 4;
        d.entries = entries;
        ctx->backdrop_params_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);
    }

    ctx->image_budget = 512ULL * 1024 * 1024;
    ctx->atlas.dim = MOSAIC_ATLAS_DIM;
    if (!allocate_index(&ctx->atlas, 128) || !create_atlas_texture(ctx, &ctx->atlas)) return 0;

    WGPUBlendState premul = premul_blend_state();

    /* 1. Shape SDF pipeline. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_shape_shader", shape_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->paint_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[13];
        for (uint32_t i = 0; i < 13; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicShapeInstanceGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 13;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_shape_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->shape_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        frag.entryPoint = sv("fs_solid_box");
        rpd.label = sv("mosaic_solid_box_pipeline");
        ctx->solid_box_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        frag.entryPoint = sv("fs_box");
        rpd.label = sv("mosaic_box_pipeline");
        ctx->box_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* Retained vertex geometry with small, independently animated draw records. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_quad_shader", quad_wgsl);
        if (!mod) return 0;
        WGPUBindGroupLayout groups[] = {ctx->uniform_bgl, ctx->backdrop_params_bgl};
        WGPUPipelineLayoutDescriptor layout = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        layout.bindGroupLayoutCount = 2;
        layout.bindGroupLayouts = groups;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &layout);
        if (!pl) { wgpuShaderModuleRelease(mod); return 0; }
        WGPUVertexAttribute attrs[4];
        for (uint32_t i = 0; i < 4; ++i) {
            attrs[i] = WGPU_VERTEX_ATTRIBUTE_INIT;
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = i * 16;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicQuadInstanceGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 4;
        vbl.attributes = attrs;
        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;
        WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        desc.label = sv("mosaic_quad_pipeline");
        desc.layout = pl;
        desc.vertex.module = mod;
        desc.vertex.entryPoint = sv("vs_main");
        desc.vertex.bufferCount = 1;
        desc.vertex.buffers = &vbl;
        desc.fragment = &frag;
        ctx->quad_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &desc);
        if (ctx->format == WGPUTextureFormat_BGRA8UnormSrgb || ctx->format == WGPUTextureFormat_RGBA8UnormSrgb) {
            ctx->quad_encoded_format = ctx->format == WGPUTextureFormat_BGRA8UnormSrgb
                ? WGPUTextureFormat_BGRA8Unorm : WGPUTextureFormat_RGBA8Unorm;
            ct.format = ctx->quad_encoded_format;
            desc.label = sv("mosaic_quad_encoded_pipeline");
            frag.entryPoint = sv("fs_encoded");
            ctx->quad_encoded_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &desc);
        }
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 2. Glyph atlas pipeline. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_glyph_shader", glyph_wgsl);
        WGPUBindGroupLayout bgls[3] = { ctx->uniform_bgl, ctx->tex_bgl, ctx->paint_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 3;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[9];
        for (uint32_t i = 0; i < 9; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(GlyphInstanceGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 9;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_glyph_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->glyph_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 3. Image textured-quad pipeline (`image.wgsl`). */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_image_shader", image_wgsl);
        WGPUBindGroupLayout bgls[3] = { ctx->uniform_bgl, ctx->tex_bgl, ctx->paint_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 3;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[9];
        for (uint32_t i = 0; i < 9; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(GlyphInstanceGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 9;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_image_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->image_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 4. Gaussian blur pipeline. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_gaussian_shader", gaussian_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[2];
        attrs[0].format = WGPUVertexFormat_Float32x4;
        attrs[0].offset = 0;
        attrs[0].shaderLocation = 0;
        attrs[1].format = WGPUVertexFormat_Float32x4;
        attrs[1].offset = 16;
        attrs[1].shaderLocation = 1;

        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(BlurInstanceGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 2;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = NULL;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_blur");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_blur_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->blur_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        frag.entryPoint = sv("fs_downsample");
        rpd.label = sv("mosaic_downsample_pipeline");
        ctx->downsample_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 5. Dynamic refracting glass base + spectral chromatic backdrop pipelines. */
    {
        WGPUBindGroupLayout bgls[3] = { ctx->uniform_bgl, ctx->tex_bgl, ctx->backdrop_params_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 3;
        pld.bindGroupLayouts = bgls;
        ctx->backdrop_pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_backdrop_shader", backdrop_wgsl);
        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_backdrop_pipeline");
        rpd.layout = ctx->backdrop_pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->backdrop_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuShaderModuleRelease(mod);

        WGPUShaderModule smod = create_shader(ctx->device, "mosaic_backdrop_spectral", backdrop_spectral_wgsl);
        frag.module = smod;
        rpd.label = sv("mosaic_backdrop_spectral_pipeline");
        rpd.vertex.module = smod;
        ctx->backdrop_spectral_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuShaderModuleRelease(smod);

        WGPUShaderModule cmod = create_shader(ctx->device, "mosaic_backdrop_contour", backdrop_contour_wgsl);
        frag.module = cmod;
        rpd.label = sv("mosaic_backdrop_contour_pipeline");
        rpd.vertex.module = cmod;
        ctx->backdrop_contour_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuShaderModuleRelease(cmod);

        WGPUShaderModule amod = create_shader(ctx->device, "mosaic_backdrop_adjacent", backdrop_adjacent_wgsl);
        frag.module = amod;
        rpd.label = sv("mosaic_backdrop_adjacent_pipeline");
        rpd.vertex.module = amod;
        ctx->backdrop_adjacent_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuShaderModuleRelease(amod);
    }

    /* 6. Offscreen group opacity + analytic masked layer composite pipelines. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_layer_shader", layer_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->layer_tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[2];
        attrs[0].format = WGPUVertexFormat_Float32x4;
        attrs[0].offset = 0;
        attrs[0].shaderLocation = 0;
        attrs[1].format = WGPUVertexFormat_Float32x4;
        attrs[1].offset = 16;
        attrs[1].shaderLocation = 1;

        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicLayerCompositeGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 2;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_layer_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->layer_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    if (analytic_layer_wgsl && analytic_layer_wgsl[0]) {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_analytic_layer_shader", analytic_layer_wgsl);
        WGPUBindGroupLayout bgls[3] = { ctx->uniform_bgl, ctx->layer_tex_bgl, ctx->paint_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 3;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[9];
        for (uint32_t i = 0; i < 9; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicLayerCompositeGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 9;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_analytic_layer_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->analytic_layer_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 6b. Multi-mask pipelines (`mask_paint.wgsl`, `mask_image.wgsl`, `mask_combine.wgsl`, `masked_layer.wgsl`). */
    if (mask_paint_wgsl && mask_paint_wgsl[0]) {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_mask_paint_shader", mask_paint_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->paint_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[3];
        for (uint32_t i = 0; i < 3; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MaskInstGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 3;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = WGPUTextureFormat_RGBA8Unorm;
        ct.blend = NULL;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_mask_paint_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->mask_paint_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    if (mask_image_wgsl && mask_image_wgsl[0]) {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_mask_image_shader", mask_image_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[4];
        for (uint32_t i = 0; i < 4; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MaskInstGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 4;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = WGPUTextureFormat_RGBA8Unorm;
        ct.blend = NULL;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_mask_image_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->mask_image_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    if (mask_combine_wgsl && mask_combine_wgsl[0]) {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_mask_combine_shader", mask_combine_wgsl);
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->layer_tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[2];
        attrs[0].format = WGPUVertexFormat_Float32x4;
        attrs[0].offset = 0;
        attrs[0].shaderLocation = 0;
        attrs[1].format = WGPUVertexFormat_Float32x4;
        attrs[1].offset = 16;
        attrs[1].shaderLocation = 1;

        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicLayerCompositeGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 2;
        vbl.attributes = attrs;

        WGPUBlendState bs_add = {0};
        bs_add.color.operation = WGPUBlendOperation_Add;
        bs_add.color.srcFactor = WGPUBlendFactor_One;
        bs_add.color.dstFactor = WGPUBlendFactor_One;
        bs_add.alpha = bs_add.color;

        WGPUBlendState bs_sub = {0};
        bs_sub.color.operation = WGPUBlendOperation_ReverseSubtract;
        bs_sub.color.srcFactor = WGPUBlendFactor_One;
        bs_sub.color.dstFactor = WGPUBlendFactor_One;
        bs_sub.alpha = bs_sub.color;

        WGPUBlendState bs_int = {0};
        bs_int.color.operation = WGPUBlendOperation_Add;
        bs_int.color.srcFactor = WGPUBlendFactor_DstAlpha;
        bs_int.color.dstFactor = WGPUBlendFactor_Zero;
        bs_int.alpha = bs_int.color;

        /* src * (1 - dst) + dst * (1 - src) == |src - dst| for binary coverage. */
        WGPUBlendState bs_xor = {0};
        bs_xor.color.operation = WGPUBlendOperation_Add;
        bs_xor.color.srcFactor = WGPUBlendFactor_OneMinusDstAlpha;
        bs_xor.color.dstFactor = WGPUBlendFactor_OneMinusSrcAlpha;
        bs_xor.alpha = bs_xor.color;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = WGPUTextureFormat_RGBA8Unorm;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ct.blend = &bs_add;
        rpd.label = sv("mosaic_mask_combine_add");
        ctx->mask_combine_add_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        ct.blend = &bs_sub;
        rpd.label = sv("mosaic_mask_combine_sub");
        ctx->mask_combine_sub_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        ct.blend = &bs_int;
        rpd.label = sv("mosaic_mask_combine_intersect");
        ctx->mask_combine_intersect_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        ct.blend = &bs_xor;
        rpd.label = sv("mosaic_mask_combine_exclude");
        ctx->mask_combine_exclude_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    if (masked_layer_wgsl && masked_layer_wgsl[0]) {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_masked_layer_shader", masked_layer_wgsl);
        WGPUBindGroupLayout bgls[3] = { ctx->uniform_bgl, ctx->layer_tex_bgl, ctx->layer_tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 3;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUVertexAttribute attrs[6];
        for (uint32_t i = 0; i < 6; i++) {
            attrs[i].format = WGPUVertexFormat_Float32x4;
            attrs[i].offset = (uint64_t)i * 16u;
            attrs[i].shaderLocation = i;
        }
        WGPUVertexBufferLayout vbl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
        vbl.arrayStride = sizeof(MosaicLayerCompositeGpu);
        vbl.stepMode = WGPUVertexStepMode_Instance;
        vbl.attributeCount = 6;
        vbl.attributes = attrs;

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = &premul;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_masked_layer_pipeline");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.vertex.bufferCount = 1;
        rpd.vertex.buffers = &vbl;
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->masked_layer_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    /* 7. Fullscreen canvas blit/composite pipelines. */
    {
        WGPUShaderModule mod = create_shader(ctx->device, "mosaic_blit_shader", blit_wgsl);
        WGPUBindGroupLayout bgls[1] = { ctx->tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 1;
        pld.bindGroupLayouts = bgls;
        WGPUPipelineLayout pl = wgpuDeviceCreatePipelineLayout(ctx->device, &pld);

        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = ctx->format;
        ct.blend = NULL;
        ct.writeMask = WGPUColorWriteMask_All;

        WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
        frag.module = mod;
        frag.entryPoint = sv("fs_main");
        frag.targetCount = 1;
        frag.targets = &ct;

        WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rpd.label = sv("mosaic_blit_clear");
        rpd.layout = pl;
        rpd.vertex.module = mod;
        rpd.vertex.entryPoint = sv("vs_main");
        rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
        rpd.multisample.count = 1;
        rpd.multisample.mask = 0xFFFFFFFFu;
        rpd.fragment = &frag;

        ctx->blit_clear_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        ct.blend = &premul;
        rpd.label = sv("mosaic_blit_blend");
        ctx->blit_blend_pipeline = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);

        wgpuPipelineLayoutRelease(pl);
        wgpuShaderModuleRelease(mod);
    }

    return ctx->quad_pipeline && ctx->shape_pipeline && ctx->solid_box_pipeline && ctx->box_pipeline &&
           ctx->glyph_pipeline && ctx->image_pipeline &&
           ctx->blur_pipeline && ctx->downsample_pipeline && ctx->backdrop_pl &&
           ctx->backdrop_pipeline && ctx->backdrop_spectral_pipeline &&
           ctx->backdrop_contour_pipeline && ctx->backdrop_adjacent_pipeline &&
           ctx->layer_pipeline && ctx->mask_paint_pipeline && ctx->mask_image_pipeline &&
           ctx->mask_combine_add_pipeline && ctx->mask_combine_sub_pipeline &&
           ctx->mask_combine_intersect_pipeline && ctx->mask_combine_exclude_pipeline &&
           ctx->masked_layer_pipeline &&
           ctx->blit_clear_pipeline && ctx->blit_blend_pipeline;
}

static void configure_surface(MosaicWgpuCtx *ctx) {
    if (!ctx->surface || !ctx->device) {
        return;
    }
    if (ctx->phys_width == 0) ctx->phys_width = 1;
    if (ctx->phys_height == 0) ctx->phys_height = 1;
    WGPUSurfaceConfiguration cfg = WGPU_SURFACE_CONFIGURATION_INIT;
    cfg.device = ctx->device;
    cfg.format = ctx->format;
    cfg.usage = WGPUTextureUsage_RenderAttachment;
    cfg.width = ctx->phys_width;
    cfg.height = ctx->phys_height;
    cfg.presentMode = ctx->present_mode;
    cfg.alphaMode = ctx->alpha_mode;
    wgpuSurfaceConfigure(ctx->surface, &cfg);
}

static WGPUSurface create_surface(WGPUInstance instance, const MosaicSurfaceHandle *s,
                                  WGPUProcInstanceCreateSurface create) {
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    if (s->kind == MOSAIC_SURFACE_ANDROID) {
        if (!s->handle_a) return NULL;
        WGPUSurfaceSourceAndroidNativeWindow android = WGPU_SURFACE_SOURCE_ANDROID_NATIVE_WINDOW_INIT;
        android.window = (void *)(uintptr_t)s->handle_a;
        desc.nextInChain = &android.chain;
        return create(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_WAYLAND) {
        WGPUSurfaceSourceWaylandSurface wl = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
        wl.display = (void *)(uintptr_t)s->handle_a;
        wl.surface = (void *)(uintptr_t)s->handle_b;
        desc.nextInChain = &wl.chain;
        return create(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_XLIB) {
        WGPUSurfaceSourceXlibWindow xlib = WGPU_SURFACE_SOURCE_XLIB_WINDOW_INIT;
        xlib.display = (void *)(uintptr_t)s->handle_a;
        xlib.window = s->handle_b;
        desc.nextInChain = &xlib.chain;
        return create(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_METAL) {
        if (!s->handle_a) return NULL;
        WGPUSurfaceSourceMetalLayer ml = WGPU_SURFACE_SOURCE_METAL_LAYER_INIT;
        ml.layer = (void *)(uintptr_t)s->handle_a;
        desc.nextInChain = &ml.chain;
        return create(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_WIN32) {
        WGPUSurfaceSourceWindowsHWND hwnd = WGPU_SURFACE_SOURCE_WINDOWS_HWND_INIT;
        hwnd.hinstance = (void *)(uintptr_t)s->handle_a;
        hwnd.hwnd = (void *)(uintptr_t)s->handle_b;
        desc.nextInChain = &hwnd.chain;
        return create(instance, &desc);
    }
    return NULL;
}

/* Inspect the actual descriptor on desktop without passing a fake ANativeWindow to wgpu. */
static WGPUSurface inspect_android_window(WGPUInstance instance, const WGPUSurfaceDescriptor *desc) {
    (void)instance;
    if (!desc->nextInChain || desc->nextInChain->sType != WGPUSType_SurfaceSourceAndroidNativeWindow) return NULL;
    const WGPUSurfaceSourceAndroidNativeWindow *source = (const void *)desc->nextInChain;
    return (WGPUSurface)source->window;
}

uint64_t mosaic_wgpu_test_android_window(const MosaicSurfaceHandle *surface) {
    return (uintptr_t)create_surface(NULL, surface, inspect_android_window);
}

// AllowProcessEvents callbacks are delivered by the thread pumping this instance.
// On timeout the caller deliberately leaves userdata alive for a late callback.
static int wait_for_callback(WGPUInstance instance, const int *done) {
    uint64_t start = mosaic_wgpu_now_us();
    while (!*done) {
        wgpuInstanceProcessEvents(instance);
        if (!*done && mosaic_wgpu_now_us() - start >= 10000000ULL) {
            MOSAIC_LOG("mosaic_wgpu: callback timed out\n");
            return 0;
        }
    }
    return 1;
}

/* MOSAIC_WARP_DLL selects a build of Direct3D's software adapter instead of the one in System32.
 * Windows hands out the first loaded module of that name to every later request for it. */
static WGPUInstance create_instance(const WGPUInstanceDescriptor *desc) {
#ifdef _WIN32
    wchar_t path[MAX_PATH];
    DWORD length = GetEnvironmentVariableW(L"MOSAIC_WARP_DLL", path, MAX_PATH);
    if (length && (length >= MAX_PATH || !LoadLibraryW(path))) {
        MOSAIC_LOG("mosaic_wgpu: could not load MOSAIC_WARP_DLL\n");
        return NULL;
    }
#endif
    return wgpuCreateInstance(desc);
}

// Takes ownership of instance and (when present) surface, even on failure.
static MosaicWgpuCtx *open_device(WGPUInstance instance, WGPUSurface surface) {
    MosaicWgpuCtx *ctx = calloc(1, sizeof(*ctx));
    if (!ctx) {
        if (surface) wgpuSurfaceRelease(surface);
        wgpuInstanceRelease(instance);
        return NULL;
    }
    ctx->owns_device = 1;
    ctx->instance = instance;
    ctx->surface = surface;

    WGPURequestAdapterOptions aopt = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    aopt.compatibleSurface = ctx->surface;
    aopt.powerPreference = WGPUPowerPreference_HighPerformance;
    AdapterResult *ares = calloc(1, sizeof(*ares));
    if (!ares) goto fail;
    WGPURequestAdapterCallbackInfo acb = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    acb.mode = WGPUCallbackMode_AllowProcessEvents;
    acb.callback = on_adapter;
    acb.userdata1 = ares;
    wgpuInstanceRequestAdapter(ctx->instance, &aopt, acb);
    if (!wait_for_callback(instance, &ares->done)) goto fail;
    ctx->adapter = ares->adapter;
    free(ares);
    if (!ctx->adapter) goto fail;
    if (getenv("MOSAIC_WGPU_LOG") != NULL) {
        WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
        if (wgpuAdapterGetInfo(ctx->adapter, &info) == WGPUStatus_Success) {
            MOSAIC_LOG("mosaic_wgpu: adapter=%.*s driver=%.*s backend=%u\n",
                    (int)info.device.length, info.device.data ? info.device.data : "",
                    (int)info.description.length, info.description.data ? info.description.data : "",
                    (unsigned)info.backendType);
            wgpuAdapterInfoFreeMembers(info);
        }
        WGPULimits most = WGPU_LIMITS_INIT;
        if (wgpuAdapterGetLimits(ctx->adapter, &most) == WGPUStatus_Success) {
            MOSAIC_LOG("mosaic_wgpu: adapter limits storage_buffers=%u inter_stage=%u texture_2d=%u buffer=%llu\n",
                    (unsigned)most.maxStorageBuffersPerShaderStage, (unsigned)most.maxInterStageShaderVariables,
                    (unsigned)most.maxTextureDimension2D, (unsigned long long)most.maxBufferSize);
        }
    }

    WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
    ddesc.label = sv("mosaic_device");
    ddesc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;
    /* wgpu-native drops to its downlevel limits when an adapter misses one default. Every iOS GPU
     * does, with 15 inter-stage variables against 16. Ask for these on all platforms, so a shader
     * that outgrows an iPhone fails on the desktop too. Undefined fields keep wgpu's choice. */
    WGPULimits limits = WGPU_LIMITS_INIT;
    limits.maxStorageBuffersPerShaderStage = 4;
    limits.maxInterStageShaderVariables = 15;
    ddesc.requiredLimits = &limits;
    DeviceResult *dres = calloc(1, sizeof(*dres));
    if (!dres) goto fail;
    WGPURequestDeviceCallbackInfo dcb = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dcb.mode = WGPUCallbackMode_AllowProcessEvents;
    dcb.callback = on_device;
    dcb.userdata1 = dres;
    wgpuAdapterRequestDevice(ctx->adapter, &ddesc, dcb);
    if (!wait_for_callback(instance, &dres->done)) goto fail;
    ctx->device = dres->device;
    free(dres);
    if (!ctx->device) goto fail;
    ctx->queue = wgpuDeviceGetQueue(ctx->device);

    if (!ctx->queue) goto fail;
    return ctx;

fail:
    mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
    return NULL;
}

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
) {
    if (!surface || surface->kind == MOSAIC_SURFACE_NONE) return 0;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    WGPUInstance instance = create_instance(&idesc);
    if (!instance) return 0;
    WGPUSurface target = create_surface(instance, surface, wgpuInstanceCreateSurface);
    if (!target) {
        wgpuInstanceRelease(instance);
        return 0;
    }
    MosaicWgpuCtx *ctx = open_device(instance, target);
    if (!ctx) return 0;
    ctx->phys_width = phys_width > 0 ? phys_width : 1;
    ctx->phys_height = phys_height > 0 ? phys_height : 1;

    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    wgpuSurfaceGetCapabilities(ctx->surface, ctx->adapter, &caps);
    ctx->format = WGPUTextureFormat_BGRA8UnormSrgb;
    if (caps.formatCount > 0 && caps.formats) {
        ctx->format = caps.formats[0];
        for (size_t i = 0; i < caps.formatCount; i++) {
            if (caps.formats[i] == WGPUTextureFormat_BGRA8UnormSrgb ||
                caps.formats[i] == WGPUTextureFormat_RGBA8UnormSrgb) {
                ctx->format = caps.formats[i];
                break;
            }
        }
    }
    ctx->present_mode = WGPUPresentMode_Fifo;
    const char *pm_env = getenv("MOSAIC_PRESENT_MODE");
    if (pm_env && strcmp(pm_env, "mailbox") == 0) {
        for (size_t i = 0; i < caps.presentModeCount; i++) {
            if (caps.presentModes[i] == WGPUPresentMode_Mailbox) {
                ctx->present_mode = WGPUPresentMode_Mailbox;
                break;
            }
        }
    }
    ctx->alpha_mode = WGPUCompositeAlphaMode_Opaque;
    if (caps.alphaModeCount > 0 && caps.alphaModes) {
        ctx->alpha_mode = caps.alphaModes[0];
        for (size_t i = 0; i < caps.alphaModeCount; i++) {
            if (caps.alphaModes[i] == WGPUCompositeAlphaMode_Premultiplied) {
                ctx->alpha_mode = WGPUCompositeAlphaMode_Premultiplied;
                break;
            }
        }
    }
    wgpuSurfaceCapabilitiesFreeMembers(caps);

    configure_surface(ctx);
    if (!init_pipelines(ctx, shape_wgsl, glyph_wgsl, image_wgsl, gaussian_wgsl,
                        backdrop_wgsl, backdrop_spectral_wgsl,
                        backdrop_contour_wgsl, backdrop_adjacent_wgsl,
                        layer_wgsl, analytic_layer_wgsl,
                        mask_paint_wgsl, mask_image_wgsl,
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl, quad_wgsl)) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    return (uint64_t)(uintptr_t)ctx;
}

/* Keep the old texture and dimensions together until both replacements exist. */
static int resize_headless(MosaicWgpuCtx *ctx, uint32_t phys_width, uint32_t phys_height) {
    if (!phys_width || !phys_height) return 0;
    if (ctx->phys_width == phys_width && ctx->phys_height == phys_height) return 1;
    WGPULimits limits = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(ctx->device, &limits) != WGPUStatus_Success ||
        phys_width > limits.maxTextureDimension2D || phys_height > limits.maxTextureDimension2D ||
        ((4ULL * phys_width + 255) & ~255ULL) * phys_height > limits.maxBufferSize) {
        return 0;
    }
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_headless");
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){phys_width, phys_height, 1};
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
    WGPUTexture tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (!tex) return 0;
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);
    if (!view) {
        wgpuTextureRelease(tex);
        return 0;
    }
    if (ctx->headless_view) wgpuTextureViewRelease(ctx->headless_view);
    if (ctx->headless_tex) wgpuTextureRelease(ctx->headless_tex);
    ctx->headless_tex = tex;
    ctx->headless_view = view;
    ctx->phys_width = phys_width;
    ctx->phys_height = phys_height;
    return 1;
}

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
) {
    if (!phys_width || !phys_height) return 0;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    /* Never probe EGL/GL, which can connect to a display even without a surface.
     * VK_DRIVER_FILES can restrict Vulkan to llvmpipe or a hardware ICD. */
    WGPUInstanceExtras extras = {0};
    extras.chain.sType = (WGPUSType)WGPUSType_InstanceExtras;
    extras.backends = WGPUInstanceBackend_Primary;
    idesc.nextInChain = &extras.chain;
    WGPUInstance instance = create_instance(&idesc);
    if (!instance) return 0;
    MosaicWgpuCtx *ctx = open_device(instance, NULL);
    if (!ctx) return 0;
    ctx->format = WGPUTextureFormat_BGRA8UnormSrgb;
    if (!resize_headless(ctx, phys_width, phys_height) ||
        !init_pipelines(ctx, shape_wgsl, glyph_wgsl, image_wgsl, gaussian_wgsl,
                        backdrop_wgsl, backdrop_spectral_wgsl,
                        backdrop_contour_wgsl, backdrop_adjacent_wgsl,
                        layer_wgsl, analytic_layer_wgsl,
                        mask_paint_wgsl, mask_image_wgsl,
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl, quad_wgsl)) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    return (uint64_t)(uintptr_t)ctx;
}

uint64_t mosaic_wgpu_adapter_name(uint64_t handle, uint8_t *out, uint64_t cap) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    if (!ctx || !ctx->adapter || wgpuAdapterGetInfo(ctx->adapter, &info) != WGPUStatus_Success)
        return 0;
    size_t len = info.device.data ? info.device.length : 0;
    if (len && len <= cap) memcpy(out, info.device.data, len);
    wgpuAdapterInfoFreeMembers(info);
    return len;
}

void mosaic_wgpu_headless_size(uint64_t handle, uint32_t *width, uint32_t *height) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    *width = ctx && ctx->headless_tex ? ctx->phys_width : 0;
    *height = ctx && ctx->headless_tex ? ctx->phys_height : 0;
}

uint64_t mosaic_wgpu_headless_texture(uint64_t handle) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    return ctx ? (uint64_t)(uintptr_t)ctx->headless_tex : 0;
}

uint64_t mosaic_wgpu_headless_view(uint64_t handle) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    return ctx ? (uint64_t)(uintptr_t)ctx->headless_view : 0;
}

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
) {
    if (device_ptr == 0 || queue_ptr == 0) return 0;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)calloc(1, sizeof(MosaicWgpuCtx));
    if (!ctx) return 0;
    ctx->owns_device = 0;
    ctx->device = (WGPUDevice)(uintptr_t)device_ptr;
    ctx->queue = (WGPUQueue)(uintptr_t)queue_ptr;
    ctx->format = (WGPUTextureFormat)target_format;
    if (!init_pipelines(ctx, shape_wgsl, glyph_wgsl, image_wgsl, gaussian_wgsl,
                        backdrop_wgsl, backdrop_spectral_wgsl,
                        backdrop_contour_wgsl, backdrop_adjacent_wgsl,
                        layer_wgsl, analytic_layer_wgsl,
                        mask_paint_wgsl, mask_image_wgsl,
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl, quad_wgsl)) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    return (uint64_t)(uintptr_t)ctx;
}

void mosaic_wgpu_destroy(uint64_t handle) {
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (ctx->headless_view) wgpuTextureViewRelease(ctx->headless_view);
    if (ctx->headless_tex) wgpuTextureRelease(ctx->headless_tex);
    release_offscreen(ctx);
    free(ctx->groups);
    free(ctx->contours);
    if (ctx->contour_view) wgpuTextureViewRelease(ctx->contour_view);
    if (ctx->contour_tex) wgpuTextureRelease(ctx->contour_tex);
    if (ctx->material_buf) wgpuBufferRelease(ctx->material_buf);
    for (size_t i = 0; i < ctx->image_count; i++) release_image(&ctx->images[i]);
    free(ctx->images);
    free(ctx->staged_images);
    release_atlas(&ctx->atlas);
    if (ctx->glyph_cpu_scratch) free(ctx->glyph_cpu_scratch);
    free(ctx->image_cpu_scratch);
    free(ctx->patched_backdrops);
    free(ctx->blur_insts);
    free(ctx->bd_levels);
    free(ctx->mask_insts);
    if (ctx->paint_bg) wgpuBindGroupRelease(ctx->paint_bg);
    if (ctx->backdrop_params_bg) wgpuBindGroupRelease(ctx->backdrop_params_bg);
    for (size_t i = 0; i < ctx->quad_count; ++i)
        if (ctx->quads[i].vertices) wgpuBufferRelease(ctx->quads[i].vertices);
    free(ctx->quads);
    if (ctx->quad_bg) wgpuBindGroupRelease(ctx->quad_bg);
    if (ctx->quad_draw_buf) wgpuBufferRelease(ctx->quad_draw_buf);
    if (ctx->quad_pipeline) wgpuRenderPipelineRelease(ctx->quad_pipeline);
    if (ctx->quad_encoded_pipeline) wgpuRenderPipelineRelease(ctx->quad_encoded_pipeline);
    if (ctx->shape_buf) wgpuBufferRelease(ctx->shape_buf);
    if (ctx->geometry_buf) wgpuBufferRelease(ctx->geometry_buf);
    if (ctx->glyph_buf) wgpuBufferRelease(ctx->glyph_buf);
    if (ctx->image_inst_buf) wgpuBufferRelease(ctx->image_inst_buf);
    if (ctx->layer_inst_buf) wgpuBufferRelease(ctx->layer_inst_buf);
    if (ctx->mask_inst_buf) wgpuBufferRelease(ctx->mask_inst_buf);
    if (ctx->paint_layer_buf) wgpuBufferRelease(ctx->paint_layer_buf);
    if (ctx->paint_stop_buf) wgpuBufferRelease(ctx->paint_stop_buf);
    if (ctx->backdrop_buf) wgpuBufferRelease(ctx->backdrop_buf);
    if (ctx->blur_inst_buf) wgpuBufferRelease(ctx->blur_inst_buf);
    if (ctx->uniform_buf) wgpuBufferRelease(ctx->uniform_buf);
    for (size_t i = 0; i < ctx->dyn_cap; i++) {
        if (ctx->dyn_backdrops[i].occupied && ctx->dyn_backdrops[i].pipeline) {
            wgpuRenderPipelineRelease(ctx->dyn_backdrops[i].pipeline);
        }
    }
    free(ctx->dyn_backdrops);
    if (ctx->shape_pipeline) wgpuRenderPipelineRelease(ctx->shape_pipeline);
    if (ctx->solid_box_pipeline) wgpuRenderPipelineRelease(ctx->solid_box_pipeline);
    if (ctx->box_pipeline) wgpuRenderPipelineRelease(ctx->box_pipeline);
    if (ctx->glyph_pipeline) wgpuRenderPipelineRelease(ctx->glyph_pipeline);
    if (ctx->image_pipeline) wgpuRenderPipelineRelease(ctx->image_pipeline);
    if (ctx->blur_pipeline) wgpuRenderPipelineRelease(ctx->blur_pipeline);
    if (ctx->downsample_pipeline) wgpuRenderPipelineRelease(ctx->downsample_pipeline);
    if (ctx->backdrop_pipeline) wgpuRenderPipelineRelease(ctx->backdrop_pipeline);
    if (ctx->backdrop_spectral_pipeline) wgpuRenderPipelineRelease(ctx->backdrop_spectral_pipeline);
    if (ctx->backdrop_contour_pipeline) wgpuRenderPipelineRelease(ctx->backdrop_contour_pipeline);
    if (ctx->backdrop_adjacent_pipeline) wgpuRenderPipelineRelease(ctx->backdrop_adjacent_pipeline);
    if (ctx->backdrop_pl) wgpuPipelineLayoutRelease(ctx->backdrop_pl);
    if (ctx->layer_pipeline) wgpuRenderPipelineRelease(ctx->layer_pipeline);
    if (ctx->analytic_layer_pipeline) wgpuRenderPipelineRelease(ctx->analytic_layer_pipeline);
    if (ctx->mask_paint_pipeline) wgpuRenderPipelineRelease(ctx->mask_paint_pipeline);
    if (ctx->mask_image_pipeline) wgpuRenderPipelineRelease(ctx->mask_image_pipeline);
    if (ctx->mask_combine_add_pipeline) wgpuRenderPipelineRelease(ctx->mask_combine_add_pipeline);
    if (ctx->mask_combine_sub_pipeline) wgpuRenderPipelineRelease(ctx->mask_combine_sub_pipeline);
    if (ctx->mask_combine_intersect_pipeline) wgpuRenderPipelineRelease(ctx->mask_combine_intersect_pipeline);
    if (ctx->mask_combine_exclude_pipeline) wgpuRenderPipelineRelease(ctx->mask_combine_exclude_pipeline);
    if (ctx->masked_layer_pipeline) wgpuRenderPipelineRelease(ctx->masked_layer_pipeline);
    if (ctx->blit_clear_pipeline) wgpuRenderPipelineRelease(ctx->blit_clear_pipeline);
    if (ctx->blit_blend_pipeline) wgpuRenderPipelineRelease(ctx->blit_blend_pipeline);
    if (ctx->uniform_bg) wgpuBindGroupRelease(ctx->uniform_bg);
    if (ctx->uniform_bgl) wgpuBindGroupLayoutRelease(ctx->uniform_bgl);
    if (ctx->paint_bgl) wgpuBindGroupLayoutRelease(ctx->paint_bgl);
    if (ctx->tex_bgl) wgpuBindGroupLayoutRelease(ctx->tex_bgl);
    if (ctx->layer_tex_bgl) wgpuBindGroupLayoutRelease(ctx->layer_tex_bgl);
    if (ctx->backdrop_params_bgl) wgpuBindGroupLayoutRelease(ctx->backdrop_params_bgl);
    if (ctx->linear_sampler) wgpuSamplerRelease(ctx->linear_sampler);
    if (ctx->owns_device) {
        if (ctx->queue) wgpuQueueRelease(ctx->queue);
        if (ctx->device) wgpuDeviceRelease(ctx->device);
        if (ctx->adapter) wgpuAdapterRelease(ctx->adapter);
        if (ctx->surface) wgpuSurfaceRelease(ctx->surface);
        if (ctx->instance) wgpuInstanceRelease(ctx->instance);
    }
    free(ctx);
}

int32_t mosaic_wgpu_has_surface(uint64_t handle) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    return ctx && ctx->surface;
}

int32_t mosaic_wgpu_is_detached(uint64_t handle) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    return !ctx || ctx->detached;
}

void mosaic_wgpu_detach_surface(uint64_t handle) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx || !ctx->owns_device || ctx->detached) return;
    ctx->detached = 1;
    if (ctx->surface) {
        wgpuSurfaceUnconfigure(ctx->surface);
        wgpuSurfaceRelease(ctx->surface);
        ctx->surface = NULL;
    }
}

/* A different format would invalidate all of our cached render pipelines.
 * Reject incompatible replacement surfaces before calling the void Configure API. */
static int compatible_surface(MosaicWgpuCtx *ctx, WGPUSurface surface) {
    WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
    if (wgpuSurfaceGetCapabilities(surface, ctx->adapter, &caps) != WGPUStatus_Success) return 0;
    int format = 0, alpha = 0, present = 0;
    for (size_t i = 0; i < caps.formatCount; ++i) format |= caps.formats[i] == ctx->format;
    for (size_t i = 0; i < caps.alphaModeCount; ++i) alpha |= caps.alphaModes[i] == ctx->alpha_mode;
    for (size_t i = 0; i < caps.presentModeCount; ++i) present |= caps.presentModes[i] == ctx->present_mode;
    wgpuSurfaceCapabilitiesFreeMembers(caps);
    return format && alpha && present;
}

int32_t mosaic_wgpu_recreate_surface(uint64_t handle, const MosaicSurfaceHandle *surface,
                                     uint32_t phys_width, uint32_t phys_height) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx || !ctx->detached || !surface || !phys_width || !phys_height ||
        phys_width > ctx->limits.maxTextureDimension2D || phys_height > ctx->limits.maxTextureDimension2D) return 0;
    if (ctx->headless_tex) {
        if (surface->kind != MOSAIC_SURFACE_HEADLESS || !resize_headless(ctx, phys_width, phys_height)) return 0;
    } else {
        WGPUSurface next = create_surface(ctx->instance, surface, wgpuInstanceCreateSurface);
        if (!next) return 0;
        if (!compatible_surface(ctx, next)) {
            wgpuSurfaceRelease(next);
            return 0;
        }
        ctx->surface = next;
        ctx->phys_width = phys_width;
        ctx->phys_height = phys_height;
        configure_surface(ctx);
    }
    ctx->detached = 0;
    return 1;
}

void mosaic_wgpu_resize(uint64_t handle, uint32_t phys_width, uint32_t phys_height) {
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (ctx->detached) return;
    if (ctx->headless_tex) {
        resize_headless(ctx, phys_width, phys_height);
        return;
    }
    if (!ctx->surface) return;
#ifdef __ANDROID__
    /* A resize can be queued ahead of the event that detaches a destroyed window. */
    if (!compatible_surface(ctx, ctx->surface)) return;
#endif
    ctx->phys_width = phys_width > 0 ? phys_width : 1;
    ctx->phys_height = phys_height > 0 ? phys_height : 1;
    configure_surface(ctx);
}

uint32_t mosaic_wgpu_compile_backdrop(uint64_t handle, uint64_t key_hash, const char *wgsl) {
    if (handle == 0 || !wgsl || !wgsl[0]) return 0;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx->device || !ctx->backdrop_pl) return 0;

    for (size_t i = 0; i < ctx->dyn_cap; i++) {
        if (ctx->dyn_backdrops[i].occupied && ctx->dyn_backdrops[i].key_hash == key_hash) {
            ctx->dyn_backdrops[i].last_use = ctx->frame_token;
            return (uint32_t)(10 + i);
        }
    }

    size_t slot = ctx->dyn_cap;
    uint64_t oldest = ctx->frame_token;
    for (size_t i = 0; i < ctx->dyn_cap; i++) {
        if (!ctx->dyn_backdrops[i].occupied) {
            slot = i;
            break;
        }
        if (ctx->dyn_backdrops[i].last_use < oldest) {
            oldest = ctx->dyn_backdrops[i].last_use;
            slot = i;
        }
    }
    if (slot == ctx->dyn_cap) {
        /* All occupied slots are in this frame. Slots must be exactly representable in f32. */
        if (slot > (1u << 24) - 10) return 0;
        RESERVE_OR_RETURN(ctx->dyn_backdrops, ctx->dyn_cap, slot ? slot + 1 : MOSAIC_INITIAL_PROGRAMS);
        memset(ctx->dyn_backdrops + slot, 0, (ctx->dyn_cap - slot) * sizeof(DynamicBackdropSlot));
    }

    WGPUShaderModule mod = create_shader(ctx->device, "mosaic_dyn_backdrop", wgsl);
    if (!mod) return 0;

    WGPUBlendState premul = premul_blend_state();
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = ctx->format;
    ct.blend = &premul;
    ct.writeMask = WGPUColorWriteMask_All;

    WGPUFragmentState frag = WGPU_FRAGMENT_STATE_INIT;
    frag.module = mod;
    frag.entryPoint = sv("fs_main");
    frag.targetCount = 1;
    frag.targets = &ct;

    WGPURenderPipelineDescriptor rpd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rpd.label = sv("mosaic_dyn_backdrop_pipeline");
    rpd.layout = ctx->backdrop_pl;
    rpd.vertex.module = mod;
    rpd.vertex.entryPoint = sv("vs_main");
    rpd.primitive.topology = WGPUPrimitiveTopology_TriangleList;
    rpd.multisample.count = 1;
    rpd.multisample.mask = 0xFFFFFFFFu;
    rpd.fragment = &frag;

    WGPURenderPipeline pipe = wgpuDeviceCreateRenderPipeline(ctx->device, &rpd);
    wgpuShaderModuleRelease(mod);
    if (!pipe) return 0;

    if (ctx->dyn_backdrops[slot].occupied && ctx->dyn_backdrops[slot].pipeline) {
        wgpuRenderPipelineRelease(ctx->dyn_backdrops[slot].pipeline);
    }
    ctx->dyn_backdrops[slot].key_hash = key_hash;
    ctx->dyn_backdrops[slot].last_use = ctx->frame_token;
    ctx->dyn_backdrops[slot].pipeline = pipe;
    ctx->dyn_backdrops[slot].occupied = 1;
    return (uint32_t)(10 + slot);
}

void mosaic_wgpu_last_timings(uint64_t handle, MosaicFrameTimings *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    *out = ctx->last_timings;
}

static WGPURenderPipeline select_backdrop_pipeline(MosaicWgpuCtx *ctx, float kkind, uint64_t key_hash) {
    if (kkind >= 9.5f) {
        if (kkind > (1u << 24)) return NULL;
        size_t slot = (size_t)roundf(kkind) - 10;
        if (slot >= ctx->dyn_cap) return NULL;
        DynamicBackdropSlot *e = &ctx->dyn_backdrops[slot];
        if (!e->occupied || e->last_use != ctx->frame_token || e->key_hash != key_hash) return NULL;
        return e->pipeline;
    }
    if (kkind > 2.5f) return ctx->backdrop_adjacent_pipeline;
    if (kkind > 1.5f) return ctx->backdrop_contour_pipeline;
    if (kkind > 0.5f) return ctx->backdrop_spectral_pipeline;
    return ctx->backdrop_pipeline;
}

static uint64_t monotonic_ns(void) {
#ifdef _WIN32
    LARGE_INTEGER frequency, now;
    QueryPerformanceFrequency(&frequency);
    QueryPerformanceCounter(&now);
    /* Split the seconds off first. The product alone overflows within half an hour at 10 MHz. */
    uint64_t hz = (uint64_t)frequency.QuadPart, ticks = (uint64_t)now.QuadPart;
    return ticks / hz * 1000000000ULL + ticks % hz * 1000000000ULL / hz;
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
#endif
}

static uint64_t monotonic_us(void) {
    return monotonic_ns() / 1000ULL;
}

uint64_t mosaic_wgpu_now_us(void) {
    return monotonic_us();
}

void mosaic_wgpu_note_flatten(uint64_t handle, uint64_t start_us, uint64_t culled_count, uint32_t paint_truncated) {
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    ctx->last_flatten_us = monotonic_us() - start_us;
    ctx->last_culled_count = culled_count;
    if (paint_truncated && !ctx->warned_paint_depth) {
        MOSAIC_LOG("mosaic_wgpu: skipping paint stacks deeper than 16 levels\n");
        ctx->warned_paint_depth = 1;
    }
}

uint64_t mosaic_wgpu_last_flatten_us(uint64_t handle) {
    if (handle == 0) return 0;
    return ((MosaicWgpuCtx *)(uintptr_t)handle)->last_flatten_us;
}

static int blur_level_for_sigma(float sigma_phys) {
    if (sigma_phys > 28.0f) return 3;
    if (sigma_phys > 12.0f) return 2;
    if (sigma_phys > 4.0f) return 1;
    return 0;
}

static float clampf(float v, float lo, float hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

static int ensure_bindings(MosaicWgpuCtx *ctx, int has_backdrops) {
    WGPUBindGroupEntry geometry = WGPU_BIND_GROUP_ENTRY_INIT;
    geometry.binding = 2;
    geometry.buffer = ctx->geometry_buf;
    geometry.size = ctx->geometry_cap;
    WGPUBindGroupEntry fields = WGPU_BIND_GROUP_ENTRY_INIT;
    fields.binding = 4;
    fields.textureView = ctx->contour_view;
    WGPUBindGroupEntry materials = WGPU_BIND_GROUP_ENTRY_INIT;
    materials.binding = 5;
    materials.buffer = ctx->material_buf;
    materials.size = ctx->material_cap;
    if (!ctx->paint_bg) {
        WGPUBindGroupEntry paint_entries[5];
        paint_entries[0] = WGPU_BIND_GROUP_ENTRY_INIT;
        paint_entries[0].binding = 0;
        paint_entries[0].buffer = ctx->paint_layer_buf;
        paint_entries[0].size = ctx->paint_layer_cap;
        paint_entries[1] = WGPU_BIND_GROUP_ENTRY_INIT;
        paint_entries[1].binding = 1;
        paint_entries[1].buffer = ctx->paint_stop_buf;
        paint_entries[1].size = ctx->paint_stop_cap;
        paint_entries[2] = geometry;
        paint_entries[3] = fields;
        paint_entries[4] = materials;
        WGPUBindGroupDescriptor pgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        pgd.layout = ctx->paint_bgl;
        pgd.entryCount = 5;
        pgd.entries = paint_entries;
        ctx->paint_bg = wgpuDeviceCreateBindGroup(ctx->device, &pgd);
    }

    for (int quad = 0; quad <= 1; ++quad) {
        WGPUBindGroup *bg = quad ? &ctx->quad_bg : &ctx->backdrop_params_bg;
        if (*bg || !(quad ? ctx->quad_draw_count : has_backdrops)) continue;
        WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
        be.binding = 0;
        be.buffer = quad ? ctx->quad_draw_buf : ctx->backdrop_buf;
        be.size = quad ? ctx->quad_draw_cap : ctx->backdrop_cap;
        WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        WGPUBindGroupEntry entries[4] = { be, geometry, fields, materials };
        bgd.layout = ctx->backdrop_params_bgl;
        bgd.entryCount = 4;
        bgd.entries = entries;
        *bg = wgpuDeviceCreateBindGroup(ctx->device, &bgd);
        if (!*bg) return 0;
    }
    return ctx->paint_bg && (!has_backdrops || ctx->backdrop_params_bg);
}

static int prepare_targets(MosaicWgpuCtx *ctx, const MosaicFrameDesc *f,
                           uint32_t w, uint32_t h, int use_offscreen) {
    size_t depth = 0, max_depth = 0;
    int behind = 0;
    for (uint32_t i = 0; i < f->batch_count; i++) {
        const MosaicDrawBatchGpu *b = &f->batches[i];
        if (b->kind == GROUP_LAYER || b->kind == GROUP_FOREGROUND) {
            if (++depth > max_depth) max_depth = depth;
        } else if (b->kind == 5 || b->kind == 7) {
            if (!depth) return 0;
            depth--;
        }
        if (b->kind == 8 && (b->start >= ctx->quad_draw_count || !find_quads(ctx, b->key_hash))) return 0;
        if (b->kind == 1 || b->kind == 7) {
            if (b->start >= f->backdrop_count ||
                !select_backdrop_pipeline(ctx, f->backdrops[b->start].displacement[2], b->key_hash)) return 0;
            const uint32_t *marks = f->backdrops[b->start].marks;
            for (int j = 0; j < 4; j += 2)
                if (marks[j] > f->shape_count || marks[j + 1] > f->shape_count - marks[j]) return 0;
            if (b->pad & MOSAIC_BACKDROP_BEHIND) behind = 1;
        }
    }
    if (depth) return 0;
    size_t old_cap = ctx->group_cap;
    RESERVE_OR_RETURN(ctx->groups, ctx->group_cap, max_depth);
    if (old_cap < ctx->group_cap)
        memset(ctx->groups + old_cap, 0, (ctx->group_cap - old_cap) * sizeof(OpenGroup));
    /* Reject mismatches before acquiring any per-frame GPU resources or writing uploads. */
    for (uint32_t i = 0; i < f->batch_count; i++) {
        const MosaicDrawBatchGpu *b = &f->batches[i];
        if (b->kind == GROUP_LAYER || b->kind == GROUP_FOREGROUND) {
            if (b->start >= (b->kind == GROUP_LAYER ? f->layer_count : f->backdrop_count)) return 0;
            OpenGroup *g = &ctx->groups[depth++];
            g->kind = (GroupKind)b->kind;
            g->params = b->start;
        } else if (b->kind == 5 || b->kind == 7) {
            OpenGroup *g = &ctx->groups[--depth];
            if (g->kind + 1 != b->kind || g->params != b->start) return 0;
        }
    }
    if (!use_offscreen && !max_depth) return 1;
    if (!ensure_offscreen(ctx, w, h)) goto fail;
    if (behind && !ensure_behind_snapshot(ctx)) goto fail;
    if (f->mask_op_count && !ensure_mask_targets(ctx)) goto fail;
    for (size_t i = 0; i < max_depth; i++) {
        if (!ensure_layer_target(ctx, &ctx->groups[i].target)) goto fail;
    }
    for (uint32_t i = 0; i < f->backdrop_count; i++) {
        float sigma = f->backdrops[i].displacement[3] * (f->scale > 0.0f ? f->scale : 1.0f);
        if (sigma <= 0.25f) continue;
        int lvl = blur_level_for_sigma(sigma);
        if (!ensure_scratch_level(ctx, lvl, w >> lvl, h >> lvl)) goto fail;
        if (lvl >= 2 && !ensure_scratch_level(ctx, lvl - 1, w >> (lvl - 1), h >> (lvl - 1))) goto fail;
    }
    return 1;
fail:
    release_offscreen(ctx);
    return 0;
}

static WGPURenderPassEncoder begin_target_pass(WGPUCommandEncoder enc, Target *t) {
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = t->view;
    ca.loadOp = t->populated ? WGPULoadOp_Load : WGPULoadOp_Clear;
    ca.storeOp = WGPUStoreOp_Store;
    ca.clearValue = t->clear;
    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    rpd.colorAttachmentCount = 1;
    rpd.colorAttachments = &ca;
    t->populated = 1;
    return wgpuCommandEncoderBeginRenderPass(enc, &rpd);
}

static void populate_target(WGPUCommandEncoder enc, Target *t) {
    if (t->populated) return;
    WGPURenderPassEncoder rp = begin_target_pass(enc, t);
    wgpuRenderPassEncoderEnd(rp);
    wgpuRenderPassEncoderRelease(rp);
}

typedef struct Crop { uint32_t x, y, w, h; } Crop;

/* Bound the actual shader lookup, not just the face. The most oblique
 * transmitted ray is the blue channel at grazing incidence. A lookup
 * entirely offscreen still needs the clamped boundary texel. */
static Crop source_crop(const MosaicBackdropParamsGpu *p, float scale, uint32_t w, uint32_t h,
                        uint32_t reduction, float halo) {
    float cs = fabsf(p->rotation[0]), sn = fabsf(p->rotation[1]);
    float inv = 1.0f / p->transform[0];
    float n = p->refraction[2] + (p->refraction[2] - 1) * 0.25f * p->lighting[2];
    float reach = p->refraction[1] * sqrtf(fmaxf(0, n*n - 1)) + p->displacement[0];
    if (p->displacement[2] > 0) {
        float limit = p->displacement[2] >= 10 ? p->rotation[3] : (p->displacement[2] == 1 ? 48 : 96);
        reach += fmaxf(fabsf(p->displacement[1]), limit);
    }
    float ratio = scale / reduction;
    float pad = reach * ratio + inv / reduction + 2;
    float x = (p->bounds[0] - p->transform[1] * inv) * ratio;
    float y = (p->bounds[1] - p->transform[2] * inv) * ratio;
    float dx = (cs * p->bounds[2] + sn * p->bounds[3]) * inv * ratio + pad;
    float dy = (sn * p->bounds[2] + cs * p->bounds[3]) * inv * ratio + pad;
    if (!isfinite(x + y + dx + dy)) return (Crop){0, 0, w, h};
    /* Clamp the lookup first. Even a translation completely beyond an
     * edge samples a blurred edge pixel, which needs its inward halo. */
    uint32_t x0 = (uint32_t)fmaxf(0, clampf(floorf(x - dx), 0, (float)(w - 1)) - halo);
    uint32_t y0 = (uint32_t)fmaxf(0, clampf(floorf(y - dy), 0, (float)(h - 1)) - halo);
    uint32_t x1 = (uint32_t)fminf((float)w, clampf(ceilf(x + dx), 1, (float)w) + halo);
    uint32_t y1 = (uint32_t)fminf((float)h, clampf(ceilf(y + dy), 1, (float)h) + halo);
    return (Crop){x0, y0, x1 - x0, y1 - y0};
}

static void capture_crop(MosaicWgpuCtx *ctx, WGPUCommandEncoder enc, Target *root,
                         size_t depth, int behind, Crop crop) {
    /* Transparent opacity/mask groups write to an isolated texture, but
     * need the parent and earlier content as optical input. Never walk
     * through the bottom of a foreground group. */
    size_t base = depth;
    while (base && ctx->groups[base - 1].kind == GROUP_LAYER) --base;
    Target *source = base ? &ctx->groups[base - 1].target : root;
    populate_target(enc, source);
    WGPUTexelCopyTextureInfo src = {.texture=source->tex, .aspect=WGPUTextureAspect_All,
                                    .origin={crop.x, crop.y, 0}};
    WGPUTexelCopyTextureInfo dst = src;
    dst.texture = behind ? ctx->behind_tex : ctx->snapshot_tex;
    WGPUExtent3D extent = {crop.w, crop.h, 1};
    wgpuCommandEncoderCopyTextureToTexture(enc, &src, &dst, &extent);
    ctx->copied_pixels += (uint64_t)crop.w * crop.h;
    Target snapshot = {.view=behind ? ctx->behind_view : ctx->snapshot_view, .populated=1};
    for (size_t j = base; j < depth; ++j) {
        Target *layer = &ctx->groups[j].target;
        if (!layer->populated) continue;
        WGPURenderPassEncoder rp = begin_target_pass(enc, &snapshot);
        wgpuRenderPassEncoderSetScissorRect(rp, crop.x, crop.y, crop.w, crop.h);
        wgpuRenderPassEncoderSetPipeline(rp, ctx->blit_blend_pipeline);
        wgpuRenderPassEncoderSetBindGroup(rp, 0, layer->sample_bg, 0, NULL);
        wgpuRenderPassEncoderDraw(rp, 3, 1, 0, 0);
        wgpuRenderPassEncoderEnd(rp);
        wgpuRenderPassEncoderRelease(rp);
    }
}

static void draw_marks(MosaicWgpuCtx *ctx, WGPURenderPassEncoder rp, const uint32_t *range) {
    if (!range[1]) return;
    wgpuRenderPassEncoderSetPipeline(rp, ctx->shape_pipeline);
    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
    wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->paint_bg, 0, NULL);
    wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->shape_buf,
        (uint64_t)range[0] * sizeof(MosaicShapeInstanceGpu), (uint64_t)range[1] * sizeof(MosaicShapeInstanceGpu));
    wgpuRenderPassEncoderDraw(rp, 6, range[1], 0, 0);
}

static int32_t encode_frame_impl(
    MosaicWgpuCtx *ctx,
    WGPUTextureView target_view,
    WGPUTexture source_texture,
    uint32_t phys_w,
    uint32_t phys_h,
    const MosaicFrameDesc *frame
) {
    uint64_t t_start_us = monotonic_us();
    /* Per-stage CPU time. Accumulated in ns so short batches do not round away. */
    uint64_t shapes_ns = 0, glyphs_ns = 0, backdrops_ns = 0, masks_ns = 0;
    uint64_t t_stage = monotonic_ns();
    int has_backdrops = frame->backdrop_count > 0 && frame->backdrops != NULL;
    int force_offscreen = ctx->surface && getenv("MOSAIC_DUMP_PPM") != NULL;
    // A translucent target must retain native linear premultiplication for
    // later compositing. Only an opaque root can blend in encoded space.
    int encoded_quads = ctx->quad_draw_count && ctx->quad_encoded_pipeline &&
                        frame->load_clear && frame->clear_rgba[3] == 1.0f;
    int use_offscreen = has_backdrops || force_offscreen || encoded_quads;
    int copy_source = !frame->load_clear && has_backdrops;
    if (copy_source && !source_texture) {
        if (!ctx->warned_missing_source) {
            MOSAIC_LOG("mosaic_wgpu: Load with backdrops requires a CopySrc texture\n");
            ctx->warned_missing_source = 1;
        }
        return 0;
    }
    if (copy_source && (wgpuTextureGetWidth(source_texture) != phys_w ||
                        wgpuTextureGetHeight(source_texture) != phys_h ||
                        wgpuTextureGetFormat(source_texture) != ctx->format ||
                        wgpuTextureGetDimension(source_texture) != WGPUTextureDimension_2D ||
                        wgpuTextureGetSampleCount(source_texture) != 1 ||
                        !(wgpuTextureGetUsage(source_texture) & WGPUTextureUsage_CopySrc))) return 0;
    if (!reserve_frame(ctx, frame) || !ensure_bindings(ctx, has_backdrops) ||
        !prepare_targets(ctx, frame, phys_w, phys_h, use_offscreen)) return 0;
    if (encoded_quads && !ctx->canvas_encoded) {
        WGPUTextureViewDescriptor view = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
        view.format = ctx->quad_encoded_format;
        ctx->canvas_encoded = wgpuTextureCreateView(ctx->canvas_tex, &view);
        if (!ctx->canvas_encoded) return 0;
    }
    if (!upload_textures(ctx, frame)) return 0;
    glyphs_ns += monotonic_ns() - t_stage;

    FrameUniformsGpu u = {0};
    u.scale = frame->scale > 0.0f ? frame->scale : 1.0f;
    u.viewport[0] = phys_w > 0 ? ((float)phys_w / u.scale) : (frame->logical_width > 0.0f ? frame->logical_width : 1.0f);
    u.viewport[1] = phys_h > 0 ? ((float)phys_h / u.scale) : (frame->logical_height > 0.0f ? frame->logical_height : 1.0f);
    u.clip_start = frame->path_point_count;
    u.region[0] = 0.0f;
    u.region[1] = 0.0f;
    u.region[2] = u.viewport[0];
    u.region[3] = u.viewport[1];
    wgpuQueueWriteBuffer(ctx->queue, ctx->uniform_buf, 0, &u, sizeof(u));

    /* All scratch and bindings are ready. Upload the draw streams. */
    t_stage = monotonic_ns();
    size_t shape_bytes = (size_t)frame->shape_count * sizeof(MosaicShapeInstanceGpu);
    if (frame->shape_count > 0 && frame->shapes) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->shape_buf, 0, frame->shapes, shape_bytes);
    }

    size_t pt_bytes = (size_t)frame->path_point_count * sizeof(MosaicPathPointGpu);
    if (frame->path_point_count > 0 && frame->path_points) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->geometry_buf, 0, frame->path_points, pt_bytes);
    }
    if (frame->clip_count > 0) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->geometry_buf, pt_bytes, frame->clips, (size_t)frame->clip_count * sizeof(MosaicClipGpu));
    }
    shapes_ns += monotonic_ns() - t_stage;
    t_stage = monotonic_ns();

    if (frame->glyph_count > 0 && frame->glyphs) {
        for (uint32_t i = 0; i < frame->glyph_count; i++) {
            const MosaicGlyphDrawGpu *src = &frame->glyphs[i];
            GlyphInstanceGpu *dst = &ctx->glyph_cpu_scratch[i];
            const AtlasEntry *entry = atlas_slot(&ctx->atlas, src->key);
            memcpy(dst->bounds, src->bounds, sizeof(dst->bounds));
            if (entry->w) {
                float dim = (float)ctx->atlas.dim;
                dst->uv[0] = entry->x / dim;
                dst->uv[1] = entry->y / dim;
                dst->uv[2] = (entry->x + entry->w) / dim;
                dst->uv[3] = (entry->y + entry->h) / dim;
                /* Snap unrotated glyph quads to whole physical pixels for 1:1 texel sharpness. */
                if (fabsf(src->quad_rot[1]) < 1e-4f) {
                    float left_px = roundf((dst->bounds[0] - dst->bounds[2]) * u.scale);
                    float top_px  = roundf((dst->bounds[1] - dst->bounds[3]) * u.scale);
                    dst->bounds[0] = left_px / u.scale + dst->bounds[2];
                    dst->bounds[1] = top_px  / u.scale + dst->bounds[3];
                }
            } else {
                dst->bounds[2] = dst->bounds[3] = 0.0f;
                dst->uv[0] = dst->uv[1] = dst->uv[2] = dst->uv[3] = 0.0f;
            }
            memcpy(dst->color, src->color, sizeof(dst->color));
            memcpy(dst->paint, src->paint, sizeof(dst->paint));
            memcpy(dst->clip_bounds, src->clip_bounds, sizeof(dst->clip_bounds));
            memcpy(dst->clip_radii, src->clip_radii, sizeof(dst->clip_radii));
            memcpy(dst->clip_exps, src->clip_exps, sizeof(dst->clip_exps));
            memcpy(dst->clip_rot, src->clip_rot, sizeof(dst->clip_rot));
            memcpy(dst->quad_rot, src->quad_rot, sizeof(dst->quad_rot));
        }
        size_t glyph_bytes = (size_t)frame->glyph_count * sizeof(GlyphInstanceGpu);
        wgpuQueueWriteBuffer(ctx->queue, ctx->glyph_buf, 0, ctx->glyph_cpu_scratch, glyph_bytes);
    }
    glyphs_ns += monotonic_ns() - t_stage;

    if (frame->image_count > 0 && frame->images) {
        for (uint32_t i = 0; i < frame->image_count; i++) {
            const MosaicImageDrawGpu *src = &frame->images[i];
            GlyphInstanceGpu *dst = &ctx->image_cpu_scratch[i];
            memset(dst, 0, sizeof(*dst));
            memcpy(dst->bounds, src->bounds, sizeof(dst->bounds));
            memcpy(dst->uv, src->uv, sizeof(dst->uv));
            memcpy(dst->clip_bounds, src->clip_bounds, sizeof(dst->clip_bounds));
            memcpy(dst->clip_radii, src->clip_radii, sizeof(dst->clip_radii));
            memcpy(dst->clip_exps, src->clip_exps, sizeof(dst->clip_exps));
            memcpy(dst->clip_rot, src->clip_rot, sizeof(dst->clip_rot));
            memcpy(dst->quad_rot, src->quad_rot, sizeof(dst->quad_rot));
        }
        size_t img_bytes = (size_t)frame->image_count * sizeof(GlyphInstanceGpu);
        wgpuQueueWriteBuffer(ctx->queue, ctx->image_inst_buf, 0, ctx->image_cpu_scratch, img_bytes);
    }

    if (frame->layer_count > 0 && frame->layers) {
        size_t lbytes = (size_t)frame->layer_count * sizeof(MosaicLayerCompositeGpu);
        wgpuQueueWriteBuffer(ctx->queue, ctx->layer_inst_buf, 0, frame->layers, lbytes);
    }

    t_stage = monotonic_ns();
    if (frame->mask_op_count > 0 && frame->mask_ops) {
        size_t mbytes = (size_t)frame->mask_op_count * sizeof(MaskInstGpu);
        MaskInstGpu *tmp = ctx->mask_insts;
        for (uint32_t i = 0; i < frame->mask_op_count; i++) {
            const MosaicMaskOpGpu *op = &frame->mask_ops[i];
            memset(&tmp[i], 0, sizeof(MaskInstGpu));
            if (op->image_key != 0) {
                memcpy(tmp[i].a, op->bounds, sizeof(op->bounds));
                memcpy(tmp[i].b, op->uv, sizeof(op->uv));
                memcpy(tmp[i].c, op->mask_bounds, sizeof(op->mask_bounds));
                memcpy(tmp[i].d, op->params, sizeof(op->params));
            } else {
                memcpy(tmp[i].a, op->bounds, sizeof(op->bounds));
                memcpy(tmp[i].b, op->params, sizeof(op->params));
                memcpy(tmp[i].c, op->color, sizeof(op->color));
            }
        }
        wgpuQueueWriteBuffer(ctx->queue, ctx->mask_inst_buf, 0, tmp, mbytes);
    }

    masks_ns += monotonic_ns() - t_stage;

    size_t layer_bytes = (size_t)frame->paint_layer_count * sizeof(MosaicPaintLayerGpu);
    if (frame->paint_layer_count > 0 && frame->paint_layers) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->paint_layer_buf, 0, frame->paint_layers, layer_bytes);
    }

    size_t stop_bytes = (size_t)frame->paint_stop_count * sizeof(MosaicPaintStopGpu);
    if (frame->paint_stop_count > 0 && frame->paint_stops) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->paint_stop_buf, 0, frame->paint_stops, stop_bytes);
    }

    MosaicBackdropParamsGpu *patched_backdrops = ctx->patched_backdrops;
    BlurInstanceGpu *blur_insts = ctx->blur_insts;
    int *bd_levels = ctx->bd_levels;

    t_stage = monotonic_ns();
    if (has_backdrops) {

        size_t bd_bytes = (size_t)frame->backdrop_count * sizeof(MosaicBackdropParamsGpu);
        size_t blur_bytes = (size_t)frame->backdrop_count * 3u * sizeof(BlurInstanceGpu);

        memcpy(patched_backdrops, frame->backdrops, bd_bytes);
        memset(blur_insts, 0, blur_bytes);

        for (uint32_t i = 0; i < frame->backdrop_count; i++) {
            MosaicBackdropParamsGpu *bp = &patched_backdrops[i];
            float sigma_phys = bp->displacement[3] * u.scale;
            if (sigma_phys <= 0.25f) {
                bp->rotation[2] = 1.0f;
                bd_levels[i] = -1;
                continue;
            }
            int lvl = blur_level_for_sigma(sigma_phys);
            uint32_t red_u = 1u << lvl;
            uint32_t sw = phys_w / red_u;
            uint32_t sh = phys_h / red_u;
            if (sw < 1) sw = 1;
            if (sh < 1) sh = 1;


            bp->rotation[2] = (float)red_u;
            bd_levels[i] = lvl;

            float sigma_lvl = sigma_phys / (float)red_u;
            float v_halo = ceilf(3.0f * sigma_lvl) + 2.0f;
            Crop crop = source_crop(bp, u.scale, sw, sh, red_u, 0);
            float x0 = (float)crop.x, x1 = (float)(crop.x + crop.w);
            float y0 = (float)crop.y, y1 = (float)(crop.y + crop.h);

            /* Slot 0: optional pre-downsample pass (`fs_downsample`) for lvl >= 2. */
            if (lvl >= 2) {
                uint32_t pre_red = red_u >> 1;
                uint32_t pw = ctx->scratch_w[lvl - 1];
                uint32_t ph = ctx->scratch_h[lvl - 1];
                float h_halo = (ceilf(3.0f * sigma_lvl) + 2.0f) * 2.0f;
                blur_insts[i * 3].params[0] = 0.0f;
                blur_insts[i * 3].params[1] = 0.0f;
                blur_insts[i * 3].params[2] = (float)pre_red;
                blur_insts[i * 3].rect[0] = clampf(x0 * 2.0f - h_halo, 0.0f, (float)pw);
                blur_insts[i * 3].rect[1] = clampf((y0 - v_halo) * 2.0f, 0.0f, (float)ph);
                blur_insts[i * 3].rect[2] = clampf(x1 * 2.0f + h_halo, 0.0f, (float)pw);
                blur_insts[i * 3].rect[3] = clampf((y1 + v_halo) * 2.0f, 0.0f, (float)ph);
            }

            /* Slot 1: horizontal Gaussian pass (fuses final 2x reduction when lvl >= 2). */
            blur_insts[i * 3 + 1].params[0] = sigma_lvl;
            blur_insts[i * 3 + 1].params[1] = 1.0f;
            blur_insts[i * 3 + 1].params[2] = (lvl >= 2) ? 2.0f : (float)red_u;
            blur_insts[i * 3 + 1].rect[0] = x0;
            blur_insts[i * 3 + 1].rect[1] = clampf(y0 - v_halo, 0.0f, (float)sh);
            blur_insts[i * 3 + 1].rect[2] = x1;
            blur_insts[i * 3 + 1].rect[3] = clampf(y1 + v_halo, 0.0f, (float)sh);

            /* Slot 2: vertical Gaussian pass. */
            blur_insts[i * 3 + 2].params[0] = sigma_lvl;
            blur_insts[i * 3 + 2].params[1] = 0.0f;
            blur_insts[i * 3 + 2].params[2] = 1.0f;
            blur_insts[i * 3 + 2].rect[0] = x0;
            blur_insts[i * 3 + 2].rect[1] = y0;
            blur_insts[i * 3 + 2].rect[2] = x1;
            blur_insts[i * 3 + 2].rect[3] = y1;
        }

        wgpuQueueWriteBuffer(ctx->queue, ctx->backdrop_buf, 0, patched_backdrops, bd_bytes);
        wgpuQueueWriteBuffer(ctx->queue, ctx->blur_inst_buf, 0, blur_insts, blur_bytes);
    }
    backdrops_ns += monotonic_ns() - t_stage;

    WGPUCommandEncoderDescriptor ced = WGPU_COMMAND_ENCODER_DESCRIPTOR_INIT;
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(ctx->device, &ced);

    if (!enc) return 0;
    Target root = {
        .tex = use_offscreen ? ctx->canvas_tex : NULL,
        .view = use_offscreen ? ctx->canvas_view : target_view,
        .clear = {frame->clear_rgba[0], frame->clear_rgba[1], frame->clear_rgba[2], frame->clear_rgba[3]},
        .populated = !frame->load_clear && !use_offscreen,
    };
    if (copy_source) {
        WGPUTexelCopyTextureInfo src = {.texture=source_texture, .aspect=WGPUTextureAspect_All};
        WGPUTexelCopyTextureInfo dst = {.texture=root.tex, .aspect=WGPUTextureAspect_All};
        WGPUExtent3D ext = {phys_w, phys_h, 1};
        wgpuCommandEncoderCopyTextureToTexture(enc, &src, &dst, &ext);
        root.populated = 1;
    }
    Target *current = &root;
    size_t depth = 0;
    int behind_ready = 0;
    uint32_t bi = 0;
    while (bi < frame->batch_count) {
        MosaicDrawBatchGpu b = frame->batches[bi];
        uint64_t t_batch = monotonic_ns();
        if (b.kind == 8) {
            int encoded = encoded_quads && current == &root;
            Target alias = {.view = ctx->canvas_encoded, .populated = 1};
            if (encoded) populate_target(enc, current);
            WGPURenderPassEncoder rp = begin_target_pass(enc, encoded ? &alias : current);
            wgpuRenderPassEncoderSetPipeline(rp, encoded ? ctx->quad_encoded_pipeline : ctx->quad_pipeline);
            wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
            wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->quad_bg, 0, NULL);
            while (bi < frame->batch_count && frame->batches[bi].kind == 8) {
                MosaicDrawBatchGpu cur = frame->batches[bi++];
                const QuadBatch *q = find_quads(ctx, cur.key_hash);
                if (!q->count) continue;
                wgpuRenderPassEncoderSetVertexBuffer(rp, 0, q->vertices, 0, q->count * sizeof(MosaicQuadInstanceGpu));
                // firstVertex selects a record and one of its three six-vertex passes.
                uint32_t first = cur.start * 18;
                if (cur.pad & 1u) wgpuRenderPassEncoderDraw(rp, 6, q->count, first, 0);
                wgpuRenderPassEncoderDraw(rp, 6, q->count, first + 6, 0);
                if (cur.pad & 2u) wgpuRenderPassEncoderDraw(rp, 6, q->count, first + 12, 0);
            }
            wgpuRenderPassEncoderEnd(rp);
            wgpuRenderPassEncoderRelease(rp);
            shapes_ns += monotonic_ns() - t_batch;
        } else if (b.kind == 0 || b.kind == 2 || b.kind == 3) {
            WGPURenderPassEncoder rp = begin_target_pass(enc, current);

            while (bi < frame->batch_count &&
                   (frame->batches[bi].kind == 0 || frame->batches[bi].kind == 2 || frame->batches[bi].kind == 3)) {
                MosaicDrawBatchGpu cur = frame->batches[bi];
                uint64_t t_draw = monotonic_ns();
                if (cur.kind == 0 && cur.count > 0 && ctx->shape_buf) {
                    WGPURenderPipeline sp = ctx->shape_pipeline;
                    if (cur.pad == 1 && ctx->solid_box_pipeline) {
                        sp = ctx->solid_box_pipeline;
                    } else if (cur.pad == 2 && ctx->box_pipeline) {
                        sp = ctx->box_pipeline;
                    }
                    wgpuRenderPassEncoderSetPipeline(rp, sp);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->paint_bg, 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(
                        rp, 0, ctx->shape_buf,
                        (uint64_t)cur.start * sizeof(MosaicShapeInstanceGpu),
                        (uint64_t)cur.count * sizeof(MosaicShapeInstanceGpu)
                    );
                    wgpuRenderPassEncoderDraw(rp, 6, cur.count, 0, 0);
                } else if (cur.kind == 2 && cur.count > 0 && ctx->glyph_buf) {
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->glyph_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->atlas.bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->paint_bg, 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(
                        rp, 0, ctx->glyph_buf,
                        (uint64_t)cur.start * sizeof(GlyphInstanceGpu),
                        (uint64_t)cur.count * sizeof(GlyphInstanceGpu)
                    );
                    wgpuRenderPassEncoderDraw(rp, 6, cur.count, 0, 0);
                } else if (cur.kind == 3 && cur.start < frame->image_count && ctx->image_inst_buf) {
                    WGPUBindGroup ibg = image_find_bg(ctx, frame->images[cur.start].key);
                    if (ibg) {
                        wgpuRenderPassEncoderSetPipeline(rp, ctx->image_pipeline);
                        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 1, ibg, 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->paint_bg, 0, NULL);
                        wgpuRenderPassEncoderSetVertexBuffer(
                            rp, 0, ctx->image_inst_buf,
                            (uint64_t)cur.start * sizeof(GlyphInstanceGpu),
                            sizeof(GlyphInstanceGpu)
                        );
                        wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    }
                }
                if (cur.kind == 0) shapes_ns += monotonic_ns() - t_draw;
                else if (cur.kind == 2) glyphs_ns += monotonic_ns() - t_draw;
                bi++;
            }

            wgpuRenderPassEncoderEnd(rp);
            wgpuRenderPassEncoderRelease(rp);
        } else if (b.kind == GROUP_LAYER || b.kind == GROUP_FOREGROUND) {
            OpenGroup *g = &ctx->groups[depth++];
            g->kind = (GroupKind)b.kind;
            g->params = b.start;
            current = &g->target;
            current->populated = 0;
            bi++;
        } else if (b.kind == 5) {
            Target *layer = current;
            depth--;
            current = depth ? &ctx->groups[depth - 1].target : &root;
            if (layer->populated) {
                uint32_t m_start = frame->layers[b.start].mask_range[0];
                uint32_t m_count = frame->layers[b.start].mask_range[1];
                int has_multi_mask = m_count > 0 &&
                    (uint64_t)m_start + (uint64_t)m_count <= (uint64_t)frame->mask_op_count &&
                    frame->mask_ops != NULL && ctx->mask_inst_buf != NULL &&
                    ctx->masked_layer_pipeline != NULL;
                if (has_multi_mask) {
                    int init_one = (frame->mask_ops[m_start].composite == 2);
                    Target accum = {.view=ctx->mask_accum_view};
                    if (init_one) accum.clear = (WGPUColor){1, 1, 1, 1};
                    populate_target(enc, &accum);
                    for (uint32_t mi = 0; mi < m_count; mi++) {
                        const MosaicMaskOpGpu *op = &frame->mask_ops[m_start + mi];
                        /* Render single mask op into mask_tmp_view. */
                        {
                            Target tmp = {.view=ctx->mask_tmp_view};
                            WGPURenderPassEncoder rp = begin_target_pass(enc, &tmp);
                            if (op->image_key != 0) {
                                WGPUBindGroup ibg = image_find_bg(ctx, op->image_key);
                                if (ibg && ctx->mask_image_pipeline) {
                                    wgpuRenderPassEncoderSetPipeline(rp, ctx->mask_image_pipeline);
                                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                                    wgpuRenderPassEncoderSetBindGroup(rp, 1, ibg, 0, NULL);
                                    wgpuRenderPassEncoderSetVertexBuffer(
                                        rp, 0, ctx->mask_inst_buf,
                                        (uint64_t)(m_start + mi) * sizeof(MaskInstGpu),
                                        sizeof(MaskInstGpu)
                                    );
                                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                                }
                            } else if (ctx->mask_paint_pipeline && ctx->paint_bg) {
                                wgpuRenderPassEncoderSetPipeline(rp, ctx->mask_paint_pipeline);
                                wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                                wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->paint_bg, 0, NULL);
                                wgpuRenderPassEncoderSetVertexBuffer(
                                    rp, 0, ctx->mask_inst_buf,
                                    (uint64_t)(m_start + mi) * sizeof(MaskInstGpu),
                                    sizeof(MaskInstGpu)
                                );
                                wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                            }
                            wgpuRenderPassEncoderEnd(rp);
                            wgpuRenderPassEncoderRelease(rp);
                        }
                        /* Fold mask_tmp into mask_accum via mask_combine.wgsl. */
                        WGPURenderPipeline comb = ctx->mask_combine_add_pipeline;
                        if (op->composite == 1) comb = ctx->mask_combine_sub_pipeline;
                        else if (op->composite == 2) comb = ctx->mask_combine_intersect_pipeline;
                        else if (op->composite == 3) comb = ctx->mask_combine_exclude_pipeline;
                        if (comb) {
                            WGPURenderPassEncoder rp = begin_target_pass(enc, &accum);
                            wgpuRenderPassEncoderSetPipeline(rp, comb);
                            wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                            wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->mask_tmp_bg, 0, NULL);
                            wgpuRenderPassEncoderSetVertexBuffer(
                                rp, 0, ctx->layer_inst_buf,
                                (uint64_t)b.start * sizeof(MosaicLayerCompositeGpu),
                                sizeof(MosaicLayerCompositeGpu)
                            );
                            wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                            wgpuRenderPassEncoderEnd(rp);
                            wgpuRenderPassEncoderRelease(rp);
                        }
                    }
                }
                WGPURenderPassEncoder rp = begin_target_pass(enc, current);
                int has_analytic_mask =
                    !has_multi_mask &&
                    frame->layers[b.start].mask_params[3] > 0.5f &&
                    ctx->analytic_layer_pipeline != NULL &&
                    ctx->paint_bg != NULL;
                if (has_multi_mask) {
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->masked_layer_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, layer->bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->mask_accum_bg, 0, NULL);
                } else if (has_analytic_mask) {
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->analytic_layer_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, layer->bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->paint_bg, 0, NULL);
                } else {
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->layer_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, layer->bg, 0, NULL);
                }
                wgpuRenderPassEncoderSetVertexBuffer(
                    rp, 0, ctx->layer_inst_buf,
                    (uint64_t)b.start * sizeof(MosaicLayerCompositeGpu),
                    sizeof(MosaicLayerCompositeGpu)
                );
                wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                wgpuRenderPassEncoderEnd(rp);
                wgpuRenderPassEncoderRelease(rp);
            }
            bi++;
        } else if (b.kind == 1 || b.kind == 7) {
            size_t source_depth = depth;
            if (b.kind == 7) {
                populate_target(enc, current);
                depth--;
                current = depth ? &ctx->groups[depth - 1].target : &root;
            }
            int behind = (b.pad & MOSAIC_BACKDROP_BEHIND) != 0;
            int reuse = behind && behind_ready && (b.pad & MOSAIC_BACKDROP_REUSE) != 0;
            WGPUBindGroup snap_bg = behind ? ctx->behind_bg : ctx->snapshot_bg;
            if (!reuse) {
                /* A Behind run owns one source instant. Collect disjoint crops
                 * now, before any sibling can write over a later read. */
                Crop first = {0};
                for (uint32_t j = bi; j < frame->batch_count; ++j) {
                    const MosaicDrawBatchGpu *next = &frame->batches[j];
                    if (j != bi) {
                        if (!behind) break;
                        if (next->kind != 1 || !(next->pad & MOSAIC_BACKDROP_BEHIND)) continue;
                        if (!(next->pad & MOSAIC_BACKDROP_REUSE)) break;
                    }
                    const MosaicBackdropParamsGpu *p = &patched_backdrops[next->start];
                    float red = p->rotation[2];
                    float halo = bd_levels[next->start] < 0 ? 0 :
                        (ceilf(3 * p->displacement[3] * u.scale / red) + 6) * red;
                    Crop crop = source_crop(p, u.scale, phys_w, phys_h, 1, halo);
                    if (j != bi && crop.x >= first.x && crop.y >= first.y &&
                        crop.x + crop.w <= first.x + first.w && crop.y + crop.h <= first.y + first.h) continue;
                    if (j == bi) first = crop;
                    capture_crop(ctx, enc, &root, source_depth, behind, crop);
                }
                if (behind) behind_ready = 1;
            }

            int lvl = bd_levels[b.start];
            WGPUBindGroup source_bg = snap_bg;

            if (lvl >= 0) {
                uint64_t off_ds = (uint64_t)(b.start * 3u) * sizeof(BlurInstanceGpu);
                uint64_t off_h = (uint64_t)(b.start * 3u + 1u) * sizeof(BlurInstanceGpu);
                uint64_t off_v = (uint64_t)(b.start * 3u + 2u) * sizeof(BlurInstanceGpu);
                WGPUBindGroup h_src_bg = snap_bg;

                if (lvl >= 2 && ctx->downsample_pipeline) {
                    Target scratch = {.view=ctx->scratch_view[lvl - 1][0]};
                    WGPURenderPassEncoder rp = begin_target_pass(enc, &scratch);
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->downsample_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, snap_bg, 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_ds, sizeof(BlurInstanceGpu));
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                    h_src_bg = ctx->scratch_bg[lvl - 1][0];
                }

                {
                    Target scratch = {.view=ctx->scratch_view[lvl][1]};
                    WGPURenderPassEncoder rp = begin_target_pass(enc, &scratch);
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->blur_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, h_src_bg, 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_h, sizeof(BlurInstanceGpu));
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                }

                {
                    Target scratch = {.view=ctx->scratch_view[lvl][0]};
                    WGPURenderPassEncoder rp = begin_target_pass(enc, &scratch);
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->blur_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->scratch_bg[lvl][1], 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_v, sizeof(BlurInstanceGpu));
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                }

                source_bg = ctx->scratch_bg[lvl][0];
            }

            WGPURenderPipeline bd_pipe = select_backdrop_pipeline(ctx, patched_backdrops[b.start].displacement[2], b.key_hash);
            {
                WGPURenderPassEncoder rp = begin_target_pass(enc, current);
                const uint32_t *marks = patched_backdrops[b.start].marks;
                draw_marks(ctx, rp, marks);
                wgpuRenderPassEncoderSetPipeline(rp, bd_pipe);
                wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                wgpuRenderPassEncoderSetBindGroup(rp, 1, source_bg, 0, NULL);
                wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->backdrop_params_bg, 0, NULL);
                wgpuRenderPassEncoderDraw(rp, 6, 1, 0, b.start);
                draw_marks(ctx, rp, marks + 2);
                wgpuRenderPassEncoderEnd(rp);
                wgpuRenderPassEncoderRelease(rp);
            }
            bi++;
        } else {
            bi++;
        }
        if (b.kind == 1 || b.kind == 6 || b.kind == 7) backdrops_ns += monotonic_ns() - t_batch;
        else if (b.kind == 4 || b.kind == 5) masks_ns += monotonic_ns() - t_batch;
    }

    populate_target(enc, &root);
    if (use_offscreen) {
        /* A seeded canvas already contains the host. Blending it again doubles host alpha. */
        int replace = frame->load_clear || copy_source;
        Target output = {.view=target_view, .populated=!replace};
        WGPURenderPassEncoder rp = begin_target_pass(enc, &output);
        wgpuRenderPassEncoderSetPipeline(
            rp, replace ? ctx->blit_clear_pipeline : ctx->blit_blend_pipeline);
        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->canvas_bg, 0, NULL);
        wgpuRenderPassEncoderDraw(rp, 3, 1, 0, 0);
        wgpuRenderPassEncoderEnd(rp);
        wgpuRenderPassEncoderRelease(rp);
    }

    WGPUCommandBufferDescriptor cbd = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
    WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(enc, &cbd);
    if (!cmd) {
        wgpuCommandEncoderRelease(enc);
        return 0;
    }
    wgpuQueueSubmit(ctx->queue, 1, &cmd);

    wgpuCommandBufferRelease(cmd);
    wgpuCommandEncoderRelease(enc);

    ctx->last_timings.encode_us = monotonic_us() - t_start_us;
    ctx->last_timings.shape_count = frame->shape_count;
    ctx->last_timings.glyph_count = frame->glyph_count;
    ctx->last_timings.backdrop_count = frame->backdrop_count;
    ctx->last_timings.batch_count = frame->batch_count;
    ctx->last_timings.shapes_us = shapes_ns / 1000ULL;
    ctx->last_timings.glyphs_us = glyphs_ns / 1000ULL;
    ctx->last_timings.backdrops_us = backdrops_ns / 1000ULL;
    ctx->last_timings.masks_us = masks_ns / 1000ULL;
    ctx->last_timings.culled_count = ctx->last_culled_count;
    return 1;
}

typedef struct ReadbackDone { int done; int ok; } ReadbackDone;
static void on_readback_map(WGPUMapAsyncStatus status, WGPUStringView msg, void *u1, void *u2) {
    (void)msg; (void)u2;
    ReadbackDone *rd = (ReadbackDone *)u1;
    rd->ok = (status == WGPUMapAsyncStatus_Success);
    rd->done = 1;
}

// Both the PPM diagnostic and headless tests use the same padded copy and map.
static WGPUBuffer map_readback(MosaicWgpuCtx *ctx, WGPUTexture src, uint32_t w, uint32_t h,
                               uint32_t *stride, const uint8_t **pixels) {
    uint32_t bpr = ((w * 4u + 255u) / 256u) * 256u;
    uint64_t total = (uint64_t)bpr * (uint64_t)h;
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = total;
    bd.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead;
    WGPUBuffer staging = wgpuDeviceCreateBuffer(ctx->device, &bd);
    if (!staging) return NULL;

    WGPUCommandEncoderDescriptor ced = WGPU_COMMAND_ENCODER_DESCRIPTOR_INIT;
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(ctx->device, &ced);
    if (!enc) goto fail;
    WGPUTexelCopyTextureInfo ti = {0};
    ti.texture = src;
    ti.aspect = WGPUTextureAspect_All;
    WGPUTexelCopyBufferInfo bi = {0};
    bi.buffer = staging;
    bi.layout.bytesPerRow = bpr;
    bi.layout.rowsPerImage = h;
    WGPUExtent3D ext = { w, h, 1 };
    wgpuCommandEncoderCopyTextureToBuffer(enc, &ti, &bi, &ext);
    WGPUCommandBufferDescriptor cbd = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
    WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(enc, &cbd);
    wgpuCommandEncoderRelease(enc);
    if (!cmd) goto fail;
    wgpuQueueSubmit(ctx->queue, 1, &cmd);
    wgpuCommandBufferRelease(cmd);

    ReadbackDone *rd = calloc(1, sizeof(*rd));
    if (!rd) goto fail;
    WGPUBufferMapCallbackInfo mcb = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mcb.mode = WGPUCallbackMode_AllowProcessEvents;
    mcb.callback = on_readback_map;
    mcb.userdata1 = rd;
    wgpuBufferMapAsync(staging, WGPUMapMode_Read, 0, total, mcb);
    if (!wait_for_callback(ctx->instance, &rd->done)) goto fail;
    int ok = rd->ok;
    free(rd);
    if (!ok) goto fail;
    *stride = bpr;
    *pixels = wgpuBufferGetConstMappedRange(staging, 0, total);
    if (*pixels) return staging;
    wgpuBufferUnmap(staging);
fail:
    wgpuBufferRelease(staging);
    return NULL;
}

int32_t mosaic_wgpu_headless_read(uint64_t handle, uint8_t *out, uint64_t len) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx || !ctx->headless_tex || !out) return 0;
    uint32_t w = ctx->phys_width, h = ctx->phys_height, stride;
    if (len < 4ULL * w * h) return 0;
    const uint8_t *pixels;
    WGPUBuffer staging = map_readback(ctx, ctx->headless_tex, w, h, &stride, &pixels);
    if (!staging) return 0;
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *p = pixels + (size_t)y * stride;
        for (uint32_t x = 0; x < w; x++, p += 4, out += 4) {
            out[0] = p[2];
            out[1] = p[1];
            out[2] = p[0];
            out[3] = p[3];
        }
    }
    wgpuBufferUnmap(staging);
    wgpuBufferRelease(staging);
    return 1;
}

static void dump_ppm(MosaicWgpuCtx *ctx, WGPUTexture src, uint32_t w, uint32_t h, const char *path) {
    uint32_t bpr;
    const uint8_t *ptr;
    WGPUBuffer staging = map_readback(ctx, src, w, h, &bpr, &ptr);
    if (!staging) return;
    int is_bgra = (ctx->format == WGPUTextureFormat_BGRA8Unorm || ctx->format == WGPUTextureFormat_BGRA8UnormSrgb);
    FILE *f = fopen(path, "wb");
    if (f) {
        fprintf(f, "P6\n%u %u\n255\n", w, h);
        uint8_t *row = (uint8_t *)malloc((size_t)w * 3u);
        if (row) {
            for (uint32_t y = 0; y < h; y++) {
                const uint8_t *p = ptr + (size_t)y * bpr;
                for (uint32_t x = 0; x < w; x++) {
                    if (is_bgra) {
                        row[x * 3 + 0] = p[x * 4 + 2];
                        row[x * 3 + 1] = p[x * 4 + 1];
                        row[x * 3 + 2] = p[x * 4 + 0];
                    } else {
                        row[x * 3 + 0] = p[x * 4 + 0];
                        row[x * 3 + 1] = p[x * 4 + 1];
                        row[x * 3 + 2] = p[x * 4 + 2];
                    }
                }
                fwrite(row, 1, (size_t)w * 3u, f);
            }
            free(row);
        }
        fclose(f);
    }
    wgpuBufferUnmap(staging);
    wgpuBufferRelease(staging);
}

static void maybe_dump_ppm(MosaicWgpuCtx *ctx, WGPUTexture src, uint32_t w, uint32_t h) {
    static int dumped = 0;
    const char *path = getenv("MOSAIC_DUMP_PPM");
    if (!path || !path[0] || dumped || !src || w == 0 || h == 0) return;
    static int frames_seen = 0;
    frames_seen++;
    if (frames_seen < 5) return;
    dumped = 1;

    dump_ppm(ctx, src, w, h, path);
}

void mosaic_wgpu_headless_dump(uint64_t handle, int32_t inspector) {
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    const char *path = getenv(inspector ? "MOSAIC_DUMP_INSPECTOR_PPM" : "MOSAIC_DUMP_PPM");
    if (ctx && ctx->headless_tex && path && *path)
        dump_ppm(ctx, ctx->headless_tex, ctx->phys_width, ctx->phys_height, path);
}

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
) {
    if (handle == 0) return 0;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx->surface) return 0;

#ifdef __ANDROID__
    /* wgpu-hal gives the fence of an acquired image one second, then loses the device, and
     * wgpuSurfaceGetCurrentTexture aborts (gfx-rs/wgpu#11000). An Android driver may signal that
     * fence on the queue behind our last frame, so a slow frame is fatal. Finish it first. */
    wgpuDevicePoll(ctx->device, 1, NULL);
#endif
    WGPUSurfaceTexture st = {0};
    wgpuSurfaceGetCurrentTexture(ctx->surface, &st);
    if (st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal &&
        st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        if (st.texture) wgpuTextureRelease(st.texture);
#ifdef __ANDROID__
        /* Android destroyed the window during a frame. Configuring it aborts. The pending
         * background event detaches it, and resuming brings a new one. */
        if (st.status == WGPUSurfaceGetCurrentTextureStatus_Lost) return 0;
#endif
        configure_surface(ctx);
        wgpuSurfaceGetCurrentTexture(ctx->surface, &st);
        if (st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal &&
            st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        }
    }

    if (!st.texture) return 0;
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    if (!view) {
        wgpuTextureRelease(st.texture);
        return 0;
    }
    MosaicFrameDesc frame = {0};
    frame.logical_width = logical_width;
    frame.logical_height = logical_height;
    frame.scale = scale;
    frame.load_clear = load_clear;
    frame.clear_rgba[0] = clear_r;
    frame.clear_rgba[1] = clear_g;
    frame.clear_rgba[2] = clear_b;
    frame.clear_rgba[3] = clear_a;
    frame.shapes = shapes;
    frame.shape_count = shape_count;
    frame.path_points = path_points;
    frame.path_point_count = path_point_count;
    frame.clips = clips;
    frame.clip_count = clip_count;
    frame.glyphs = glyphs;
    frame.glyph_count = glyph_count;
    frame.glyph_uploads = glyph_uploads;
    frame.glyph_upload_count = glyph_upload_count;
    frame.glyph_upload_pixels = glyph_upload_pixels;
    frame.glyph_upload_pixel_len = glyph_upload_pixel_len;
    frame.images = images;
    frame.image_count = image_count;
    frame.image_uploads = image_uploads;
    frame.image_upload_count = image_upload_count;
    frame.image_upload_pixels = image_upload_pixels;
    frame.image_upload_pixel_len = image_upload_pixel_len;
    frame.layers = layers;
    frame.layer_count = layer_count;
    frame.mask_ops = mask_ops;
    frame.mask_op_count = mask_op_count;
    frame.paint_layers = paint_layers;
    frame.paint_layer_count = paint_layer_count;
    frame.paint_stops = paint_stops;
    frame.paint_stop_count = paint_stop_count;
    frame.backdrops = backdrops;
    frame.backdrop_count = backdrop_count;
    frame.batches = batches;
    frame.batch_count = batch_count;

    int32_t ok = encode_frame_impl(ctx, view, NULL, ctx->phys_width, ctx->phys_height, &frame);
    if (ok && ctx->canvas_tex) {
        maybe_dump_ppm(ctx, ctx->canvas_tex, ctx->offscreen_w, ctx->offscreen_h);
    }
    wgpuTextureViewRelease(view);
    if (ok) ok = wgpuSurfacePresent(ctx->surface) == WGPUStatus_Success;
    if (ok) evict_images(ctx);
    wgpuTextureRelease(st.texture);

    if (st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        configure_surface(ctx);
    }
    return ok;
}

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
) {
    if (mosaic_wgpu_is_detached(handle) || target_view_ptr == 0) return 0;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    MosaicFrameDesc frame = {0};
    frame.logical_width = logical_width;
    frame.logical_height = logical_height;
    frame.scale = scale;
    frame.load_clear = load_clear;
    frame.clear_rgba[0] = clear_r;
    frame.clear_rgba[1] = clear_g;
    frame.clear_rgba[2] = clear_b;
    frame.clear_rgba[3] = clear_a;
    frame.shapes = shapes;
    frame.shape_count = shape_count;
    frame.path_points = path_points;
    frame.path_point_count = path_point_count;
    frame.clips = clips;
    frame.clip_count = clip_count;
    frame.glyphs = glyphs;
    frame.glyph_count = glyph_count;
    frame.glyph_uploads = glyph_uploads;
    frame.glyph_upload_count = glyph_upload_count;
    frame.glyph_upload_pixels = glyph_upload_pixels;
    frame.glyph_upload_pixel_len = glyph_upload_pixel_len;
    frame.images = images;
    frame.image_count = image_count;
    frame.image_uploads = image_uploads;
    frame.image_upload_count = image_upload_count;
    frame.image_upload_pixels = image_upload_pixels;
    frame.image_upload_pixel_len = image_upload_pixel_len;
    frame.layers = layers;
    frame.layer_count = layer_count;
    frame.mask_ops = mask_ops;
    frame.mask_op_count = mask_op_count;
    frame.paint_layers = paint_layers;
    frame.paint_layer_count = paint_layer_count;
    frame.paint_stops = paint_stops;
    frame.paint_stop_count = paint_stop_count;
    frame.backdrops = backdrops;
    frame.backdrop_count = backdrop_count;
    frame.batches = batches;
    frame.batch_count = batch_count;

    int32_t ok = encode_frame_impl(
        ctx,
        (WGPUTextureView)(uintptr_t)target_view_ptr,
        (WGPUTexture)(uintptr_t)source_texture_ptr,
        phys_width > 0 ? phys_width : 1,
        phys_height > 0 ? phys_height : 1,
        &frame
    );
    if (ok) evict_images(ctx);
    return ok;
}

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
) {
    return mosaic_wgpu_encode_into_with_source(
        handle, target_view_ptr, 0, phys_width, phys_height, logical_width, logical_height, scale,
        load_clear, clear_r, clear_g, clear_b, clear_a, shapes, shape_count, path_points, path_point_count, clips, clip_count,
        glyphs, glyph_count, glyph_uploads, glyph_upload_count, glyph_upload_pixels, glyph_upload_pixel_len,
        images, image_count, image_uploads, image_upload_count, image_upload_pixels, image_upload_pixel_len,
        layers, layer_count, mask_ops, mask_op_count, paint_layers, paint_layer_count, paint_stops, paint_stop_count,
        backdrops, backdrop_count, batches, batch_count);
}
