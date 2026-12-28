#include "mosaic_text.h"

#include <ft2build.h>
#include FT_FREETYPE_H
#include <harfbuzz/hb.h>
#include <harfbuzz/hb-ft.h>
#include <fontconfig/fontconfig.h>

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define MOSAIC_MAX_FONTS 64
#define MOSAIC_MAX_FALLBACKS 8

typedef struct CachedFont {
    char family[128];
    uint32_t weight;
    FT_Face ft_face;
    hb_font_t *hb_font;
    uint32_t current_px_size;
    uint32_t fallbacks[MOSAIC_MAX_FALLBACKS];
    uint32_t fallback_count;
} CachedFont;

typedef struct MosaicTextCtx {
    FT_Library ft;
    FcConfig *fc;
    hb_buffer_t *hb_buf;
    CachedFont fonts[MOSAIC_MAX_FONTS];
    uint32_t font_count;
} MosaicTextCtx;

static uint64_t make_glyph_key(uint32_t font_id, uint32_t glyph_id, uint32_t px_size) {
    /* 12-bit font_id | 20-bit px_size | 32-bit glyph_id */
    return (((uint64_t)(font_id & 0xFFFu)) << 52)
         | (((uint64_t)(px_size & 0xFFFFFu)) << 32)
         | (uint64_t)glyph_id;
}

static int fc_weight_from_css(uint32_t w) {
    if (w >= 800) return FC_WEIGHT_EXTRABOLD;
    if (w >= 700) return FC_WEIGHT_BOLD;
    if (w >= 600) return FC_WEIGHT_SEMIBOLD;
    if (w >= 500) return FC_WEIGHT_MEDIUM;
    if (w <= 300) return FC_WEIGHT_LIGHT;
    return FC_WEIGHT_REGULAR;
}

uint64_t mosaic_text_create(void) {
    MosaicTextCtx *ctx = (MosaicTextCtx *)calloc(1, sizeof(MosaicTextCtx));
    if (!ctx) return 0;
    if (FT_Init_FreeType(&ctx->ft) != 0) {
        free(ctx);
        return 0;
    }
    ctx->fc = FcInitLoadConfigAndFonts();
    ctx->hb_buf = hb_buffer_create();
    return (uint64_t)(uintptr_t)ctx;
}

void mosaic_text_destroy(uint64_t handle) {
    if (handle == 0) return;
    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    for (uint32_t i = 0; i < ctx->font_count; i++) {
        if (ctx->fonts[i].hb_font) hb_font_destroy(ctx->fonts[i].hb_font);
        if (ctx->fonts[i].ft_face) FT_Done_Face(ctx->fonts[i].ft_face);
    }
    if (ctx->hb_buf) hb_buffer_destroy(ctx->hb_buf);
    if (ctx->fc) FcConfigDestroy(ctx->fc);
    if (ctx->ft) FT_Done_FreeType(ctx->ft);
    free(ctx);
}

static int resolve_font_path(FcConfig *fc, const char *family, uint32_t weight, char *out_path, size_t cap, int *out_index) {
    *out_index = 0;
    if (!fc) return 0;
    FcPattern *pat = FcPatternCreate();
    if (!pat) return 0;
    FcPatternAddString(pat, FC_FAMILY, (const FcChar8 *)(family && family[0] ? family : "sans-serif"));
    FcPatternAddInteger(pat, FC_WEIGHT, fc_weight_from_css(weight));
    FcPatternAddInteger(pat, FC_SLANT, FC_SLANT_ROMAN);
    FcConfigSubstitute(fc, pat, FcMatchPattern);
    FcDefaultSubstitute(pat);

    FcResult res = FcResultNoMatch;
    FcPattern *match = FcFontMatch(fc, pat, &res);
    int ok = 0;
    if (match) {
        FcChar8 *file = NULL;
        int face_idx = 0;
        if (FcPatternGetString(match, FC_FILE, 0, &file) == FcResultMatch && file) {
            strncpy(out_path, (const char *)file, cap - 1);
            out_path[cap - 1] = '\0';
            if (FcPatternGetInteger(match, FC_INDEX, 0, &face_idx) == FcResultMatch) {
                *out_index = face_idx;
            }
            ok = 1;
        }
        FcPatternDestroy(match);
    }
    FcPatternDestroy(pat);
    return ok;
}

