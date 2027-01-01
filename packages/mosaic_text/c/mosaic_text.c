#include "text_internal.h"
#include "fallback_font.h"
#include <freetype/ftmm.h>
#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

/* Zero is the failure sentinel in the 10-bit face field. */
#define MAX_FACE_ID 1023u

/* Each cached weight owns its own FT_Face, so old glyph keys and later
 * rasterization requests keep referring to the original design coordinates. */
static int set_weight(FT_Library ft, FT_Face face, hb_font_t *hb_font, uint32_t weight) {
    FT_MM_Var *mm = NULL;
    if (!FT_HAS_MULTIPLE_MASTERS(face) || FT_Get_MM_Var(face, &mm) || !mm) return 0;
    int applied = 0;
    FT_Fixed *coords = calloc(mm->num_axis, sizeof(*coords));
    if (coords) {
        if (FT_Get_Var_Design_Coordinates(face, mm->num_axis, coords)) {
            for (FT_UInt i = 0; i < mm->num_axis; ++i) coords[i] = mm->axis[i].def;
        }
        for (FT_UInt i = 0; i < mm->num_axis; ++i) {
            const FT_Var_Axis *axis = &mm->axis[i];
            if (axis->tag != FT_MAKE_TAG('w', 'g', 'h', 't')) continue;
            FT_Fixed value = (FT_Fixed)(weight < 100 ? 100 : weight > 900 ? 900 : weight) * 65536L;
            if (value < axis->minimum) value = axis->minimum;
            if (value > axis->maximum) value = axis->maximum;
            coords[i] = value;
            if (!FT_Set_Var_Design_Coordinates(face, mm->num_axis, coords)) {
                hb_ft_font_changed(hb_font);
                applied = 1;
            }
            break;
        }
        free(coords);
    }
    FT_Done_MM_Var(ft, mm);
    return applied;
}

static uint32_t quantize(uint32_t weight) {
    return weight > 1000 ? 1000 : ((weight + 5) / 10) * 10;
}

static uint64_t create_context(int system_fonts) {
    MosaicTextCtx *ctx = calloc(1, sizeof(*ctx));
    if (!ctx || FT_Init_FreeType(&ctx->ft)) {
        free(ctx);
        return 0;
    }
    ctx->system_fonts = system_fonts;
#ifdef MOSAIC_USE_FONTCONFIG
    if (system_fonts) ctx->fc = FcInitLoadConfigAndFonts();
#endif
    ctx->buffer = hb_buffer_create();
    return (uintptr_t)ctx;
}

uint64_t mosaic_text_create(void) { return create_context(1); }
uint64_t mosaic_text_create_embedded(void) { return create_context(0); }

void mosaic_text_destroy(uint64_t handle) {
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    if (!ctx) return;
    for (uint32_t i = 0; i < ctx->request_count; ++i) free(ctx->requests[i].family);
    free(ctx->requests);
    // Variable instances borrow the embedded bytes until their FT_Face is gone.
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
#ifdef MOSAIC_USE_FONTCONFIG
        if (f->fallbacks) FcFontSetDestroy(f->fallbacks);
#elif defined(MOSAIC_USE_CORETEXT)
        if (f->cascade_base) CFRelease(f->cascade_base);
#ifdef MOSAIC_IOS_FONTS
        if (f->native) CFRelease(f->native);
        if (f->sized) CFRelease(f->sized);
#endif
#endif
        hb_font_destroy(f->hb);
        if (f->ft) FT_Done_Face(f->ft);
    }
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
        free(f->bytes);
        free(f->family);
        free(f->path);
        free(f);
    }
    free(ctx->faces);
    hb_buffer_destroy(ctx->buffer);
#ifdef MOSAIC_USE_FONTCONFIG
    if (ctx->fc) FcConfigDestroy(ctx->fc);
#endif
    FT_Done_FreeType(ctx->ft);
    free(ctx);
}

