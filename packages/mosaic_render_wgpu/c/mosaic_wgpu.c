#include "mosaic_wgpu.h"

#include <webgpu/webgpu.h>
#include <webgpu/wgpu.h>

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct FrameUniformsGpu {
    float viewport[2];
    float scale;
    float pad;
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

#define MOSAIC_BLUR_LEVELS 4
#define MOSAIC_MAX_LAYERS 8
#define MOSAIC_ATLAS_DIM 2048
#define MOSAIC_ATLAS_HASH_CAP 16384
#define MOSAIC_IMAGE_CAP 256
#define MOSAIC_DYN_BACKDROP_CAP 64

typedef struct DynamicBackdropSlot {
    uint64_t key_hash;
    uint64_t last_use;
    WGPURenderPipeline pipeline;
    uint8_t occupied;
} DynamicBackdropSlot;

typedef struct AtlasEntry {
    uint64_t key;
    float u0, v0, u1, v1;
    uint8_t occupied;
} AtlasEntry;

typedef struct ImageCacheEntry {
    uint64_t key;
    WGPUTexture tex;
    WGPUTextureView view;
    WGPUBindGroup bg;
    uint8_t occupied;
} ImageCacheEntry;

typedef struct MosaicWgpuCtx {
    WGPUInstance instance;
    WGPUSurface surface;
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

    DynamicBackdropSlot dyn_backdrops[MOSAIC_DYN_BACKDROP_CAP];
    uint64_t dyn_clock;
    MosaicFrameTimings last_timings;
    uint64_t last_flatten_us;
    uint64_t last_culled_count;

    /* R8Unorm shelf-packed glyph atlas. */
    WGPUTexture atlas_tex;
    WGPUTextureView atlas_view;
    WGPUBindGroup atlas_bg;
    uint32_t atlas_cursor_x;
    uint32_t atlas_cursor_y;
    uint32_t atlas_row_h;
    AtlasEntry *atlas_table;

    /* Cached RGBA8UnormSrgb image textures. */
    ImageCacheEntry images[MOSAIC_IMAGE_CAP];

    /* Grow-only dynamic upload buffers. */
    WGPUBuffer shape_buf;
    size_t shape_cap;
    WGPUBuffer path_points_buf;
    size_t path_points_cap;
    WGPUBuffer glyph_buf;
    size_t glyph_cap;
    GlyphInstanceGpu *glyph_cpu_scratch;
    size_t glyph_cpu_cap;
    WGPUBuffer image_inst_buf;
    size_t image_inst_cap;
    GlyphInstanceGpu *image_cpu_scratch;
    size_t image_cpu_cap;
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

    /* Pooled offscreen isolation layer targets (depth 0..MOSAIC_MAX_LAYERS-1). */
    WGPUTexture layer_tex[MOSAIC_MAX_LAYERS];
    WGPUTextureView layer_view[MOSAIC_MAX_LAYERS];
    WGPUBindGroup layer_bg[MOSAIC_MAX_LAYERS];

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
        fprintf(stderr, "mosaic_wgpu: adapter error: %.*s\n", (int)message.length, message.data);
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
        fprintf(stderr, "mosaic_wgpu: device error: %.*s\n", (int)message.length, message.data);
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
    fprintf(stderr, "mosaic_wgpu: uncaptured error (%u): %.*s\n",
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

static uint32_t hash_u64(uint64_t k) {
    k ^= k >> 33;
    k *= 0xff51afd7ed558ccdULL;
    k ^= k >> 33;
    k *= 0xc4ceb9fe1a85ec53ULL;
    k ^= k >> 33;
    return (uint32_t)k;
}

static const AtlasEntry *atlas_find(const MosaicWgpuCtx *ctx, uint64_t key) {
    if (!ctx->atlas_table) return NULL;
    uint32_t mask = MOSAIC_ATLAS_HASH_CAP - 1;
    uint32_t idx = hash_u64(key) & mask;
    for (uint32_t probe = 0; probe < MOSAIC_ATLAS_HASH_CAP; probe++) {
        const AtlasEntry *e = &ctx->atlas_table[(idx + probe) & mask];
        if (!e->occupied) return NULL;
        if (e->key == key) return e;
    }
    return NULL;
}

static void atlas_insert(
    MosaicWgpuCtx *ctx,
    uint64_t key,
    uint32_t w,
    uint32_t h,
    const uint8_t *pixels
) {
    if (!ctx->atlas_table || !ctx->atlas_tex || !pixels || w == 0 || h == 0) return;
    if (atlas_find(ctx, key) != NULL) return;
    if (w + 2 > MOSAIC_ATLAS_DIM || h + 2 > MOSAIC_ATLAS_DIM) return;

    if (ctx->atlas_cursor_x + w + 2 > MOSAIC_ATLAS_DIM) {
        ctx->atlas_cursor_x = 1;
        ctx->atlas_cursor_y += ctx->atlas_row_h + 1;
        ctx->atlas_row_h = 0;
    }
    if (ctx->atlas_cursor_y + h + 2 > MOSAIC_ATLAS_DIM) {
        memset(ctx->atlas_table, 0, sizeof(AtlasEntry) * MOSAIC_ATLAS_HASH_CAP);
        ctx->atlas_cursor_x = 1;
        ctx->atlas_cursor_y = 1;
        ctx->atlas_row_h = 0;
    }

    uint32_t x = ctx->atlas_cursor_x;
    uint32_t y = ctx->atlas_cursor_y;
    ctx->atlas_cursor_x += w + 2;
    if (h + 1 > ctx->atlas_row_h) ctx->atlas_row_h = h + 1;

    /* Upload with a guaranteed 1px zero gutter around the glyph bitmap so linear filtering
     * can never bleed stale or neighboring atlas texels even after an atlas wrap-around. */
    uint32_t pw = w + 2;
    uint32_t ph = h + 2;
    uint8_t stack_pad[4096];
    size_t pad_bytes = (size_t)pw * (size_t)ph;
    uint8_t *padded = (pad_bytes <= sizeof(stack_pad)) ? stack_pad : (uint8_t *)malloc(pad_bytes);
    if (padded) {
        memset(padded, 0, pad_bytes);
        for (uint32_t row = 0; row < h; row++) {
            memcpy(padded + (size_t)(row + 1) * (size_t)pw + 1, pixels + (size_t)row * (size_t)w, w);
        }
        WGPUTexelCopyTextureInfo dst = {0};
        dst.texture = ctx->atlas_tex;
        dst.origin.x = x - 1;
        dst.origin.y = y - 1;
        dst.aspect = WGPUTextureAspect_All;

        WGPUTexelCopyBufferLayout layout = {0};
        layout.bytesPerRow = pw;
        layout.rowsPerImage = ph;
        WGPUExtent3D ext = { pw, ph, 1 };
        wgpuQueueWriteTexture(ctx->queue, &dst, padded, pad_bytes, &layout, &ext);
        if (padded != stack_pad) free(padded);
    }

    uint32_t mask = MOSAIC_ATLAS_HASH_CAP - 1;
    uint32_t idx = hash_u64(key) & mask;
    for (uint32_t probe = 0; probe < MOSAIC_ATLAS_HASH_CAP; probe++) {
        AtlasEntry *e = &ctx->atlas_table[(idx + probe) & mask];
        if (!e->occupied || e->key == key) {
            e->key = key;
            e->u0 = (float)x / (float)MOSAIC_ATLAS_DIM;
            e->v0 = (float)y / (float)MOSAIC_ATLAS_DIM;
            e->u1 = (float)(x + w) / (float)MOSAIC_ATLAS_DIM;
            e->v1 = (float)(y + h) / (float)MOSAIC_ATLAS_DIM;
            e->occupied = 1;
            break;
        }
    }
}

static WGPUBindGroup image_find_bg(const MosaicWgpuCtx *ctx, uint64_t key) {
    for (int i = 0; i < MOSAIC_IMAGE_CAP; i++) {
        if (ctx->images[i].occupied && ctx->images[i].key == key) {
            return ctx->images[i].bg;
        }
    }
    return NULL;
}

static void image_insert(
    MosaicWgpuCtx *ctx,
    uint64_t key,
    uint32_t w,
    uint32_t h,
    const uint8_t *rgba
) {
    if (!rgba || w == 0 || h == 0) return;
    if (image_find_bg(ctx, key) != NULL) return;
    int slot = -1;
    for (int i = 0; i < MOSAIC_IMAGE_CAP; i++) {
        if (!ctx->images[i].occupied) {
            slot = i;
            break;
        }
    }
    if (slot < 0) return;

    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_image");
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = w;
    td.size.height = h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = WGPUTextureFormat_RGBA8UnormSrgb;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    WGPUTexture tex = wgpuDeviceCreateTexture(ctx->device, &td);
    WGPUTextureView view = wgpuTextureCreateView(tex, NULL);
    WGPUBindGroup bg = make_tex_bg(ctx, view);

    WGPUTexelCopyTextureInfo dst = {0};
    dst.texture = tex;
    dst.aspect = WGPUTextureAspect_All;
    WGPUTexelCopyBufferLayout layout = {0};
    layout.bytesPerRow = w * 4u;
    layout.rowsPerImage = h;
    WGPUExtent3D ext = { w, h, 1 };
    wgpuQueueWriteTexture(ctx->queue, &dst, rgba, (size_t)w * (size_t)h * 4u, &layout, &ext);

    ctx->images[slot].key = key;
    ctx->images[slot].tex = tex;
    ctx->images[slot].view = view;
    ctx->images[slot].bg = bg;
    ctx->images[slot].occupied = 1;
}

static int ensure_buffer(
    WGPUDevice device,
    WGPUBuffer *buf,
    size_t *cap,
    size_t needed,
    WGPUBufferUsage usage,
    const char *label
) {
    if (needed < 64) {
        needed = 64;
    }
    if (*buf && *cap >= needed) {
        return 0;
    }
    if (*buf) {
        wgpuBufferRelease(*buf);
        *buf = NULL;
    }
    size_t next_cap = (*cap > 0) ? *cap : 256;
    while (next_cap < needed) {
        next_cap *= 2;
    }
    WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
    desc.label = sv(label);
    desc.size = next_cap;
    desc.usage = usage | WGPUBufferUsage_CopyDst;
    *buf = wgpuDeviceCreateBuffer(device, &desc);
    *cap = next_cap;
    return 1;
}

static void release_offscreen(MosaicWgpuCtx *ctx) {
    if (ctx->canvas_bg) { wgpuBindGroupRelease(ctx->canvas_bg); ctx->canvas_bg = NULL; }
    if (ctx->canvas_view) { wgpuTextureViewRelease(ctx->canvas_view); ctx->canvas_view = NULL; }
    if (ctx->canvas_tex) { wgpuTextureRelease(ctx->canvas_tex); ctx->canvas_tex = NULL; }
    if (ctx->snapshot_bg) { wgpuBindGroupRelease(ctx->snapshot_bg); ctx->snapshot_bg = NULL; }
    if (ctx->snapshot_view) { wgpuTextureViewRelease(ctx->snapshot_view); ctx->snapshot_view = NULL; }
    if (ctx->snapshot_tex) { wgpuTextureRelease(ctx->snapshot_tex); ctx->snapshot_tex = NULL; }
    if (ctx->behind_bg) { wgpuBindGroupRelease(ctx->behind_bg); ctx->behind_bg = NULL; }
    if (ctx->behind_view) { wgpuTextureViewRelease(ctx->behind_view); ctx->behind_view = NULL; }
    if (ctx->behind_tex) { wgpuTextureRelease(ctx->behind_tex); ctx->behind_tex = NULL; }
    for (int d = 0; d < MOSAIC_MAX_LAYERS; d++) {
        if (ctx->layer_bg[d]) { wgpuBindGroupRelease(ctx->layer_bg[d]); ctx->layer_bg[d] = NULL; }
        if (ctx->layer_view[d]) { wgpuTextureViewRelease(ctx->layer_view[d]); ctx->layer_view[d] = NULL; }
        if (ctx->layer_tex[d]) { wgpuTextureRelease(ctx->layer_tex[d]); ctx->layer_tex[d] = NULL; }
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

static void ensure_offscreen(MosaicWgpuCtx *ctx, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (ctx->canvas_tex && ctx->offscreen_w == w && ctx->offscreen_h == h) {
        return;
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
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopySrc;
    ctx->canvas_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    ctx->canvas_view = wgpuTextureCreateView(ctx->canvas_tex, NULL);
    ctx->canvas_bg = make_tex_bg(ctx, ctx->canvas_view);

    td.label = sv("mosaic_snapshot");
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    ctx->snapshot_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    ctx->snapshot_view = wgpuTextureCreateView(ctx->snapshot_tex, NULL);
    ctx->snapshot_bg = make_tex_bg(ctx, ctx->snapshot_view);

    ctx->offscreen_w = w;
    ctx->offscreen_h = h;
}

static void ensure_behind_snapshot(MosaicWgpuCtx *ctx) {
    if (ctx->behind_tex) return;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_behind_snapshot");
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = ctx->offscreen_w;
    td.size.height = ctx->offscreen_h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
    ctx->behind_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    ctx->behind_view = wgpuTextureCreateView(ctx->behind_tex, NULL);
    ctx->behind_bg = make_tex_bg(ctx, ctx->behind_view);
}

static void ensure_layer_target(MosaicWgpuCtx *ctx, int depth, uint32_t w, uint32_t h) {
    if (depth < 0 || depth >= MOSAIC_MAX_LAYERS) return;
    ensure_offscreen(ctx, w, h);
    if (ctx->layer_tex[depth]) return;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_layer");
    td.dimension = WGPUTextureDimension_2D;
    td.size.width = ctx->offscreen_w;
    td.size.height = ctx->offscreen_h;
    td.size.depthOrArrayLayers = 1;
    td.mipLevelCount = 1;
    td.sampleCount = 1;
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopySrc;
    ctx->layer_tex[depth] = wgpuDeviceCreateTexture(ctx->device, &td);
    ctx->layer_view[depth] = wgpuTextureCreateView(ctx->layer_tex[depth], NULL);
    ctx->layer_bg[depth] = make_layer_tex_bg(ctx, ctx->layer_view[depth]);
}

static void ensure_mask_targets(MosaicWgpuCtx *ctx, uint32_t w, uint32_t h) {
    ensure_offscreen(ctx, w, h);
    if (ctx->mask_accum_tex && ctx->mask_tmp_tex) return;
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
    ctx->mask_accum_view = wgpuTextureCreateView(ctx->mask_accum_tex, NULL);
    ctx->mask_accum_bg = make_layer_tex_bg(ctx, ctx->mask_accum_view);

    td.label = sv("mosaic_mask_tmp");
    ctx->mask_tmp_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    ctx->mask_tmp_view = wgpuTextureCreateView(ctx->mask_tmp_tex, NULL);
    ctx->mask_tmp_bg = make_layer_tex_bg(ctx, ctx->mask_tmp_view);
}

static void ensure_scratch_level(MosaicWgpuCtx *ctx, int lvl, uint32_t w, uint32_t h) {
    if (w == 0) w = 1;
    if (h == 0) h = 1;
    if (ctx->scratch_tex[lvl][0] && ctx->scratch_w[lvl] == w && ctx->scratch_h[lvl] == h) {
        return;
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
        ctx->scratch_view[lvl][i] = wgpuTextureCreateView(ctx->scratch_tex[lvl][i], NULL);
        ctx->scratch_bg[lvl][i] = make_tex_bg(ctx, ctx->scratch_view[lvl][i]);
    }
    ctx->scratch_w[lvl] = w;
    ctx->scratch_h[lvl] = h;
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
    const char *blit_wgsl
) {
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

    /* Paint Group: paint_layers (0), paint_stops (1), path_points (2). */
    {
        WGPUBindGroupLayoutEntry entries[3];
        for (int i = 0; i < 3; i++) {
            entries[i] = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
            entries[i].binding = (uint32_t)i;
            entries[i].visibility = WGPUShaderStage_Fragment;
            entries[i].buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
        }
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_paint_bgl");
        d.entryCount = 3;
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

    /* Backdrop params storage BGL. */
    {
        WGPUBindGroupLayoutEntry e = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        e.binding = 0;
        e.visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
        e.buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
        WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
        d.label = sv("mosaic_backdrop_params_bgl");
        d.entryCount = 1;
        d.entries = &e;
        ctx->backdrop_params_bgl = wgpuDeviceCreateBindGroupLayout(ctx->device, &d);
    }

    /* R8Unorm glyph coverage atlas (2048x2048). */
    {
        WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
        td.label = sv("mosaic_glyph_atlas");
        td.dimension = WGPUTextureDimension_2D;
        td.size.width = MOSAIC_ATLAS_DIM;
        td.size.height = MOSAIC_ATLAS_DIM;
        td.size.depthOrArrayLayers = 1;
        td.mipLevelCount = 1;
        td.sampleCount = 1;
        td.format = WGPUTextureFormat_R8Unorm;
        td.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
        ctx->atlas_tex = wgpuDeviceCreateTexture(ctx->device, &td);
        ctx->atlas_view = wgpuTextureCreateView(ctx->atlas_tex, NULL);
        ctx->atlas_bg = make_tex_bg(ctx, ctx->atlas_view);
        ctx->atlas_cursor_x = 1;
        ctx->atlas_cursor_y = 1;
        ctx->atlas_row_h = 0;
        ctx->atlas_table = (AtlasEntry *)calloc(MOSAIC_ATLAS_HASH_CAP, sizeof(AtlasEntry));
    }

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
        WGPUBindGroupLayout bgls[2] = { ctx->uniform_bgl, ctx->tex_bgl };
        WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
        pld.bindGroupLayoutCount = 2;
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

    /* 5. Liquid Glass base + spectral chromatic backdrop pipelines. */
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

    return ctx->shape_pipeline && ctx->solid_box_pipeline && ctx->box_pipeline &&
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

static WGPUSurface create_surface(WGPUInstance instance, const MosaicSurfaceHandle *s) {
    WGPUSurfaceDescriptor desc = WGPU_SURFACE_DESCRIPTOR_INIT;
    if (s->kind == MOSAIC_SURFACE_WAYLAND) {
        WGPUSurfaceSourceWaylandSurface wl = WGPU_SURFACE_SOURCE_WAYLAND_SURFACE_INIT;
        wl.display = (void *)(uintptr_t)s->handle_a;
        wl.surface = (void *)(uintptr_t)s->handle_b;
        desc.nextInChain = &wl.chain;
        return wgpuInstanceCreateSurface(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_XLIB) {
        WGPUSurfaceSourceXlibWindow xlib = WGPU_SURFACE_SOURCE_XLIB_WINDOW_INIT;
        xlib.display = (void *)(uintptr_t)s->handle_a;
        xlib.window = s->handle_b;
        desc.nextInChain = &xlib.chain;
        return wgpuInstanceCreateSurface(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_METAL) {
        WGPUSurfaceSourceMetalLayer ml = WGPU_SURFACE_SOURCE_METAL_LAYER_INIT;
        ml.layer = (void *)(uintptr_t)s->handle_a;
        desc.nextInChain = &ml.chain;
        return wgpuInstanceCreateSurface(instance, &desc);
    }
    if (s->kind == MOSAIC_SURFACE_WIN32) {
        WGPUSurfaceSourceWindowsHWND hwnd = WGPU_SURFACE_SOURCE_WINDOWS_HWND_INIT;
        hwnd.hinstance = (void *)(uintptr_t)s->handle_a;
        hwnd.hwnd = (void *)(uintptr_t)s->handle_b;
        desc.nextInChain = &hwnd.chain;
        return wgpuInstanceCreateSurface(instance, &desc);
    }
    return NULL;
}

// AllowProcessEvents callbacks are delivered by the thread pumping this instance.
// On timeout the caller deliberately leaves userdata alive for a late callback.
static int wait_for_callback(WGPUInstance instance, const int *done) {
    uint64_t start = mosaic_wgpu_now_us();
    while (!*done) {
        wgpuInstanceProcessEvents(instance);
        if (!*done && mosaic_wgpu_now_us() - start >= 10000000ULL) {
            fprintf(stderr, "mosaic_wgpu: callback timed out\n");
            return 0;
        }
    }
    return 1;
}

// Takes ownership of instance and (when present) surface, even on failure.
static MosaicWgpuCtx *open_device(WGPUInstance instance, WGPUSurface surface, int force_fallback) {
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
    aopt.forceFallbackAdapter = force_fallback;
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
            fprintf(stderr, "mosaic_wgpu: adapter=%.*s driver=%.*s backend=%u\n",
                    (int)info.device.length, info.device.data ? info.device.data : "",
                    (int)info.description.length, info.description.data ? info.description.data : "",
                    (unsigned)info.backendType);
            wgpuAdapterInfoFreeMembers(info);
        }
    }

    WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
    ddesc.label = sv("mosaic_device");
    ddesc.uncapturedErrorCallbackInfo.callback = on_uncaptured_error;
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
    const char *blit_wgsl
) {
    if (!surface || surface->kind == MOSAIC_SURFACE_NONE) return 0;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    WGPUInstance instance = wgpuCreateInstance(&idesc);
    if (!instance) return 0;
    WGPUSurface target = create_surface(instance, surface);
    if (!target) {
        wgpuInstanceRelease(instance);
        return 0;
    }
    MosaicWgpuCtx *ctx = open_device(instance, target, 0);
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
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl)) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    return (uint64_t)(uintptr_t)ctx;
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
    const char *blit_wgsl
) {
    if (!phys_width || !phys_height) return 0;
    WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
    WGPUInstance instance = wgpuCreateInstance(&idesc);
    if (!instance) return 0;
    MosaicWgpuCtx *ctx = open_device(instance, NULL, 1);
    if (!ctx) return 0;
    WGPULimits limits = WGPU_LIMITS_INIT;
    if (wgpuDeviceGetLimits(ctx->device, &limits) != WGPUStatus_Success ||
        phys_width > limits.maxTextureDimension2D || phys_height > limits.maxTextureDimension2D ||
        ((4ULL * phys_width + 255) & ~255ULL) * phys_height > limits.maxBufferSize) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    ctx->phys_width = phys_width;
    ctx->phys_height = phys_height;
    ctx->format = WGPUTextureFormat_BGRA8UnormSrgb;
    WGPUTextureDescriptor td = WGPU_TEXTURE_DESCRIPTOR_INIT;
    td.label = sv("mosaic_headless");
    td.dimension = WGPUTextureDimension_2D;
    td.size = (WGPUExtent3D){phys_width, phys_height, 1};
    td.format = ctx->format;
    td.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
    ctx->headless_tex = wgpuDeviceCreateTexture(ctx->device, &td);
    if (ctx->headless_tex) ctx->headless_view = wgpuTextureCreateView(ctx->headless_tex, NULL);
    if (!ctx->headless_view || !init_pipelines(ctx, shape_wgsl, glyph_wgsl, image_wgsl, gaussian_wgsl,
                        backdrop_wgsl, backdrop_spectral_wgsl,
                        backdrop_contour_wgsl, backdrop_adjacent_wgsl,
                        layer_wgsl, analytic_layer_wgsl,
                        mask_paint_wgsl, mask_image_wgsl,
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl)) {
        mosaic_wgpu_destroy((uint64_t)(uintptr_t)ctx);
        return 0;
    }
    return (uint64_t)(uintptr_t)ctx;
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
    const char *blit_wgsl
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
                        mask_combine_wgsl, masked_layer_wgsl, blit_wgsl)) {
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
    for (int i = 0; i < MOSAIC_IMAGE_CAP; i++) {
        if (ctx->images[i].occupied) {
            if (ctx->images[i].bg) wgpuBindGroupRelease(ctx->images[i].bg);
            if (ctx->images[i].view) wgpuTextureViewRelease(ctx->images[i].view);
            if (ctx->images[i].tex) wgpuTextureRelease(ctx->images[i].tex);
        }
    }
    if (ctx->atlas_bg) wgpuBindGroupRelease(ctx->atlas_bg);
    if (ctx->atlas_view) wgpuTextureViewRelease(ctx->atlas_view);
    if (ctx->atlas_tex) wgpuTextureRelease(ctx->atlas_tex);
    if (ctx->atlas_table) free(ctx->atlas_table);
    if (ctx->glyph_cpu_scratch) free(ctx->glyph_cpu_scratch);
    if (ctx->image_cpu_scratch) free(ctx->image_cpu_scratch);
    if (ctx->paint_bg) wgpuBindGroupRelease(ctx->paint_bg);
    if (ctx->backdrop_params_bg) wgpuBindGroupRelease(ctx->backdrop_params_bg);
    if (ctx->shape_buf) wgpuBufferRelease(ctx->shape_buf);
    if (ctx->path_points_buf) wgpuBufferRelease(ctx->path_points_buf);
    if (ctx->glyph_buf) wgpuBufferRelease(ctx->glyph_buf);
    if (ctx->image_inst_buf) wgpuBufferRelease(ctx->image_inst_buf);
    if (ctx->layer_inst_buf) wgpuBufferRelease(ctx->layer_inst_buf);
    if (ctx->mask_inst_buf) wgpuBufferRelease(ctx->mask_inst_buf);
    if (ctx->paint_layer_buf) wgpuBufferRelease(ctx->paint_layer_buf);
    if (ctx->paint_stop_buf) wgpuBufferRelease(ctx->paint_stop_buf);
    if (ctx->backdrop_buf) wgpuBufferRelease(ctx->backdrop_buf);
    if (ctx->blur_inst_buf) wgpuBufferRelease(ctx->blur_inst_buf);
    if (ctx->uniform_buf) wgpuBufferRelease(ctx->uniform_buf);
    for (int i = 0; i < MOSAIC_DYN_BACKDROP_CAP; i++) {
        if (ctx->dyn_backdrops[i].occupied && ctx->dyn_backdrops[i].pipeline) {
            wgpuRenderPipelineRelease(ctx->dyn_backdrops[i].pipeline);
        }
    }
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

void mosaic_wgpu_resize(uint64_t handle, uint32_t phys_width, uint32_t phys_height) {
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx->surface) return;
    ctx->phys_width = phys_width > 0 ? phys_width : 1;
    ctx->phys_height = phys_height > 0 ? phys_height : 1;
    configure_surface(ctx);
}

uint32_t mosaic_wgpu_compile_backdrop(uint64_t handle, uint64_t key_hash, const char *wgsl) {
    if (handle == 0 || !wgsl || !wgsl[0]) return 0;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    if (!ctx->device || !ctx->backdrop_pl) return 0;

    for (int i = 0; i < MOSAIC_DYN_BACKDROP_CAP; i++) {
        if (ctx->dyn_backdrops[i].occupied && ctx->dyn_backdrops[i].key_hash == key_hash) {
            ctx->dyn_backdrops[i].last_use = ++ctx->dyn_clock;
            return (uint32_t)(10 + i);
        }
    }

    int slot = -1;
    uint64_t oldest = UINT64_MAX;
    for (int i = 0; i < MOSAIC_DYN_BACKDROP_CAP; i++) {
        if (!ctx->dyn_backdrops[i].occupied) {
            slot = i;
            break;
        }
        if (ctx->dyn_backdrops[i].last_use < oldest) {
            oldest = ctx->dyn_backdrops[i].last_use;
            slot = i;
        }
    }
    if (slot < 0) return 0;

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
    ctx->dyn_backdrops[slot].last_use = ++ctx->dyn_clock;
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

static WGPURenderPipeline select_backdrop_pipeline(MosaicWgpuCtx *ctx, float kkind) {
    if (kkind >= 9.5f) {
        int slot = (int)roundf(kkind) - 10;
        if (slot >= 0 && slot < MOSAIC_DYN_BACKDROP_CAP &&
            ctx->dyn_backdrops[slot].occupied && ctx->dyn_backdrops[slot].pipeline) {
            ctx->dyn_backdrops[slot].last_use = ++ctx->dyn_clock;
            return ctx->dyn_backdrops[slot].pipeline;
        }
    }
    if (kkind > 2.5f) return ctx->backdrop_adjacent_pipeline;
    if (kkind > 1.5f) return ctx->backdrop_contour_pipeline;
    if (kkind > 0.5f) return ctx->backdrop_spectral_pipeline;
    return ctx->backdrop_pipeline;
}

static uint64_t monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

static uint64_t monotonic_us(void) {
    return monotonic_ns() / 1000ULL;
}

uint64_t mosaic_wgpu_now_us(void) {
    return monotonic_us();
}

void mosaic_wgpu_note_flatten(uint64_t handle, uint64_t start_us, uint64_t culled_count) {
    if (handle == 0) return;
    MosaicWgpuCtx *ctx = (MosaicWgpuCtx *)(uintptr_t)handle;
    ctx->last_flatten_us = monotonic_us() - start_us;
    ctx->last_culled_count = culled_count;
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

static int32_t encode_frame_impl(
    MosaicWgpuCtx *ctx,
    WGPUTextureView target_view,
    uint32_t phys_w,
    uint32_t phys_h,
    const MosaicFrameDesc *frame
) {
    uint64_t t_start_us = monotonic_us();
    /* Per-stage CPU time. Accumulated in ns so short batches do not round away. */
    uint64_t shapes_ns = 0, glyphs_ns = 0, backdrops_ns = 0, masks_ns = 0;
    uint64_t t_stage = monotonic_ns();
    /* 1. One-time glyph atlas and image texture uploads. */
    if (frame->glyph_upload_count > 0 && frame->glyph_uploads && frame->glyph_upload_pixels) {
        for (uint32_t i = 0; i < frame->glyph_upload_count; i++) {
            MosaicTextureUploadHeaderGpu h = frame->glyph_uploads[i];
            uint64_t end = (uint64_t)h.pixel_offset + (uint64_t)h.width * (uint64_t)h.height;
            if (end <= (uint64_t)frame->glyph_upload_pixel_len) {
                atlas_insert(ctx, h.key, h.width, h.height, frame->glyph_upload_pixels + h.pixel_offset);
            }
        }
    }
    glyphs_ns += monotonic_ns() - t_stage;
    if (frame->image_upload_count > 0 && frame->image_uploads && frame->image_upload_pixels) {
        for (uint32_t i = 0; i < frame->image_upload_count; i++) {
            MosaicTextureUploadHeaderGpu h = frame->image_uploads[i];
            uint64_t end = (uint64_t)h.pixel_offset + (uint64_t)h.width * (uint64_t)h.height * 4u;
            if (end <= (uint64_t)frame->image_upload_pixel_len) {
                image_insert(ctx, h.key, h.width, h.height, frame->image_upload_pixels + h.pixel_offset);
            }
        }
    }

    FrameUniformsGpu u = {0};
    u.scale = frame->scale > 0.0f ? frame->scale : 1.0f;
    u.viewport[0] = phys_w > 0 ? ((float)phys_w / u.scale) : (frame->logical_width > 0.0f ? frame->logical_width : 1.0f);
    u.viewport[1] = phys_h > 0 ? ((float)phys_h / u.scale) : (frame->logical_height > 0.0f ? frame->logical_height : 1.0f);
    u.region[0] = 0.0f;
    u.region[1] = 0.0f;
    u.region[2] = u.viewport[0];
    u.region[3] = u.viewport[1];
    wgpuQueueWriteBuffer(ctx->queue, ctx->uniform_buf, 0, &u, sizeof(u));

    /* 2. Upload grow-only shape, path_points, glyph, image, layer, and paint buffers. */
    t_stage = monotonic_ns();
    size_t shape_bytes = (size_t)frame->shape_count * sizeof(MosaicShapeInstanceGpu);
    ensure_buffer(ctx->device, &ctx->shape_buf, &ctx->shape_cap, shape_bytes,
                  WGPUBufferUsage_Vertex, "mosaic_shapes");
    if (frame->shape_count > 0 && frame->shapes) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->shape_buf, 0, frame->shapes, shape_bytes);
    }

    size_t pt_bytes = (size_t)frame->path_point_count * sizeof(MosaicPathPointGpu);
    int paint_changed = ensure_buffer(ctx->device, &ctx->path_points_buf, &ctx->path_points_cap,
                                      pt_bytes, WGPUBufferUsage_Storage, "mosaic_path_points");
    if (frame->path_point_count > 0 && frame->path_points) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->path_points_buf, 0, frame->path_points, pt_bytes);
    }
    shapes_ns += monotonic_ns() - t_stage;
    t_stage = monotonic_ns();

    if (frame->glyph_count > 0 && frame->glyphs) {
        if (ctx->glyph_cpu_cap < frame->glyph_count) {
            size_t next = ctx->glyph_cpu_cap > 0 ? ctx->glyph_cpu_cap : 256;
            while (next < frame->glyph_count) next *= 2;
            GlyphInstanceGpu *grown = (GlyphInstanceGpu *)realloc(
                ctx->glyph_cpu_scratch, next * sizeof(GlyphInstanceGpu));
            if (grown) {
                ctx->glyph_cpu_scratch = grown;
                ctx->glyph_cpu_cap = next;
            }
        }
        for (uint32_t i = 0; i < frame->glyph_count; i++) {
            const MosaicGlyphDrawGpu *src = &frame->glyphs[i];
            GlyphInstanceGpu *dst = &ctx->glyph_cpu_scratch[i];
            const AtlasEntry *entry = atlas_find(ctx, src->key);
            memcpy(dst->bounds, src->bounds, sizeof(dst->bounds));
            if (entry) {
                dst->uv[0] = entry->u0;
                dst->uv[1] = entry->v0;
                dst->uv[2] = entry->u1;
                dst->uv[3] = entry->v1;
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
        ensure_buffer(ctx->device, &ctx->glyph_buf, &ctx->glyph_cap, glyph_bytes,
                      WGPUBufferUsage_Vertex, "mosaic_glyphs");
        wgpuQueueWriteBuffer(ctx->queue, ctx->glyph_buf, 0, ctx->glyph_cpu_scratch, glyph_bytes);
    }
    glyphs_ns += monotonic_ns() - t_stage;

    if (frame->image_count > 0 && frame->images) {
        if (ctx->image_cpu_cap < frame->image_count) {
            size_t next = ctx->image_cpu_cap > 0 ? ctx->image_cpu_cap : 32;
            while (next < frame->image_count) next *= 2;
            GlyphInstanceGpu *grown = (GlyphInstanceGpu *)realloc(
                ctx->image_cpu_scratch, next * sizeof(GlyphInstanceGpu));
            if (grown) {
                ctx->image_cpu_scratch = grown;
                ctx->image_cpu_cap = next;
            }
        }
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
        ensure_buffer(ctx->device, &ctx->image_inst_buf, &ctx->image_inst_cap, img_bytes,
                      WGPUBufferUsage_Vertex, "mosaic_images");
        wgpuQueueWriteBuffer(ctx->queue, ctx->image_inst_buf, 0, ctx->image_cpu_scratch, img_bytes);
    }

    if (frame->layer_count > 0 && frame->layers) {
        size_t lbytes = (size_t)frame->layer_count * sizeof(MosaicLayerCompositeGpu);
        ensure_buffer(ctx->device, &ctx->layer_inst_buf, &ctx->layer_inst_cap, lbytes,
                      WGPUBufferUsage_Vertex, "mosaic_layers");
        wgpuQueueWriteBuffer(ctx->queue, ctx->layer_inst_buf, 0, frame->layers, lbytes);
    }

    t_stage = monotonic_ns();
    if (frame->mask_op_count > 0 && frame->mask_ops) {
        size_t mbytes = (size_t)frame->mask_op_count * sizeof(MaskInstGpu);
        ensure_buffer(ctx->device, &ctx->mask_inst_buf, &ctx->mask_inst_cap, mbytes,
                      WGPUBufferUsage_Vertex, "mosaic_masks");
        MaskInstGpu *tmp = (MaskInstGpu *)malloc(mbytes);
        if (tmp) {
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
            free(tmp);
        }
    }

    masks_ns += monotonic_ns() - t_stage;

    size_t layer_bytes = (size_t)frame->paint_layer_count * sizeof(MosaicPaintLayerGpu);
    paint_changed |= ensure_buffer(ctx->device, &ctx->paint_layer_buf, &ctx->paint_layer_cap,
                                   layer_bytes, WGPUBufferUsage_Storage, "mosaic_paint_layers");
    if (frame->paint_layer_count > 0 && frame->paint_layers) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->paint_layer_buf, 0, frame->paint_layers, layer_bytes);
    }

    size_t stop_bytes = (size_t)frame->paint_stop_count * sizeof(MosaicPaintStopGpu);
    paint_changed |= ensure_buffer(ctx->device, &ctx->paint_stop_buf, &ctx->paint_stop_cap,
                                   stop_bytes, WGPUBufferUsage_Storage, "mosaic_paint_stops");
    if (frame->paint_stop_count > 0 && frame->paint_stops) {
        wgpuQueueWriteBuffer(ctx->queue, ctx->paint_stop_buf, 0, frame->paint_stops, stop_bytes);
    }

    if (paint_changed || !ctx->paint_bg) {
        if (ctx->paint_bg) wgpuBindGroupRelease(ctx->paint_bg);
        WGPUBindGroupEntry paint_entries[3];
        paint_entries[0] = WGPU_BIND_GROUP_ENTRY_INIT;
        paint_entries[0].binding = 0;
        paint_entries[0].buffer = ctx->paint_layer_buf;
        paint_entries[0].size = ctx->paint_layer_cap;
        paint_entries[1] = WGPU_BIND_GROUP_ENTRY_INIT;
        paint_entries[1].binding = 1;
        paint_entries[1].buffer = ctx->paint_stop_buf;
        paint_entries[1].size = ctx->paint_stop_cap;
        paint_entries[2] = WGPU_BIND_GROUP_ENTRY_INIT;
        paint_entries[2].binding = 2;
        paint_entries[2].buffer = ctx->path_points_buf;
        paint_entries[2].size = ctx->path_points_cap;
        WGPUBindGroupDescriptor pgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        pgd.layout = ctx->paint_bgl;
        pgd.entryCount = 3;
        pgd.entries = paint_entries;
        ctx->paint_bg = wgpuDeviceCreateBindGroup(ctx->device, &pgd);
    }

    int has_backdrops = frame->backdrop_count > 0 && frame->backdrops != NULL;
    int force_offscreen = (getenv("MOSAIC_DUMP_PPM") != NULL);
    int use_offscreen = has_backdrops || force_offscreen;
    MosaicBackdropParamsGpu stack_bd[8];
    MosaicBackdropParamsGpu *patched_backdrops = NULL;
    BlurInstanceGpu stack_blur[24];
    BlurInstanceGpu *blur_insts = NULL;
    int stack_lvl[8];
    int *bd_levels = NULL;

    if (use_offscreen) {
        ensure_offscreen(ctx, phys_w, phys_h);
    }
    t_stage = monotonic_ns();
    if (has_backdrops) {

        size_t bd_bytes = (size_t)frame->backdrop_count * sizeof(MosaicBackdropParamsGpu);
        int bd_changed = ensure_buffer(ctx->device, &ctx->backdrop_buf, &ctx->backdrop_cap,
                                       bd_bytes, WGPUBufferUsage_Storage, "mosaic_backdrops");
        if (bd_changed || !ctx->backdrop_params_bg) {
            if (ctx->backdrop_params_bg) wgpuBindGroupRelease(ctx->backdrop_params_bg);
            WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
            be.binding = 0;
            be.buffer = ctx->backdrop_buf;
            be.size = ctx->backdrop_cap;
            WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
            bgd.layout = ctx->backdrop_params_bgl;
            bgd.entryCount = 1;
            bgd.entries = &be;
            ctx->backdrop_params_bg = wgpuDeviceCreateBindGroup(ctx->device, &bgd);
        }

        size_t blur_bytes = (size_t)frame->backdrop_count * 3u * sizeof(BlurInstanceGpu);
        ensure_buffer(ctx->device, &ctx->blur_inst_buf, &ctx->blur_inst_cap,
                      blur_bytes, WGPUBufferUsage_Vertex, "mosaic_blur_insts");

        patched_backdrops = (frame->backdrop_count <= 8)
            ? stack_bd : (MosaicBackdropParamsGpu *)malloc(bd_bytes);
        blur_insts = (frame->backdrop_count <= 8)
            ? stack_blur : (BlurInstanceGpu *)malloc(blur_bytes);
        bd_levels = (frame->backdrop_count <= 8)
            ? stack_lvl : (int *)malloc(frame->backdrop_count * sizeof(int));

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
            ensure_scratch_level(ctx, lvl, sw, sh);

            if (lvl >= 2) {
                uint32_t pre_red = red_u >> 1;
                uint32_t pw = phys_w / pre_red;
                uint32_t ph = phys_h / pre_red;
                if (pw < 1) pw = 1;
                if (ph < 1) ph = 1;
                ensure_scratch_level(ctx, lvl - 1, pw, ph);
            }

            bp->rotation[2] = (float)red_u;
            bd_levels[i] = lvl;

            float c = fabsf(bp->rotation[0]);
            float s = fabsf(bp->rotation[1]);
            float ex = c * bp->bounds[2] + s * bp->bounds[3];
            float ey = s * bp->bounds[2] + c * bp->bounds[3];
            float refract_pad = bp->refraction[1] * 2.0f + bp->refraction[0]
                              + bp->displacement[0] * 1.5f + bp->displacement[1] * 1.5f + 12.0f;
            float px_scale = u.scale / (float)red_u;
            float sigma_lvl = sigma_phys / (float)red_u;
            float v_halo = ceilf(3.0f * sigma_lvl) + 2.0f;

            float x0 = clampf(floorf((bp->bounds[0] - ex - refract_pad) * px_scale) - 2.0f, 0.0f, (float)sw);
            float y0 = clampf(floorf((bp->bounds[1] - ey - refract_pad) * px_scale) - 2.0f, 0.0f, (float)sh);
            float x1 = clampf(ceilf((bp->bounds[0] + ex + refract_pad) * px_scale) + 2.0f, 0.0f, (float)sw);
            float y1 = clampf(ceilf((bp->bounds[1] + ey + refract_pad) * px_scale) + 2.0f, 0.0f, (float)sh);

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

    /* Active target stack: index 0 is root (canvas_view or target_view); 1..8 are offscreen layers. */
    WGPUTexture target_tex_stack[MOSAIC_MAX_LAYERS + 1];
    WGPUTextureView target_view_stack[MOSAIC_MAX_LAYERS + 1];
    int target_cleared[MOSAIC_MAX_LAYERS + 1];
    memset(target_tex_stack, 0, sizeof(target_tex_stack));
    memset(target_cleared, 0, sizeof(target_cleared));

    int clear_root = frame->load_clear != 0;
    WGPUColor root_clear_col = {
        frame->clear_rgba[0], frame->clear_rgba[1], frame->clear_rgba[2], frame->clear_rgba[3]
    };

    if (use_offscreen) {
        target_tex_stack[0] = ctx->canvas_tex;
        target_view_stack[0] = ctx->canvas_view;
        if (!clear_root) {
            root_clear_col.r = root_clear_col.g = root_clear_col.b = root_clear_col.a = 0.0;
        }
        clear_root = 1;
    } else {
        target_view_stack[0] = target_view;
    }

    int stack_depth = 0;
    int behind_ready = 0;
    uint32_t bi = 0;
    while (bi < frame->batch_count) {
        MosaicDrawBatchGpu b = frame->batches[bi];
        uint64_t t_batch = monotonic_ns();
        if (b.kind == 0 || b.kind == 2 || b.kind == 3) {
            WGPUColor clear_v = (stack_depth == 0)
                ? root_clear_col
                : (WGPUColor){0.0, 0.0, 0.0, 0.0};
            int need_clear = !target_cleared[stack_depth] && (stack_depth > 0 || clear_root);

            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
            ca.view = target_view_stack[stack_depth];
            ca.loadOp = need_clear ? WGPULoadOp_Clear : WGPULoadOp_Load;
            ca.storeOp = WGPUStoreOp_Store;
            ca.clearValue = clear_v;
            WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
            rpd.colorAttachmentCount = 1;
            rpd.colorAttachments = &ca;
            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);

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
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->atlas_bg, 0, NULL);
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
            target_cleared[stack_depth] = 1;
        } else if (b.kind == 4) {
            /* PushLayer: redirect subsequent draws into pooled offscreen layer target. */
            if (stack_depth < MOSAIC_MAX_LAYERS) {
                ensure_layer_target(ctx, stack_depth, phys_w, phys_h);
                int next_d = stack_depth + 1;
                target_tex_stack[next_d] = ctx->layer_tex[stack_depth];
                target_view_stack[next_d] = ctx->layer_view[stack_depth];
                target_cleared[next_d] = 0;
                stack_depth = next_d;
            }
            bi++;
        } else if (b.kind == 5) {
            /* PopLayer: composite completed layer back onto parent at group opacity. */
            if (stack_depth > 0 && b.start < frame->layer_count && ctx->layer_inst_buf) {
                int layer_slot = stack_depth - 1;
                int had_content = target_cleared[stack_depth];
                stack_depth--;

                if (had_content) {
                    uint32_t m_start = frame->layers[b.start].mask_range[0];
                    uint32_t m_count = frame->layers[b.start].mask_range[1];
                    int has_multi_mask = m_count > 0 &&
                        (uint64_t)m_start + (uint64_t)m_count <= (uint64_t)frame->mask_op_count &&
                        frame->mask_ops != NULL && ctx->mask_inst_buf != NULL &&
                        ctx->masked_layer_pipeline != NULL;

                    if (has_multi_mask) {
                        ensure_mask_targets(ctx, phys_w, phys_h);
                        int init_one = (frame->mask_ops[m_start].composite == 2);
                        /* Clear mask_accum to 0 (Add/Sub) or 1 (leading Intersect). */
                        {
                            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                            ca.view = ctx->mask_accum_view;
                            ca.loadOp = WGPULoadOp_Clear;
                            ca.storeOp = WGPUStoreOp_Store;
                            ca.clearValue = init_one
                                ? (WGPUColor){1.0, 1.0, 1.0, 1.0}
                                : (WGPUColor){0.0, 0.0, 0.0, 0.0};
                            WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                            rpd.colorAttachmentCount = 1;
                            rpd.colorAttachments = &ca;
                            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                            wgpuRenderPassEncoderEnd(rp);
                            wgpuRenderPassEncoderRelease(rp);
                        }
                        for (uint32_t mi = 0; mi < m_count; mi++) {
                            const MosaicMaskOpGpu *op = &frame->mask_ops[m_start + mi];
                            /* Render single mask op into mask_tmp_view. */
                            {
                                WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                                ca.view = ctx->mask_tmp_view;
                                ca.loadOp = WGPULoadOp_Clear;
                                ca.storeOp = WGPUStoreOp_Store;
                                ca.clearValue = (WGPUColor){0.0, 0.0, 0.0, 0.0};
                                WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                                rpd.colorAttachmentCount = 1;
                                rpd.colorAttachments = &ca;
                                WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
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
                                WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                                ca.view = ctx->mask_accum_view;
                                ca.loadOp = WGPULoadOp_Load;
                                ca.storeOp = WGPUStoreOp_Store;
                                WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                                rpd.colorAttachmentCount = 1;
                                rpd.colorAttachments = &ca;
                                WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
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

                    WGPUColor clear_v = (stack_depth == 0)
                        ? root_clear_col
                        : (WGPUColor){0.0, 0.0, 0.0, 0.0};
                    int need_clear = !target_cleared[stack_depth] && (stack_depth > 0 || clear_root);

                    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                    ca.view = target_view_stack[stack_depth];
                    ca.loadOp = need_clear ? WGPULoadOp_Clear : WGPULoadOp_Load;
                    ca.storeOp = WGPUStoreOp_Store;
                    ca.clearValue = clear_v;
                    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                    rpd.colorAttachmentCount = 1;
                    rpd.colorAttachments = &ca;
                    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                    int has_analytic_mask =
                        !has_multi_mask &&
                        frame->layers[b.start].mask_params[3] > 0.5f &&
                        ctx->analytic_layer_pipeline != NULL &&
                        ctx->paint_bg != NULL;
                    if (has_multi_mask) {
                        wgpuRenderPassEncoderSetPipeline(rp, ctx->masked_layer_pipeline);
                        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->layer_bg[layer_slot], 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->mask_accum_bg, 0, NULL);
                    } else if (has_analytic_mask) {
                        wgpuRenderPassEncoderSetPipeline(rp, ctx->analytic_layer_pipeline);
                        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->layer_bg[layer_slot], 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->paint_bg, 0, NULL);
                    } else {
                        wgpuRenderPassEncoderSetPipeline(rp, ctx->layer_pipeline);
                        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                        wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->layer_bg[layer_slot], 0, NULL);
                    }
                    wgpuRenderPassEncoderSetVertexBuffer(
                        rp, 0, ctx->layer_inst_buf,
                        (uint64_t)b.start * sizeof(MosaicLayerCompositeGpu),
                        sizeof(MosaicLayerCompositeGpu)
                    );
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                    target_cleared[stack_depth] = 1;
                }
            }
            bi++;
        } else if (b.kind == 1 && has_backdrops && b.start < frame->backdrop_count) {
            if (!target_cleared[stack_depth]) {
                WGPUColor clear_v = (stack_depth == 0)
                    ? root_clear_col
                    : (WGPUColor){0.0, 0.0, 0.0, 0.0};
                WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                ca.view = target_view_stack[stack_depth];
                ca.loadOp = WGPULoadOp_Clear;
                ca.storeOp = WGPUStoreOp_Store;
                ca.clearValue = clear_v;
                WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                rpd.colorAttachmentCount = 1;
                rpd.colorAttachments = &ca;
                WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                wgpuRenderPassEncoderEnd(rp);
                wgpuRenderPassEncoderRelease(rp);
                target_cleared[stack_depth] = 1;
            }

            /* A `.Behind` run keeps its own snapshot, so `.Parent` passes between siblings
               cannot overwrite it, and later siblings never see earlier ones. */
            int behind = (b.pad & MOSAIC_BACKDROP_BEHIND) != 0;
            if (behind) ensure_behind_snapshot(ctx);
            int reuse = behind && behind_ready && (b.pad & MOSAIC_BACKDROP_REUSE) != 0;
            WGPUTexture snap_tex = behind ? ctx->behind_tex : ctx->snapshot_tex;
            WGPUBindGroup snap_bg = behind ? ctx->behind_bg : ctx->snapshot_bg;

            WGPUTexelCopyTextureInfo src_tex = {0};
            src_tex.texture = target_tex_stack[stack_depth] ? target_tex_stack[stack_depth] : ctx->canvas_tex;
            WGPUTexelCopyTextureInfo dst_tex = {0};
            dst_tex.texture = snap_tex;
            WGPUExtent3D copy_ext = { phys_w, phys_h, 1 };
            if (!reuse) {
                wgpuCommandEncoderCopyTextureToTexture(enc, &src_tex, &dst_tex, &copy_ext);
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
                    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                    ca.view = ctx->scratch_view[lvl - 1][0];
                    ca.loadOp = WGPULoadOp_Load;
                    ca.storeOp = WGPUStoreOp_Store;
                    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                    rpd.colorAttachmentCount = 1;
                    rpd.colorAttachments = &ca;
                    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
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
                    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                    ca.view = ctx->scratch_view[lvl][1];
                    ca.loadOp = WGPULoadOp_Load;
                    ca.storeOp = WGPUStoreOp_Store;
                    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                    rpd.colorAttachmentCount = 1;
                    rpd.colorAttachments = &ca;
                    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                    wgpuRenderPassEncoderSetPipeline(rp, ctx->blur_pipeline);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, h_src_bg, 0, NULL);
                    wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_h, sizeof(BlurInstanceGpu));
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                }

                {
                    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                    ca.view = ctx->scratch_view[lvl][0];
                    ca.loadOp = WGPULoadOp_Load;
                    ca.storeOp = WGPUStoreOp_Store;
                    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                    rpd.colorAttachmentCount = 1;
                    rpd.colorAttachments = &ca;
                    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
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

            WGPURenderPipeline bd_pipe = select_backdrop_pipeline(ctx, patched_backdrops[b.start].displacement[2]);
            {
                WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                ca.view = target_view_stack[stack_depth];
                ca.loadOp = WGPULoadOp_Load;
                ca.storeOp = WGPUStoreOp_Store;
                WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                rpd.colorAttachmentCount = 1;
                rpd.colorAttachments = &ca;
                WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                wgpuRenderPassEncoderSetPipeline(rp, bd_pipe);
                wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                wgpuRenderPassEncoderSetBindGroup(rp, 1, source_bg, 0, NULL);
                wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->backdrop_params_bg, 0, NULL);
                wgpuRenderPassEncoderDraw(rp, 6, 1, 0, b.start);
                wgpuRenderPassEncoderEnd(rp);
                wgpuRenderPassEncoderRelease(rp);
            }
            bi++;
        } else if (b.kind == 6 && has_backdrops) {
            /* PushForegroundBackdrop: render foreground content into a clean transparent layer. */
            if (stack_depth < MOSAIC_MAX_LAYERS) {
                ensure_layer_target(ctx, stack_depth, phys_w, phys_h);
                int next_d = stack_depth + 1;
                target_tex_stack[next_d] = ctx->layer_tex[stack_depth];
                target_view_stack[next_d] = ctx->layer_view[stack_depth];
                target_cleared[next_d] = 0;
                stack_depth = next_d;
            }
            bi++;
        } else if (b.kind == 7 && has_backdrops && b.start < frame->backdrop_count) {
            /* PopForegroundBackdrop: sample the foreground layer through the optical backdrop pipeline. */
            if (stack_depth > 0) {
                int layer_slot = stack_depth - 1;
                int had_content = target_cleared[stack_depth];
                WGPUTexture fg_tex = ctx->layer_tex[layer_slot];
                stack_depth--;
                if (had_content && fg_tex) {
                    WGPUTexelCopyTextureInfo src_tex = {0};
                    src_tex.texture = fg_tex;
                    WGPUTexelCopyTextureInfo dst_tex = {0};
                    dst_tex.texture = ctx->snapshot_tex;
                    WGPUExtent3D copy_ext = { phys_w, phys_h, 1 };
                    wgpuCommandEncoderCopyTextureToTexture(enc, &src_tex, &dst_tex, &copy_ext);

                    int lvl = bd_levels[b.start];
                    WGPUBindGroup source_bg = ctx->snapshot_bg;
                    if (lvl >= 0) {
                        uint64_t off_ds = (uint64_t)(b.start * 3u) * sizeof(BlurInstanceGpu);
                        uint64_t off_h = (uint64_t)(b.start * 3u + 1u) * sizeof(BlurInstanceGpu);
                        uint64_t off_v = (uint64_t)(b.start * 3u + 2u) * sizeof(BlurInstanceGpu);
                        WGPUBindGroup h_src_bg = ctx->snapshot_bg;
                        if (lvl >= 2 && ctx->downsample_pipeline) {
                            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                            ca.view = ctx->scratch_view[lvl - 1][0];
                            ca.loadOp = WGPULoadOp_Clear;
                            ca.storeOp = WGPUStoreOp_Store;
                            ca.clearValue = (WGPUColor){0.0, 0.0, 0.0, 0.0};
                            WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                            rpd.colorAttachmentCount = 1;
                            rpd.colorAttachments = &ca;
                            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                            wgpuRenderPassEncoderSetPipeline(rp, ctx->downsample_pipeline);
                            wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                            wgpuRenderPassEncoderSetBindGroup(rp, 1, ctx->snapshot_bg, 0, NULL);
                            wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_ds, sizeof(BlurInstanceGpu));
                            wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                            wgpuRenderPassEncoderEnd(rp);
                            wgpuRenderPassEncoderRelease(rp);
                            h_src_bg = ctx->scratch_bg[lvl - 1][0];
                        }
                        {
                            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                            ca.view = ctx->scratch_view[lvl][1];
                            ca.loadOp = WGPULoadOp_Clear;
                            ca.storeOp = WGPUStoreOp_Store;
                            ca.clearValue = (WGPUColor){0.0, 0.0, 0.0, 0.0};
                            WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                            rpd.colorAttachmentCount = 1;
                            rpd.colorAttachments = &ca;
                            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                            wgpuRenderPassEncoderSetPipeline(rp, ctx->blur_pipeline);
                            wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                            wgpuRenderPassEncoderSetBindGroup(rp, 1, h_src_bg, 0, NULL);
                            wgpuRenderPassEncoderSetVertexBuffer(rp, 0, ctx->blur_inst_buf, off_h, sizeof(BlurInstanceGpu));
                            wgpuRenderPassEncoderDraw(rp, 6, 1, 0, 0);
                            wgpuRenderPassEncoderEnd(rp);
                            wgpuRenderPassEncoderRelease(rp);
                        }
                        {
                            WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                            ca.view = ctx->scratch_view[lvl][0];
                            ca.loadOp = WGPULoadOp_Clear;
                            ca.storeOp = WGPUStoreOp_Store;
                            ca.clearValue = (WGPUColor){0.0, 0.0, 0.0, 0.0};
                            WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                            rpd.colorAttachmentCount = 1;
                            rpd.colorAttachments = &ca;
                            WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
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

                    WGPURenderPipeline bd_pipe = select_backdrop_pipeline(ctx, patched_backdrops[b.start].displacement[2]);

                    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
                    ca.view = target_view_stack[stack_depth];
                    ca.loadOp = WGPULoadOp_Load;
                    ca.storeOp = WGPUStoreOp_Store;
                    WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
                    rpd.colorAttachmentCount = 1;
                    rpd.colorAttachments = &ca;
                    WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
                    wgpuRenderPassEncoderSetPipeline(rp, bd_pipe);
                    wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->uniform_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 1, source_bg, 0, NULL);
                    wgpuRenderPassEncoderSetBindGroup(rp, 2, ctx->backdrop_params_bg, 0, NULL);
                    wgpuRenderPassEncoderDraw(rp, 6, 1, 0, b.start);
                    wgpuRenderPassEncoderEnd(rp);
                    wgpuRenderPassEncoderRelease(rp);
                }
            }
            bi++;
        } else {
            bi++;
        }
        if (b.kind == 1 || b.kind == 6 || b.kind == 7) backdrops_ns += monotonic_ns() - t_batch;
        else if (b.kind == 4 || b.kind == 5) masks_ns += monotonic_ns() - t_batch;
    }

    if (!target_cleared[0]) {
        WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
        ca.view = target_view_stack[0];
        ca.loadOp = clear_root ? WGPULoadOp_Clear : WGPULoadOp_Load;
        ca.storeOp = WGPUStoreOp_Store;
        ca.clearValue = root_clear_col;
        WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
        rpd.colorAttachmentCount = 1;
        rpd.colorAttachments = &ca;
        WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
        wgpuRenderPassEncoderEnd(rp);
        wgpuRenderPassEncoderRelease(rp);
    }

    if (use_offscreen) {
        WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
        ca.view = target_view;
        ca.loadOp = frame->load_clear ? WGPULoadOp_Clear : WGPULoadOp_Load;
        ca.storeOp = WGPUStoreOp_Store;
        ca.clearValue = root_clear_col;
        WGPURenderPassDescriptor rpd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
        rpd.colorAttachmentCount = 1;
        rpd.colorAttachments = &ca;
        WGPURenderPassEncoder rp = wgpuCommandEncoderBeginRenderPass(enc, &rpd);
        wgpuRenderPassEncoderSetPipeline(
            rp, frame->load_clear ? ctx->blit_clear_pipeline : ctx->blit_blend_pipeline);
        wgpuRenderPassEncoderSetBindGroup(rp, 0, ctx->canvas_bg, 0, NULL);
        wgpuRenderPassEncoderDraw(rp, 3, 1, 0, 0);
        wgpuRenderPassEncoderEnd(rp);
        wgpuRenderPassEncoderRelease(rp);
    }

    WGPUCommandBufferDescriptor cbd = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
    WGPUCommandBuffer cmd = wgpuCommandEncoderFinish(enc, &cbd);
    wgpuQueueSubmit(ctx->queue, 1, &cmd);

    wgpuCommandBufferRelease(cmd);
    wgpuCommandEncoderRelease(enc);

    if (frame->backdrop_count > 8) {
        free(patched_backdrops);
        free(blur_insts);
        free(bd_levels);
    }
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

static void maybe_dump_ppm(MosaicWgpuCtx *ctx, WGPUTexture src, uint32_t w, uint32_t h) {
    static int dumped = 0;
    const char *path = getenv("MOSAIC_DUMP_PPM");
    if (!path || !path[0] || dumped || !src || w == 0 || h == 0) return;
    static int frames_seen = 0;
    frames_seen++;
    if (frames_seen < 5) return;
    dumped = 1;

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

    WGPUSurfaceTexture st = {0};
    wgpuSurfaceGetCurrentTexture(ctx->surface, &st);
    if (st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal &&
        st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        if (st.texture) wgpuTextureRelease(st.texture);
        configure_surface(ctx);
        wgpuSurfaceGetCurrentTexture(ctx->surface, &st);
        if (st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal &&
            st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
            if (st.texture) wgpuTextureRelease(st.texture);
            return 0;
        }
    }

    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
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

    int32_t ok = encode_frame_impl(ctx, view, ctx->phys_width, ctx->phys_height, &frame);
    if (ctx->canvas_tex) {
        maybe_dump_ppm(ctx, ctx->canvas_tex, ctx->offscreen_w, ctx->offscreen_h);
    }
    wgpuTextureViewRelease(view);
    wgpuSurfacePresent(ctx->surface);
    wgpuTextureRelease(st.texture);

    if (st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
        configure_surface(ctx);
    }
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
    if (handle == 0 || target_view_ptr == 0) return 0;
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

    return encode_frame_impl(
        ctx,
        (WGPUTextureView)(uintptr_t)target_view_ptr,
        phys_width > 0 ? phys_width : 1,
        phys_height > 0 ? phys_height : 1,
        &frame
    );
}