uint32_t mosaic_text_resolve_font(uint64_t handle, const char *family, uint32_t weight) {
    if (handle == 0) return 0;
    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    const char *fam = (family && family[0]) ? family : "sans-serif";

    for (uint32_t i = 0; i < ctx->font_count; i++) {
        if (ctx->fonts[i].weight == weight && strcmp(ctx->fonts[i].family, fam) == 0) {
            return i + 1;
        }
    }
    if (ctx->font_count >= MOSAIC_MAX_FONTS) {
        return ctx->font_count > 0 ? 1 : 0;
    }

    char path[1024];
    int face_idx = 0;
    if (!resolve_font_path(ctx->fc, fam, weight, path, sizeof(path), &face_idx)) {
        if (!resolve_font_path(ctx->fc, "DejaVu Sans", weight, path, sizeof(path), &face_idx)) {
            return 0;
        }
    }

    FT_Face face = NULL;
    if (FT_New_Face(ctx->ft, path, face_idx, &face) != 0) {
        return 0;
    }
    FT_Set_Pixel_Sizes(face, 0, 16);
    hb_font_t *hb_font = hb_ft_font_create_referenced(face);
    if (!hb_font) {
        FT_Done_Face(face);
        return 0;
    }

    CachedFont *slot = &ctx->fonts[ctx->font_count];
    strncpy(slot->family, fam, sizeof(slot->family) - 1);
    slot->family[sizeof(slot->family) - 1] = '\0';
    slot->weight = weight;
    slot->ft_face = face;
    slot->hb_font = hb_font;
    slot->current_px_size = 16;
    slot->fallback_count = 0;
    uint32_t primary_id = ctx->font_count + 1;
    ctx->font_count++;

    /* Populate up to MOSAIC_MAX_FALLBACKS distinct fallback faces via FcFontSort. */
    if (ctx->fc) {
        FcPattern *pat = FcPatternCreate();
        if (pat) {
            FcPatternAddString(pat, FC_FAMILY, (const FcChar8 *)fam);
            FcPatternAddInteger(pat, FC_WEIGHT, fc_weight_from_css(weight));
            FcConfigSubstitute(ctx->fc, pat, FcMatchPattern);
            FcDefaultSubstitute(pat);
            FcResult res = FcResultNoMatch;
            FcFontSet *fs = FcFontSort(ctx->fc, pat, FcTrue, NULL, &res);
            if (fs) {
                for (int fi = 0; fi < fs->nfont && slot->fallback_count < MOSAIC_MAX_FALLBACKS && ctx->font_count < MOSAIC_MAX_FONTS; fi++) {
                    FcChar8 *fb_file = NULL;
                    int fb_idx = 0;
                    if (FcPatternGetString(fs->fonts[fi], FC_FILE, 0, &fb_file) != FcResultMatch || !fb_file) continue;
                    if (strcmp((const char *)fb_file, path) == 0) continue;
                    if (FcPatternGetInteger(fs->fonts[fi], FC_INDEX, 0, &fb_idx) != FcResultMatch) fb_idx = 0;
                    FT_Face fb_face = NULL;
                    if (FT_New_Face(ctx->ft, (const char *)fb_file, fb_idx, &fb_face) != 0) continue;
                    FT_Set_Pixel_Sizes(fb_face, 0, 16);
                    hb_font_t *fb_hb = hb_ft_font_create_referenced(fb_face);
                    if (!fb_hb) { FT_Done_Face(fb_face); continue; }
                    CachedFont *fb_slot = &ctx->fonts[ctx->font_count];
                    fb_slot->family[0] = '\0';
                    fb_slot->weight = weight;
                    fb_slot->ft_face = fb_face;
                    fb_slot->hb_font = fb_hb;
                    fb_slot->current_px_size = 16;
                    fb_slot->fallback_count = 0;
                    ctx->font_count++;
                    slot->fallbacks[slot->fallback_count++] = ctx->font_count;
                }
                FcFontSetDestroy(fs);
            }
            FcPatternDestroy(pat);
        }
    }
    return primary_id;
}