static Face *add_face(MosaicTextCtx *ctx, FT_Face ft, const char *family, const char *path,
                      int index, uint32_t weight, uint32_t italic) {
    if (ctx->count == MAX_FACE_ID) goto fail;
    if (ctx->count == ctx->capacity) {
        uint32_t cap = ctx->capacity ? ctx->capacity * 2 : 8;
        Face **faces = realloc(ctx->faces, cap * sizeof(*faces));
        if (!faces) goto fail;
        ctx->faces = faces;
        ctx->capacity = cap;
    }
    Face *f = calloc(1, sizeof(*f));
    if (!f) goto fail;
    f->family = strdup(family);
    if (path) f->path = strdup(path);
    if (!f->family || (path && !f->path)) {
        free(f->family);
        free(f->path);
        free(f);
        goto fail;
    }
    f->index = index;
    f->ft = ft;
    f->weight = weight;
    f->italic = italic;
    if (ft) {
        f->hb = hb_ft_font_create_referenced(ft);
        hb_ft_font_set_load_flags(f->hb, FT_LOAD_TARGET_LIGHT);
        f->variable = set_weight(ctx->ft, ft, f->hb, weight);
    }
    f->id = ctx->count + 1;
    ctx->faces[ctx->count++] = f;
    return f;
fail:
    if (ft) FT_Done_Face(ft);
    return NULL;
}

// One face per file, collection index and variable-font instance.
Face *mosaic_text_file_face(MosaicTextCtx *ctx, const char *path, int index, const char *family,
                            uint32_t weight, uint32_t italic) {
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
        if (f->path && f->index == index && f->italic == italic &&
            (!f->variable || f->weight == weight) && !strcmp(path, f->path)) return f;
    }
    FT_Face ft;
    if (FT_New_Face(ctx->ft, path, index, &ft)) return NULL;
    return add_face(ctx, ft, family, path, index, weight, italic);
}

uint32_t mosaic_text_load_font_bytes(uint64_t handle, const char *family, uint32_t weight,
                                     uint32_t italic, const uint8_t *bytes, uint32_t len) {
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    if (!ctx || !bytes || !len) return 0;
    uint8_t *copy = malloc(len);
    if (!copy) return 0;
    memcpy(copy, bytes, len);
    FT_Face ft;
    Face *f = NULL;
    if (!FT_New_Memory_Face(ctx->ft, copy, len, 0, &ft))
        f = add_face(ctx, ft, family && *family ? family : "custom", NULL, 0, quantize(weight), !!italic);
    if (!f) {
        free(copy);
        return 0;
    }
    f->bytes = copy;
    f->byte_len = len;
    return f->id;
}

// The bytes are static. Only the FreeType/HarfBuzz objects belong to the context.
// Load lazily so applications can still use the entire face table for registered fonts.
static Face *embedded_face(MosaicTextCtx *ctx) {
    if (!ctx->embedded) {
        FT_Face ft;
        if (FT_New_Memory_Face(ctx->ft, fallback_font, sizeof(fallback_font), 0, &ft)) return NULL;
        ctx->embedded = add_face(ctx, ft, "sans-serif", NULL, 0, 400, 0);
    }
    return ctx->embedded;
}

uint32_t mosaic_text_resolve_font(uint64_t handle, const char *family, uint32_t weight) {
    return mosaic_text_resolve_font_ex(handle, family, weight, 0);
}

