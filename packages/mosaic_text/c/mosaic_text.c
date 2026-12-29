#include "text_internal.h"
#include <freetype/ftmm.h>
#include <limits.h>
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

uint64_t mosaic_text_create(void) {
    MosaicTextCtx *ctx = calloc(1, sizeof(*ctx));
    if (!ctx || FT_Init_FreeType(&ctx->ft)) {
        free(ctx);
        return 0;
    }
    ctx->fc = FcInitLoadConfigAndFonts();
    ctx->buffer = hb_buffer_create();
    return (uintptr_t)ctx;
}

void mosaic_text_destroy(uint64_t handle) {
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    if (!ctx) return;
    for (uint32_t i = 0; i < ctx->request_count; ++i) free(ctx->requests[i].family);
    free(ctx->requests);
    // Variable instances borrow the embedded bytes until their FT_Face is gone.
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
        if (f->fallbacks) FcFontSetDestroy(f->fallbacks);
        hb_font_destroy(f->hb);
        FT_Done_Face(f->ft);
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
    if (ctx->fc) FcConfigDestroy(ctx->fc);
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
    f->hb = hb_ft_font_create_referenced(ft);
    hb_ft_font_set_load_flags(f->hb, FT_LOAD_TARGET_LIGHT);
    f->weight = weight;
    f->italic = italic;
    f->variable = set_weight(ctx->ft, ft, f->hb, weight);
    f->id = ctx->count + 1;
    ctx->faces[ctx->count++] = f;
    return f;
fail:
    FT_Done_Face(ft);
    return NULL;
}

static FcPattern *font_query(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic) {
    if (!ctx->fc) return NULL;
    FcPattern *p = FcPatternCreate();
    if (!p) return NULL;
    FcPatternAddString(p, FC_FAMILY, (const FcChar8 *)family);
    FcPatternAddInteger(p, FC_WEIGHT, FcWeightFromOpenType(weight));
    FcPatternAddInteger(p, FC_SLANT, italic ? FC_SLANT_ITALIC : FC_SLANT_ROMAN);
    FcConfigSubstitute(ctx->fc, p, FcMatchPattern);
    FcDefaultSubstitute(p);
    return p;
}

// FC_FILE and FC_INDEX belong to the pattern. Copy the path only on insertion.
static Face *system_face(MosaicTextCtx *ctx, FcPattern *p, const char *family,
                         uint32_t weight, uint32_t italic) {
    FcChar8 *file;
    int index = 0;
    if (FcPatternGetString(p, FC_FILE, 0, &file) != FcResultMatch) return NULL;
    FcPatternGetInteger(p, FC_INDEX, 0, &index);
    const char *path = (const char *)file;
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
        if (f->path || strcmp(f->family, family)) continue;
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
    Face *f = NULL;
    FcPattern *query = font_query(ctx, family, weight, italic);
    if (query) {
        FcResult result;
        FcPattern *match = FcFontMatch(ctx->fc, query, &result);
        if (match) {
            f = system_face(ctx, match, family, weight, italic);
            FcPatternDestroy(match);
        }
        FcPatternDestroy(query);
    }
    if (!f) {
        if (ctx->count == MAX_FACE_ID) return 0;
        if (closest || !strcmp(family, "sans-serif")) return closest;
        return mosaic_text_resolve_font(handle, "sans-serif", 400);
    }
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

static int covers(FT_Face ft, const FcCharSet *set, const uint32_t *chars, uint32_t count) {
    for (uint32_t i = 0; i < count; ++i) {
        uint32_t c = chars[i];
        if (c == 0x200c || c == 0x200d || (c >= 0xfe00 && c <= 0xfe0f) ||
            (c >= 0xe0100 && c <= 0xe01ef)) continue;
        if (set ? !FcCharSetHasChar(set, c) : !FT_Get_Char_Index(ft, c)) return 0;
    }
    return 1;
}

Face *mosaic_text_cluster_face(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
    if (covers(primary->ft, NULL, chars, count)) return primary;
    if (!primary->fallbacks) {
        FcPattern *query = font_query(ctx, primary->family, primary->weight, primary->italic);
        if (!query) return primary;
        FcResult result;
        // Trimming can discard the only font covering a whole grapheme.
        primary->fallbacks = FcFontSort(ctx->fc, query, FcFalse, NULL, &result);
        FcPatternDestroy(query);
    }
    FcFontSet *set = primary->fallbacks;
    for (int i = 0; set && i < set->nfont; ++i) {
        FcPattern *p = set->fonts[i];
        FcCharSet *charset; // Borrowed from the font set, never destroyed individually.
        if (FcPatternGetCharSet(p, FC_CHARSET, 0, &charset) != FcResultMatch ||
            !covers(NULL, charset, chars, count)) continue;
        Face *f = system_face(ctx, p, primary->family, primary->weight, primary->italic);
        if (f && covers(f->ft, NULL, chars, count)) return f;
    }
    return primary;
}

// All internal sizes are physical pixels in 26.6 fixed point.
int mosaic_text_set_size(Face *f, uint32_t px) {
    if (f->px == px) return 1;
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
    FT_Vector delta = { (FT_Pos)(sub_x * 16), 0 };
    FT_Set_Transform(face->ft, NULL, &delta);
    int rc = FT_Load_Glyph(face->ft, glyph, FT_LOAD_RENDER | FT_LOAD_TARGET_LIGHT | FT_LOAD_COLOR);
    FT_Set_Transform(face->ft, NULL, NULL);
    return rc ? NULL : face->ft->glyph;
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
    FT_GlyphSlot slot = mosaic_text_load_glyph(f, (uint32_t)key, (key >> 52) & 3);
    if (!slot) return;
    FT_Bitmap *bm = &slot->bitmap;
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