static void set_font_px_size(CachedFont *font, uint32_t px_size) {
    if (px_size < 4) px_size = 4;
    if (px_size > 256) px_size = 256;
    if (font->current_px_size == px_size) return;
    FT_Set_Pixel_Sizes(font->ft_face, 0, px_size);
    hb_ft_font_changed(font->hb_font);
    font->current_px_size = px_size;
}

static float measure_segment_px(MosaicTextCtx *ctx, CachedFont *font, const char *seg, uint32_t len) {
    if (len == 0) return 0.0f;
    hb_buffer_reset(ctx->hb_buf);
    hb_buffer_add_utf8(ctx->hb_buf, seg, (int)len, 0, (int)len);
    hb_buffer_guess_segment_properties(ctx->hb_buf);
    hb_shape(font->hb_font, ctx->hb_buf, NULL, 0);
    unsigned int count = 0;
    hb_glyph_position_t *pos = hb_buffer_get_glyph_positions(ctx->hb_buf, &count);
    float w = 0.0f;
    for (unsigned int i = 0; i < count; i++) {
        w += (float)pos[i].x_advance / 64.0f;
    }
    return w;
}

static void emit_line_glyphs(
    MosaicTextCtx *ctx,
    CachedFont *font,
    uint32_t font_id,
    uint32_t px_size,
    float scale,
    float baseline_px,
    const char *line,
    uint32_t len,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    uint32_t *out_count,
    float *out_line_width_logical
) {
    if (len == 0) {
        *out_line_width_logical = 0.0f;
        return;
    }
    hb_buffer_reset(ctx->hb_buf);
    hb_buffer_add_utf8(ctx->hb_buf, line, (int)len, 0, (int)len);
    hb_buffer_guess_segment_properties(ctx->hb_buf);
    hb_shape(font->hb_font, ctx->hb_buf, NULL, 0);

    unsigned int count = 0;
    hb_glyph_info_t *infos = hb_buffer_get_glyph_infos(ctx->hb_buf, &count);
    hb_glyph_position_t *positions = hb_buffer_get_glyph_positions(ctx->hb_buf, &count);

    float pen_x_px = 0.0f;
    for (unsigned int i = 0; i < count; i++) {
        uint32_t gid = infos[i].codepoint;
        uint32_t active_font_id = font_id;
        CachedFont *active_font = font;
        float x_off = (float)positions[i].x_offset / 64.0f;
        float y_off = (float)positions[i].y_offset / 64.0f;
        float x_adv = (float)positions[i].x_advance / 64.0f;

        /* If primary font lacks the glyph (gid == 0), walk Fontconfig fallbacks for the UTF-8 scalar. */
        if (gid == 0 && infos[i].cluster < len && font->fallback_count > 0) {
            const unsigned char *s = (const unsigned char *)(line + infos[i].cluster);
            uint32_t rem = len - infos[i].cluster;
            uint32_t cp = s[0];
            if ((cp & 0xE0) == 0xC0 && rem >= 2) {
                cp = ((cp & 0x1Fu) << 6) | (s[1] & 0x3Fu);
            } else if ((cp & 0xF0) == 0xE0 && rem >= 3) {
                cp = ((cp & 0x0Fu) << 12) | ((s[1] & 0x3Fu) << 6) | (s[2] & 0x3Fu);
            } else if ((cp & 0xF8) == 0xF0 && rem >= 4) {
                cp = ((cp & 0x07u) << 18) | ((s[1] & 0x3Fu) << 12) | ((s[2] & 0x3Fu) << 6) | (s[3] & 0x3Fu);
            }
            for (uint32_t fb_i = 0; fb_i < font->fallback_count; fb_i++) {
                uint32_t fb_id = font->fallbacks[fb_i];
                if (fb_id == 0 || fb_id > ctx->font_count) continue;
                CachedFont *fb = &ctx->fonts[fb_id - 1];
                FT_UInt fb_gid = FT_Get_Char_Index(fb->ft_face, cp);
                if (fb_gid != 0) {
                    set_font_px_size(fb, px_size);
                    gid = (uint32_t)fb_gid;
                    active_font_id = fb_id;
                    active_font = fb;
                    if (FT_Load_Glyph(fb->ft_face, gid, FT_LOAD_DEFAULT) == 0) {
                        x_adv = (float)fb->ft_face->glyph->advance.x / 64.0f;
                    }
                    break;
                }
            }
        }

        if (FT_Load_Glyph(active_font->ft_face, gid, FT_LOAD_DEFAULT) == 0) {
            FT_GlyphSlot slot = active_font->ft_face->glyph;
            /* Use rendered metrics so bitmap width/height and bearings are exact. */
            if (slot->format != FT_GLYPH_FORMAT_BITMAP) {
                FT_Render_Glyph(slot, FT_RENDER_MODE_NORMAL);
            }
            uint32_t bw = slot->bitmap.width;
            uint32_t bh = slot->bitmap.rows;
            if (bw > 0 && bh > 0) {
                float gx_px = roundf(pen_x_px + x_off) + (float)slot->bitmap_left;
                float gy_px = roundf(baseline_px - y_off) - (float)slot->bitmap_top;
                if (out_glyphs && *out_count < out_cap) {
                    MosaicShapedGlyph *g = &out_glyphs[*out_count];
                    g->key = make_glyph_key(active_font_id, gid, px_size);
                    g->x = gx_px / scale;
                    g->y = gy_px / scale;
                    g->width = (float)bw / scale;
                    g->height = (float)bh / scale;
                    g->font_id = active_font_id;
                    g->glyph_id = gid;
                    g->px_size = px_size;
                    g->_pad = 0;
                }
                (*out_count)++;
            }
        }
        pen_x_px += x_adv;
    }
    *out_line_width_logical = pen_x_px / scale;
}