uint32_t mosaic_text_resolve_font_ex(uint64_t handle, const char *family, uint32_t weight, uint32_t italic) {
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    if (!ctx) return 0;
    if (!family || !*family) family = "sans-serif";
    weight = quantize(weight);
    italic = !!italic;
    Face *source = NULL;
    uint32_t closest = 0;
    int distance = INT_MAX;
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
        if (!f->ft || f->path || f == ctx->embedded || strcmp(f->family, family)) continue;
        int d = abs((int)weight - (int)f->weight) + (italic != f->italic ? 1001 : 0);
        if (!d) return f->id;
        if (d < distance) { closest = f->id; distance = d; }
        if (f->bytes && f->variable && f->italic == italic) source = f;
    }
    if (source) {
        FT_Face ft;
        if (!FT_New_Memory_Face(ctx->ft, source->bytes, source->byte_len, 0, &ft)) {
            Face *f = add_face(ctx, ft, family, NULL, 0, weight, italic);
            if (f) return f->id;
        }
        return ctx->count == MAX_FACE_ID ? 0 : closest;
    }
    if (closest) return closest;
    for (uint32_t i = 0; i < ctx->request_count; ++i) {
        Request *r = &ctx->requests[i];
        if (strcmp(r->family, family)) continue;
        int d = abs((int)weight - (int)r->weight) + (italic != r->italic ? 1001 : 0);
        if (!d) return r->id;
        if (d < distance) { closest = r->id; distance = d; }
    }
    Face *f = ctx->system_fonts ? mosaic_text_system_face(ctx, family, weight, italic) : NULL;
    if (!f && ctx->count == MAX_FACE_ID) return 0;
    if (!f && closest) return closest;
    if (!f && ctx->system_fonts && strcmp(family, "sans-serif"))
        f = mosaic_text_system_face(ctx, "sans-serif", weight, italic);
    if (!f) f = embedded_face(ctx);
    if (!f) return 0;
    if (ctx->request_count == ctx->request_capacity) {
        uint32_t cap = ctx->request_capacity ? ctx->request_capacity * 2 : 16;
        Request *requests = realloc(ctx->requests, cap * sizeof(*requests));
        if (!requests) return f->id;
        ctx->requests = requests;
        ctx->request_capacity = cap;
    }
    char *name = strdup(family);
    if (name) ctx->requests[ctx->request_count++] = (Request){name, weight, italic, f->id};
    return f->id;
}

Face *mosaic_text_cluster_face(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
#ifdef MOSAIC_IOS_FONTS
    if (primary->native && mosaic_text_native_covers(primary->hb, chars, count)) return primary;
#endif
    if (primary->ft && mosaic_text_covers(primary->ft, chars, count)) return primary;
    if (ctx->system_fonts) {
        Face *f = mosaic_text_system_fallback(ctx, primary, chars, count);
        if (f) return f;
    }
    Face *f = embedded_face(ctx);
    return f && mosaic_text_covers(f->ft, chars, count) ? f : primary;
}

#ifdef MOSAIC_IOS_FONTS
Face *mosaic_text_native_fallback(MosaicTextCtx *ctx, CTFontRef font, const uint32_t *chars, uint32_t count) {
    for (uint32_t i = 0; i < ctx->count; i++) {
        Face *f = ctx->faces[i];
        if (f->native && CFEqual(f->native, font))
            return mosaic_text_native_covers(f->hb, chars, count) ? f : NULL;
    }
    hb_font_t *hb = hb_coretext_font_create(font);
    if (!mosaic_text_native_covers(hb, chars, count)) {
        hb_font_destroy(hb);
        return NULL;
    }
    Face *f = add_face(ctx, NULL, "", NULL, 0, 0, 0);
    if (!f) {
        hb_font_destroy(hb);
        return NULL;
    }
    f->native = CFRetain(font);
    f->hb = hb;
    return f;
}
#endif