void mosaic_text_shape(
    uint64_t handle,
    uint32_t font_id,
    const char *text,
    uint32_t text_len,
    float font_size,
    float line_height,
    float scale,
    float max_width,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    MosaicTextMetrics *out_metrics
) {
    if (!out_metrics) return;
    memset(out_metrics, 0, sizeof(*out_metrics));
    if (handle == 0 || font_id == 0 || !text) return;

    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    if (font_id > ctx->font_count) return;
    CachedFont *font = &ctx->fonts[font_id - 1];

    if (scale <= 0.0f) scale = 1.0f;
    if (font_size <= 0.0f) font_size = 14.0f;
    if (line_height <= 0.0f) line_height = 1.35f;

    uint32_t px_size = (uint32_t)roundf(font_size * scale);
    if (px_size < 6) px_size = 6;
    set_font_px_size(font, px_size);

    float ascender_px = (float)(font->ft_face->size->metrics.ascender) / 64.0f;
    float line_step_px = roundf(font_size * line_height * scale);
    if (line_step_px < (float)px_size) line_step_px = (float)px_size;
    float max_w_px = (max_width > 0.0f) ? (max_width * scale) : 0.0f;

    uint32_t glyph_count = 0;
    uint32_t line_count = 0;
    float max_line_w = 0.0f;

    uint32_t pos = 0;
    while (pos <= text_len) {
        /* Split explicit hard lines on '\n'. */
        uint32_t hard_end = pos;
        while (hard_end < text_len && text[hard_end] != '\n') {
            hard_end++;
        }

        if (hard_end == pos) {
            line_count++;
        } else if (max_w_px <= 0.0f) {
            float baseline = roundf((float)line_count * line_step_px + ascender_px);
            float lw = 0.0f;
            emit_line_glyphs(
                ctx, font, font_id, px_size, scale, baseline,
                text + pos, hard_end - pos,
                out_glyphs, out_cap, &glyph_count, &lw
            );
            if (lw > max_line_w) max_line_w = lw;
            line_count++;
        } else {
            /* Greedy word wrap within max_w_px. */
            uint32_t seg_start = pos;
            while (seg_start < hard_end) {
                uint32_t seg_end = seg_start;
                uint32_t last_fit = seg_start;
                while (seg_end < hard_end) {
                    uint32_t next_word = seg_end;
                    while (next_word < hard_end && text[next_word] == ' ') next_word++;
                    while (next_word < hard_end && text[next_word] != ' ') next_word++;
                    float w = measure_segment_px(ctx, font, text + seg_start, next_word - seg_start);
                    if (w <= max_w_px || last_fit == seg_start) {
                        last_fit = next_word;
                        seg_end = next_word;
                        if (w > max_w_px) break;
                    } else {
                        break;
                    }
                }
                uint32_t trim_end = last_fit;
                while (trim_end > seg_start && text[trim_end - 1] == ' ') trim_end--;
                float baseline = roundf((float)line_count * line_step_px + ascender_px);
                float lw = 0.0f;
                emit_line_glyphs(
                    ctx, font, font_id, px_size, scale, baseline,
                    text + seg_start, trim_end - seg_start,
                    out_glyphs, out_cap, &glyph_count, &lw
                );
                if (lw > max_line_w) max_line_w = lw;
                line_count++;
                seg_start = last_fit;
                while (seg_start < hard_end && text[seg_start] == ' ') seg_start++;
            }
        }

        if (hard_end >= text_len) break;
        pos = hard_end + 1;
    }

    if (line_count == 0) line_count = 1;
    out_metrics->width = max_line_w;
    out_metrics->height = ((float)line_count * line_step_px) / scale;
    out_metrics->glyph_count = glyph_count;
    out_metrics->line_count = line_count;
}

void mosaic_text_rasterize(
    uint64_t handle,
    uint32_t font_id,
    uint32_t glyph_id,
    uint32_t px_size,
    uint8_t *buf,
    uint32_t buf_cap,
    MosaicGlyphBitmapInfo *out_info
) {
    if (!out_info) return;
    memset(out_info, 0, sizeof(*out_info));
    if (handle == 0 || font_id == 0) return;

    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    if (font_id > ctx->font_count) return;
    CachedFont *font = &ctx->fonts[font_id - 1];
    set_font_px_size(font, px_size);

    if (FT_Load_Glyph(font->ft_face, glyph_id, FT_LOAD_RENDER | FT_LOAD_TARGET_NORMAL) != 0) {
        return;
    }
    FT_Bitmap *bm = &font->ft_face->glyph->bitmap;
    uint32_t w = bm->width;
    uint32_t h = bm->rows;
    uint32_t bytes = w * h;
    out_info->width = w;
    out_info->height = h;
    out_info->byte_len = bytes;
    if (w == 0 || h == 0) {
        out_info->ok = 1;
        return;
    }
    if (!buf || buf_cap < bytes) {
        out_info->ok = 0;
        return;
    }
    int pitch = bm->pitch;
    for (uint32_t row = 0; row < h; row++) {
        const uint8_t *src = (pitch >= 0)
            ? (bm->buffer + (size_t)row * (size_t)pitch)
            : (bm->buffer + (size_t)(h - 1 - row) * (size_t)(-pitch));
        memcpy(buf + (size_t)row * (size_t)w, src, w);
    }
    out_info->ok = 1;
}