// All internal sizes are physical pixels in 26.6 fixed point.
int mosaic_text_set_size(Face *f, uint32_t px) {
    if (f->px == px) return 1;
#ifdef MOSAIC_IOS_FONTS
    if (f->native) {
        CTFontRef sized = CTFontCreateCopyWithAttributes(f->native, px / 64., NULL, NULL);
        if (!sized) return 0;
        if (f->sized) CFRelease(f->sized);
        f->sized = sized;
        hb_font_set_scale(f->hb, px, px);
        f->px = px;
        return 1;
    }
#endif
    if (FT_IS_SCALABLE(f->ft)) {
        if (FT_Set_Char_Size(f->ft, 0, px, 72, 72)) return 0;
    } else {
        // Bitmap-only faces (including colour emoji) have discrete strikes.
        // Store the selected ppem in the key so a later miss uses that strike.
        int best = -1;
        long distance = LONG_MAX;
        for (int i = 0; i < f->ft->num_fixed_sizes; ++i) {
            FT_Pos size = f->ft->available_sizes[i].y_ppem;
            if (size <= 0 || size > 256 * 64) continue;
            long d = labs(size - (long)px);
            if (d < distance) { best = i; distance = d; }
        }
        if (best < 0) return 0;
        px = f->ft->available_sizes[best].y_ppem;
        if (f->px == px) return 1;
        if (FT_Select_Size(f->ft, best)) return 0;
    }
    hb_ft_font_changed(f->hb);
    f->px = px;
    return 1;
}

FT_GlyphSlot mosaic_text_load_glyph(Face *face, uint32_t glyph, uint32_t sub_x) {
    if (!face->ft) return NULL;
    FT_Vector delta = { (FT_Pos)(sub_x * 16), 0 };
    FT_Set_Transform(face->ft, NULL, &delta);
    int rc = FT_Load_Glyph(face->ft, glyph, FT_LOAD_RENDER | FT_LOAD_TARGET_LIGHT | FT_LOAD_COLOR);
    FT_Set_Transform(face->ft, NULL, NULL);
    return rc ? NULL : face->ft->glyph;
}

GlyphBounds mosaic_text_glyph_bounds(Face *face, uint32_t glyph, uint32_t sub_x) {
#ifdef MOSAIC_IOS_FONTS
    if (face->sized) {
        CGGlyph id = glyph;
        CGRect box = CTFontGetBoundingRectsForGlyphs(face->sized, kCTFontOrientationHorizontal, &id, NULL, 1);
        if (CGRectIsEmpty(box)) return (GlyphBounds){0};
        box.origin.x += sub_x * .25;
        box = CGRectIntegral(box);
        if (box.size.width > 2048 || box.size.height > 2048) return (GlyphBounds){0};
        return (GlyphBounds){box.origin.x, CGRectGetMaxY(box), box.size.width, box.size.height};
    }
#endif
    FT_GlyphSlot slot = mosaic_text_load_glyph(face, glyph, sub_x);
    if (!slot) return (GlyphBounds){0};
    return (GlyphBounds){slot->bitmap_left, slot->bitmap_top, slot->bitmap.width, slot->bitmap.rows};
}

uint32_t mosaic_text_unpack_bitmap(uint32_t mode, uint32_t w, uint32_t h, int pitch,
                                   const uint8_t *buffer, uint64_t len, uint8_t *buf, uint32_t cap) {
    size_t stride = pitch < 0 ? -(int64_t)pitch : pitch;
    size_t needed;
    switch (mode) {
    case FT_PIXEL_MODE_GRAY: needed = w; break;
    case FT_PIXEL_MODE_MONO: needed = ((size_t)w + 7) / 8; break;
    case FT_PIXEL_MODE_BGRA: needed = (size_t)w * 4; break;
    default: return 0;
    }
    if (!buffer || !w || !h || stride < needed || w > UINT32_MAX / h) return 0;
    if ((uint64_t)(h - 1) * stride + needed > len) return 0;
    if (!buf) return 1;
    if (cap < w * h) return 0;
    const uint8_t *src = buffer + (pitch < 0 ? (h - 1) * stride : 0);
    for (uint32_t row = 0; row < h; ++row) {
        if (row) src += pitch;
        if (mode == FT_PIXEL_MODE_GRAY) memcpy(buf, src, w);
        else if (mode == FT_PIXEL_MODE_MONO) {
            for (size_t x = 0; x < w; ++x) buf[x] = src[x / 8] & (0x80 >> (x % 8)) ? 255 : 0;
        } else {
            for (size_t x = 0; x < w; ++x) buf[x] = src[x * 4 + 3];
        }
        buf += w;
    }
    return 1;
}

void mosaic_text_rasterize_key(uint64_t handle, uint64_t key, uint8_t *buf, uint32_t cap,
                               MosaicGlyphBitmapInfo *out) {
    if (!out) return;
    *out = (MosaicGlyphBitmapInfo){0};
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    uint32_t id = key >> 54, px = (key >> 32) & 0xfffff;
    if (!ctx || !id || id > ctx->count || !px || px > 256 * 64) return;
    Face *f = ctx->faces[id - 1];
    if (!mosaic_text_set_size(f, px)) return;
    uint32_t sub = (key >> 52) & 3;
    GlyphBounds box = mosaic_text_glyph_bounds(f, (uint32_t)key, sub);
    if (!box.width || !box.height) return;
#ifdef MOSAIC_IOS_FONTS
    if (f->sized) {
        *out = (MosaicGlyphBitmapInfo){box.width, box.height, box.width * box.height, 0};
        if (!buf || cap < out->byte_len) return;
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        CGContextRef cg = CGBitmapContextCreate(NULL, box.width, box.height, 8, box.width * 4, rgb,
                                               kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(rgb);
        if (!cg) return;
        CGContextSetRGBFillColor(cg, 1, 1, 1, 1);
        CGPoint origin = {sub * .25 - box.left, (double)box.height - box.top};
        CGGlyph id = key;
        CTFontDrawGlyphs(f->sized, &id, &origin, 1, cg);
        // Keep interior detail from color glyphs in the single-channel tint atlas.
        const uint8_t *p = CGBitmapContextGetData(cg);
        for (uint32_t i = 0; i < out->byte_len; ++i, p += 4)
            buf[i] = (p[0] * 3 + p[1] * 6 + p[2] + p[3] * 2) / 12;
        CGContextRelease(cg);
        out->ok = 1;
        return;
    }
#endif
    FT_Bitmap *bm = &f->ft->glyph->bitmap;
    uint64_t len = bm->rows * (uint64_t)llabs(bm->pitch);
    if (!mosaic_text_unpack_bitmap(bm->pixel_mode, bm->width, bm->rows, bm->pitch, bm->buffer, len, NULL, 0)) return;
    out->width = bm->width;
    out->height = bm->rows;
    out->byte_len = bm->width * bm->rows;
    if (buf && cap >= out->byte_len)
        out->ok = mosaic_text_unpack_bitmap(bm->pixel_mode, bm->width, bm->rows, bm->pitch, bm->buffer, len, buf, cap);
}

void mosaic_text_rasterize(uint64_t handle, uint32_t font_id, uint32_t glyph_id, uint32_t px_size,
                           uint8_t *buf, uint32_t cap, MosaicGlyphBitmapInfo *out) {
    uint32_t px = px_size & 0xffff;
    uint32_t sub = (px_size >> 16) & 3;
    uint64_t key = ((uint64_t)font_id << 54) | ((uint64_t)sub << 52) |
                   ((uint64_t)(px > 256 ? 256 : px) << 38) | glyph_id;
    mosaic_text_rasterize_key(handle, font_id > MAX_FACE_ID ? 0 : key, buf, cap, out);
}

/* Integrate A8 over the destination pixel footprint. Point sampling a
 * downsized hollow glyph can miss the entire outline. */
static uint32_t mask_coverage(const uint8_t *bitmap, MosaicGlyphBitmapInfo bm,
                              uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    if (w == bm.width && h == bm.height) return bitmap[y * w + x];
    double x0 = (double)x * bm.width / w, x1 = (double)(x + 1) * bm.width / w;
    double y0 = (double)y * bm.height / h, y1 = (double)(y + 1) * bm.height / h;
    double sum = 0;
    for (uint32_t sy = (uint32_t)y0; sy < y1; ++sy) {
        double dy = fmin(y1, sy + 1.0) - fmax(y0, sy);
        for (uint32_t sx = (uint32_t)x0; sx < x1; ++sx) {
            double dx = fmin(x1, sx + 1.0) - fmax(x0, sx);
            sum += dx * dy * bitmap[sy * bm.width + sx];
        }
    }
    return (uint32_t)round(sum / ((x1 - x0) * (y1 - y0)));
}

void mosaic_text_raster_mask(uint64_t handle, const MosaicShapedGlyph *glyphs, uint32_t count,
                             uint32_t width, uint32_t height, uint8_t *alpha, uint32_t ink[4]) {
    if (!handle || !count || !glyphs || !alpha || !ink || !width || !height ||
        width > 16384 || height > 16384 || width * height > 16777216) return;
    double left = glyphs[0].x, top = glyphs[0].y, right = left, bottom = top;
    for (uint32_t i = 0; i < count; ++i) {
        const MosaicShapedGlyph *g = &glyphs[i];
        if (!isfinite(g->x) || !isfinite(g->y) || !isfinite(g->width) || !isfinite(g->height) ||
            g->width <= 0 || g->height <= 0) return;
        left = fmin(left, g->x);
        top = fmin(top, g->y);
        right = fmax(right, (double)g->x + g->width);
        bottom = fmax(bottom, (double)g->y + g->height);
    }
    if (right <= left || bottom <= top) return;
    double fit = fmin(1, fmin(width / (right - left), height / (bottom - top)));
    double ox = floor((width - (right - left) * fit) * .5 + .5);
    double oy = floor((height - (bottom - top) * fit) * .5 + .5);
    uint32_t x0 = width, y0 = height, x1 = 0, y1 = 0;
    uint8_t *bitmap = NULL;
    uint32_t capacity = 0;
    for (uint32_t i = 0; i < count; ++i) {
        const MosaicShapedGlyph *g = &glyphs[i];
        MosaicGlyphBitmapInfo bm;
        mosaic_text_rasterize_key(handle, g->key, bitmap, capacity, &bm);
        if (bm.byte_len > capacity) {
            uint8_t *grown = realloc(bitmap, bm.byte_len);
            if (!grown) {
                free(bitmap);
                memset(alpha, 0, width * height);
                return;
            }
            bitmap = grown;
            capacity = bm.byte_len;
            mosaic_text_rasterize_key(handle, g->key, bitmap, capacity, &bm);
        }
        if (!bm.ok) continue;
        // The selected bitmap strike may differ from the requested logical size.
        uint32_t dx = (uint32_t)fmin(width - 1, round(ox + (g->x - left) * fit));
        uint32_t dy = (uint32_t)fmin(height - 1, round(oy + (g->y - top) * fit));
        uint32_t w = (uint32_t)fmax(1, round(g->width * fit));
        uint32_t h = (uint32_t)fmax(1, round(g->height * fit));
        for (uint32_t y = 0; y < h && dy + y < height; ++y) {
            for (uint32_t x = 0; x < w && dx + x < width; ++x) {
                uint32_t a = mask_coverage(bitmap, bm, x, y, w, h);
                if (!a) continue;
                uint8_t *out = &alpha[(dy + y) * width + dx + x];
                *out = a + ((255 - a) * *out + 127) / 255;
                if (dx + x < x0) x0 = dx + x;
                if (dy + y < y0) y0 = dy + y;
                if (dx + x >= x1) x1 = dx + x + 1;
                if (dy + y >= y1) y1 = dy + y + 1;
            }
        }
    }
    free(bitmap);
    if (x1) {
        ink[0] = x0; ink[1] = y0;
        ink[2] = x1 - x0; ink[3] = y1 - y0;
    }
}
