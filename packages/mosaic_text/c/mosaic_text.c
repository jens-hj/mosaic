#include "mosaic_text.h"

#include <ft2build.h>
#include FT_FREETYPE_H
#include <freetype/ftmm.h>
#include <harfbuzz/hb.h>
#include <harfbuzz/hb-ft.h>
#include <fontconfig/fontconfig.h>

#include <math.h>
#include <stdlib.h>
#include <string.h>

#define MOSAIC_MAX_FONTS 256
#define MOSAIC_MAX_FALLBACKS 8

typedef struct CachedFont {
    char family[128];
    uint32_t weight;
    uint32_t italic;
    FT_Face ft_face;
    hb_font_t *hb_font;
    uint8_t *mem_buf;
    uint32_t mem_len;
    int has_weight_axis;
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

static uint64_t make_glyph_key(uint32_t font_id, uint32_t glyph_id, uint32_t px_size, uint32_t sub_x) {
    /* 10-bit font_id | 2-bit sub_x (0.25px bins) | 20-bit px_size | 32-bit glyph_id */
    return (((uint64_t)(font_id & 0x3FFu)) << 54)
         | (((uint64_t)(sub_x & 0x3u)) << 52)
         | (((uint64_t)(px_size & 0xFFFFFu)) << 32)
         | (uint64_t)glyph_id;
}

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
    /* Intermediate weights can borrow the same embedded font bytes. */
    for (uint32_t i = 0; i < ctx->font_count; i++) {
        free(ctx->fonts[i].mem_buf);
    }
    if (ctx->hb_buf) hb_buffer_destroy(ctx->hb_buf);
    if (ctx->fc) FcConfigDestroy(ctx->fc);
    if (ctx->ft) FT_Done_FreeType(ctx->ft);
    free(ctx);
}

static int resolve_font_path(FcConfig *fc, const char *family, uint32_t weight, uint32_t italic, char *out_path, size_t cap, int *out_index) {
    *out_index = 0;
    if (!fc) return 0;
    FcPattern *pat = FcPatternCreate();
    if (!pat) return 0;
    FcPatternAddString(pat, FC_FAMILY, (const FcChar8 *)(family && family[0] ? family : "sans-serif"));
    FcPatternAddInteger(pat, FC_WEIGHT, fc_weight_from_css(weight));
    FcPatternAddInteger(pat, FC_SLANT, italic ? FC_SLANT_ITALIC : FC_SLANT_ROMAN);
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

static uint32_t cache_memory_face(MosaicTextCtx *ctx, const char *fam, uint32_t weight,
                                  uint32_t it, const uint8_t *bytes, uint32_t byte_len) {
    FT_Face face = NULL;
    if (FT_New_Memory_Face(ctx->ft, bytes, (FT_Long)byte_len, 0, &face) != 0) {
        return 0;
    }
    FT_Set_Pixel_Sizes(face, 0, 16);
    hb_font_t *hb_font = hb_ft_font_create_referenced(face);
    if (!hb_font) {
        FT_Done_Face(face);
        return 0;
    }
    hb_ft_font_set_load_flags(hb_font, FT_LOAD_TARGET_LIGHT);

    CachedFont *slot = &ctx->fonts[ctx->font_count];
    memset(slot, 0, sizeof(*slot));
    strncpy(slot->family, fam, sizeof(slot->family) - 1);
    slot->family[sizeof(slot->family) - 1] = '\0';
    slot->weight = weight;
    slot->italic = it;
    slot->ft_face = face;
    slot->hb_font = hb_font;
    slot->has_weight_axis = set_weight(ctx->ft, face, hb_font, weight);
    slot->current_px_size = 16;
    slot->fallback_count = 0;
    ctx->font_count++;
    return ctx->font_count;
}

uint32_t mosaic_text_resolve_font(uint64_t handle, const char *family, uint32_t weight) {
    return mosaic_text_resolve_font_ex(handle, family, weight, 0);
}

uint32_t mosaic_text_resolve_font_ex(uint64_t handle, const char *family, uint32_t weight, uint32_t italic) {
    if (handle == 0) return 0;
    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    const char *fam = (family && family[0]) ? family : "sans-serif";
    uint32_t it = italic ? 1u : 0u;

    for (uint32_t i = 0; i < ctx->font_count; i++) {
        if (ctx->fonts[i].weight == weight && ctx->fonts[i].italic == it && strcmp(ctx->fonts[i].family, fam) == 0) {
            return i + 1;
        }
    }
    if (ctx->font_count >= MOSAIC_MAX_FONTS) {
        return ctx->font_count > 0 ? 1 : 0;
    }

    /* A variable face registered once also supplies intermediate weights. */
    for (uint32_t i = 0; i < ctx->font_count; ++i) {
        CachedFont *src = &ctx->fonts[i];
        if (src->mem_buf && src->has_weight_axis && src->italic == it && !strcmp(src->family, fam)) {
            return cache_memory_face(ctx, fam, weight, it, src->mem_buf, src->mem_len);
        }
    }

    char path[1024];
    int face_idx = 0;
    if (!resolve_font_path(ctx->fc, fam, weight, it, path, sizeof(path), &face_idx)) {
        if (!resolve_font_path(ctx->fc, "DejaVu Sans", weight, it, path, sizeof(path), &face_idx)) {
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
    hb_ft_font_set_load_flags(hb_font, FT_LOAD_TARGET_LIGHT);

    CachedFont *slot = &ctx->fonts[ctx->font_count];
    strncpy(slot->family, fam, sizeof(slot->family) - 1);
    slot->family[sizeof(slot->family) - 1] = '\0';
    slot->weight = weight;
    slot->italic = it;
    slot->ft_face = face;
    slot->hb_font = hb_font;
    slot->has_weight_axis = set_weight(ctx->ft, face, hb_font, weight);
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
            FcPatternAddInteger(pat, FC_SLANT, it ? FC_SLANT_ITALIC : FC_SLANT_ROMAN);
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
                    hb_ft_font_set_load_flags(fb_hb, FT_LOAD_TARGET_LIGHT);
                    CachedFont *fb_slot = &ctx->fonts[ctx->font_count];
                    fb_slot->family[0] = '\0';
                    fb_slot->weight = weight;
                    fb_slot->italic = it;
                    fb_slot->ft_face = fb_face;
                    fb_slot->hb_font = fb_hb;
                    fb_slot->has_weight_axis = set_weight(ctx->ft, fb_face, fb_hb, weight);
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

uint32_t mosaic_text_load_font_bytes(
    uint64_t handle,
    const char *family,
    uint32_t weight,
    uint32_t italic,
    const uint8_t *bytes,
    uint32_t byte_len
) {
    if (handle == 0 || !bytes || byte_len == 0) return 0;
    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    if (ctx->font_count >= MOSAIC_MAX_FONTS) return 0;
    const char *fam = (family && family[0]) ? family : "custom";
    uint32_t it = italic ? 1u : 0u;

    uint8_t *copy = (uint8_t *)malloc(byte_len);
    if (!copy) return 0;
    memcpy(copy, bytes, byte_len);

    uint32_t id = cache_memory_face(ctx, fam, weight, it, copy, byte_len);
    if (!id) {
        free(copy);
        return 0;
    }
    ctx->fonts[id - 1].mem_buf = copy;
    ctx->fonts[id - 1].mem_len = byte_len;
    return id;
}

static void set_font_px_size(CachedFont *font, uint32_t px_size) {
    if (px_size < 4) px_size = 4;
    if (px_size > 256) px_size = 256;
    if (font->current_px_size == px_size) return;
    FT_Set_Pixel_Sizes(font->ft_face, 0, px_size);
    hb_ft_font_changed(font->hb_font);
    font->current_px_size = px_size;
}

static hb_direction_t detect_bidi_direction(const char *s, uint32_t len) {
    uint32_t i = 0;
    while (i < len) {
        unsigned char b0 = (unsigned char)s[i];
        uint32_t cp = b0;
        uint32_t adv = 1;
        if ((b0 & 0x80u) == 0) {
            cp = b0;
        } else if ((b0 & 0xE0u) == 0xC0u && i + 1 < len) {
            cp = ((uint32_t)(b0 & 0x1Fu) << 6) | ((unsigned char)s[i + 1] & 0x3Fu);
            adv = 2;
        } else if ((b0 & 0xF0u) == 0xE0u && i + 2 < len) {
            cp = ((uint32_t)(b0 & 0x0Fu) << 12)
               | (((uint32_t)((unsigned char)s[i + 1] & 0x3Fu)) << 6)
               | ((unsigned char)s[i + 2] & 0x3Fu);
            adv = 3;
        } else if ((b0 & 0xF8u) == 0xF0u && i + 3 < len) {
            cp = ((uint32_t)(b0 & 0x07u) << 18)
               | (((uint32_t)((unsigned char)s[i + 1] & 0x3Fu)) << 12)
               | (((uint32_t)((unsigned char)s[i + 2] & 0x3Fu)) << 6)
               | ((unsigned char)s[i + 3] & 0x3Fu);
            adv = 4;
        }
        /* Strong RTL scripts: Hebrew, Arabic, Syriac, Thaana, Arabic Presentation Forms. */
        if ((cp >= 0x0590u && cp <= 0x07BFu) ||
            (cp >= 0x08A0u && cp <= 0x08FFu) ||
            (cp >= 0xFB1Du && cp <= 0xFDFFu) ||
            (cp >= 0xFE70u && cp <= 0xFEFFu)) {
            return HB_DIRECTION_RTL;
        }
        /* Strong LTR scripts (ASCII letters, Latin Extended, Greek, Cyrillic). */
        if ((cp >= 'A' && cp <= 'Z') || (cp >= 'a' && cp <= 'z') ||
            (cp >= 0x00C0u && cp <= 0x052Fu)) {
            return HB_DIRECTION_LTR;
        }
        i += adv;
    }
    return HB_DIRECTION_LTR;
}

static float measure_segment_px(MosaicTextCtx *ctx, CachedFont *font, uint32_t px_size, const char *seg, uint32_t len, float spacing_px) {
    if (len == 0) return 0.0f;
    hb_buffer_reset(ctx->hb_buf);
    hb_buffer_add_utf8(ctx->hb_buf, seg, (int)len, 0, (int)len);
    hb_buffer_guess_segment_properties(ctx->hb_buf);
    if (detect_bidi_direction(seg, len) == HB_DIRECTION_RTL) {
        hb_buffer_set_direction(ctx->hb_buf, HB_DIRECTION_RTL);
    }
    hb_shape(font->hb_font, ctx->hb_buf, NULL, 0);
    unsigned int count = 0;
    hb_glyph_info_t *infos = hb_buffer_get_glyph_infos(ctx->hb_buf, &count);
    hb_glyph_position_t *pos = hb_buffer_get_glyph_positions(ctx->hb_buf, &count);
    float w = 0.0f;
    for (unsigned int i = 0; i < count; i++) {
        float x_adv = (float)pos[i].x_advance / 64.0f;
        if (infos[i].codepoint == 0 && infos[i].cluster < len && font->fallback_count > 0) {
            const unsigned char *s = (const unsigned char *)(seg + infos[i].cluster);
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
                    if (FT_Load_Glyph(fb->ft_face, fb_gid, FT_LOAD_TARGET_LIGHT) == 0) {
                        x_adv = (float)fb->ft_face->glyph->advance.x / 64.0f;
                    }
                    break;
                }
            }
        }
        w += x_adv;
        if (i + 1 < count) w += spacing_px;
    }
    return w;
}

static void emit_line_glyphs(
    MosaicTextCtx *ctx,
    CachedFont *font,
    uint32_t font_id,
    uint32_t px_size,
    float scale,
    float spacing_px,
    float baseline_px,
    const char *line,
    uint32_t len,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    uint32_t *out_count,
    float *out_line_width_logical,
    MosaicTextCell *cells,
    uint32_t source_len
) {
    if (len == 0) {
        *out_line_width_logical = 0.0f;
        return;
    }
    hb_buffer_reset(ctx->hb_buf);
    hb_buffer_add_utf8(ctx->hb_buf, line, (int)len, 0, (int)len);
    hb_buffer_guess_segment_properties(ctx->hb_buf);
    if (detect_bidi_direction(line, len) == HB_DIRECTION_RTL) {
        hb_buffer_set_direction(ctx->hb_buf, HB_DIRECTION_RTL);
    }
    hb_shape(font->hb_font, ctx->hb_buf, NULL, 0);

    unsigned int count = 0;
    hb_glyph_info_t *infos = hb_buffer_get_glyph_infos(ctx->hb_buf, &count);
    hb_glyph_position_t *positions = hb_buffer_get_glyph_positions(ctx->hb_buf, &count);

    float pen_x_px = 0.0f;
    const int rtl = hb_buffer_get_direction(ctx->hb_buf) == HB_DIRECTION_RTL;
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
                    if (FT_Load_Glyph(fb->ft_face, gid, FT_LOAD_TARGET_LIGHT) == 0) {
                        x_adv = (float)fb->ft_face->glyph->advance.x / 64.0f;
                    }
                    break;
                }
            }
        }

        float next_x_px = pen_x_px + x_adv;
        if (i + 1 < count) next_x_px += spacing_px;
        if (cells) {
            uint32_t cluster = infos[i].cluster;
            if (cluster < source_len) {
                MosaicTextCell *cell = &cells[cluster];
                if (!cell->flags) {
                    cell->flags = rtl ? 3u : 1u;
                    if (rtl) cell->end_x = pen_x_px / scale;
                    else cell->start_x = pen_x_px / scale;
                }
                if (rtl) cell->start_x = next_x_px / scale;
                else cell->end_x = next_x_px / scale;
            }
            pen_x_px = next_x_px;
            continue;
        }

        /* 4-bin horizontal subpixel positioning (0.00, 0.25, 0.50, 0.75 px) so glyph kerning
         * stays even across fractional advances instead of jittering by +/-1 full pixel. */
        float raw_x = pen_x_px + x_off;
        float floor_x = floorf(raw_x);
        uint32_t sub_x = (uint32_t)floorf((raw_x - floor_x) * 4.0f + 0.5f);
        if (sub_x >= 4u) {
            sub_x = 0u;
            floor_x += 1.0f;
        }
        FT_Vector sub_delta = { (FT_Pos)(sub_x * 16u), 0 };
        FT_Set_Transform(active_font->ft_face, NULL, &sub_delta);
        int loaded = FT_Load_Glyph(active_font->ft_face, gid, FT_LOAD_RENDER | FT_LOAD_TARGET_LIGHT);
        FT_Set_Transform(active_font->ft_face, NULL, NULL);
        if (loaded == 0) {
            FT_GlyphSlot slot = active_font->ft_face->glyph;
            uint32_t bw = slot->bitmap.width;
            uint32_t bh = slot->bitmap.rows;
            if (bw > 0 && bh > 0) {
                float gx_px = floor_x + (float)slot->bitmap_left;
                float gy_px = roundf(baseline_px - y_off) - (float)slot->bitmap_top;
                if (out_glyphs && *out_count < out_cap) {
                    MosaicShapedGlyph *g = &out_glyphs[*out_count];
                    g->key = make_glyph_key(active_font_id, gid, px_size, sub_x);
                    g->x = gx_px / scale;
                    g->y = gy_px / scale;
                    g->width = (float)bw / scale;
                    g->height = (float)bh / scale;
                    g->font_id = active_font_id;
                    g->glyph_id = gid;
                    g->px_size = (sub_x << 16) | (px_size & 0xFFFFu);
                    g->_pad = 0;
                }
                (*out_count)++;
            }
        }
        pen_x_px = next_x_px;
    }
    *out_line_width_logical = pen_x_px / scale;
}

typedef struct LineSpanInfo {
    uint32_t glyph_start;
    uint32_t glyph_end;
    float width_logical;
    uint32_t byte_start;
    uint32_t byte_end;
} LineSpanInfo;

static void emit_ellipsized_line(
    MosaicTextCtx *ctx,
    CachedFont *font,
    uint32_t font_id,
    uint32_t px_size,
    float scale,
    float spacing_px,
    float baseline_px,
    const char *seg,
    uint32_t len,
    float max_w_px,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    uint32_t *out_count,
    float *out_lw,
    MosaicTextCell *cells
) {
    const char *ell = "...";
    float ell_w = measure_segment_px(ctx, font, px_size, ell, 3, spacing_px);
    uint32_t cut = len;
    while (cut > 0) {
        float w = measure_segment_px(ctx, font, px_size, seg, cut, spacing_px);
        if (w + ell_w <= max_w_px) break;
        /* Back up one UTF-8 scalar boundary. */
        cut--;
        while (cut > 0 && (((unsigned char)seg[cut] & 0xC0u) == 0x80u)) cut--;
    }
    while (cut > 0 && seg[cut - 1] == ' ') cut--;
    char stack_buf[512];
    char *tmp = (cut + 4 <= sizeof(stack_buf)) ? stack_buf : (char *)malloc(cut + 4);
    if (!tmp) {
        emit_line_glyphs(ctx, font, font_id, px_size, scale, spacing_px, baseline_px,
                         seg, cut, out_glyphs, out_cap, out_count, out_lw, cells, cut);
        return;
    }
    if (cut > 0) memcpy(tmp, seg, cut);
    memcpy(tmp + cut, ell, 3);
    tmp[cut + 3] = '\0';
    emit_line_glyphs(ctx, font, font_id, px_size, scale, spacing_px, baseline_px,
                     tmp, cut + 3, out_glyphs, out_cap, out_count, out_lw, cells, cut);
    if (tmp != stack_buf) free(tmp);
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
    mosaic_text_shape_ex(
        handle, font_id, text, text_len, font_size, line_height,
        0.0f, 0u, 0u, 0u, scale, max_width, out_glyphs, out_cap, out_metrics
    );
}

static void shape_impl(
    uint64_t handle,
    uint32_t font_id,
    const char *text,
    uint32_t text_len,
    float font_size,
    float line_height,
    float letter_spacing,
    uint32_t align,
    uint32_t overflow,
    uint32_t max_lines,
    float scale,
    float max_width,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    MosaicTextMetrics *out_metrics,
    MosaicTextCell *cells
) {
    if (!out_metrics) return;
    memset(out_metrics, 0, sizeof(*out_metrics));
    if (handle == 0 || font_id == 0 || !text) return;

    MosaicTextCtx *ctx = (MosaicTextCtx *)(uintptr_t)handle;
    if (font_id > ctx->font_count) return;
    CachedFont *font = &ctx->fonts[font_id - 1];

    if (scale <= 0.0f) scale = 1.0f;
    if (font_size <= 0.0f) font_size = 14.0f;
    if (line_height <= 0.0f) line_height = 1.3f;

    uint32_t px_size = (uint32_t)roundf(font_size * scale);
    if (px_size < 6) px_size = 6;
    set_font_px_size(font, px_size);

    /* `size->metrics` rounds the ascender up and the descender down to whole pixels, which pushes
     * small labels off center. Scale the design-unit metrics instead. */
    float ascender_px, descender_px;
    if (font->ft_face->units_per_EM) {
        float px_per_unit = (font_size * scale) / (float)font->ft_face->units_per_EM;
        ascender_px = (float)font->ft_face->ascender * px_per_unit;
        descender_px = (float)-font->ft_face->descender * px_per_unit;
    } else {
        ascender_px = (float)font->ft_face->size->metrics.ascender / 64.0f;
        descender_px = (float)-font->ft_face->size->metrics.descender / 64.0f;
    }
    float line_step_px = roundf(font_size * line_height * scale);
    if (line_step_px < (float)px_size) line_step_px = (float)px_size;
    /* Split the leading evenly above and below the glyphs (CSS half-leading). It is negative when
     * the line is shorter than the font, and must stay so to keep the glyphs centered. */
    float line_ascent_px = (line_step_px + ascender_px - descender_px) * 0.5f;
    float max_w_px = (max_width > 0.0f) ? (max_width * scale) : 0.0f;
    float spacing_px = letter_spacing * scale;

    uint32_t glyph_count = 0;
    uint32_t line_count = 0;
    float max_line_w = 0.0f;
    LineSpanInfo stack_spans[256];
    LineSpanInfo *line_spans = stack_spans;
    uint32_t span_cap = 256;
    uint32_t span_count = 0;

    uint32_t pos = 0;
    uint32_t covered = 0;
    while (pos <= text_len && (!max_lines || line_count < max_lines)) {
        uint32_t hard_end = pos;
        while (hard_end < text_len && text[hard_end] != '\n') hard_end++;

        do {
            uint32_t start = pos, end = hard_end;
            int ellipsis = 0;
            if (max_w_px > 0 && start < hard_end) {
                int last = max_lines && line_count + 1 == max_lines;
                if (last && overflow == 1u &&
                    measure_segment_px(ctx, font, px_size, text + start, hard_end - start, spacing_px) > max_w_px) {
                    ellipsis = 1;
                } else {
                    end = start;
                    while (end < hard_end) {
                        uint32_t next = end;
                        while (next < hard_end && text[next] == ' ') next++;
                        while (next < hard_end && text[next] != ' ') next++;
                        float w = measure_segment_px(ctx, font, px_size, text + start, next - start, spacing_px);
                        if (w > max_w_px && end > start) break;
                        end = next;
                        if (w > max_w_px) break;
                    }
                }
            }
            pos = end;
            while (pos < hard_end && text[pos] == ' ') pos++;
            if (max_w_px > 0 && !ellipsis) {
                while (end > start && text[end - 1] == ' ') end--;
                ellipsis = overflow == 1u && pos == hard_end &&
                    measure_segment_px(ctx, font, px_size, text + start, end - start, spacing_px) > max_w_px;
            }
            float baseline = roundf((float)line_count * line_step_px + line_ascent_px);
            uint32_t g0 = glyph_count;
            float lw = 0.0f;
            MosaicTextCell *dst = cells ? cells + start : NULL;
            if (ellipsis) {
                emit_ellipsized_line(ctx, font, font_id, px_size, scale, spacing_px, baseline,
                                     text + start, end - start, max_w_px,
                                     out_glyphs, out_cap, &glyph_count, &lw, dst);
            } else {
                emit_line_glyphs(ctx, font, font_id, px_size, scale, spacing_px, baseline,
                                 text + start, end - start, out_glyphs, out_cap, &glyph_count, &lw,
                                 dst, end - start);
            }

            /* Include hidden soft-wrap spaces in the preceding line, and keep
             * a separate caret on each side of an explicit newline. */
            uint32_t limit = pos + (pos == hard_end);
            if (cells) {
                covered = limit;
                float trailing = 0.0f;
                uint32_t direction = 0;
                for (uint32_t j = start; j < limit; ++j) {
                    MosaicTextCell *cell = &cells[j];
                    cell->line = line_count;
                    if (cell->flags) {
                        trailing = cell->end_x;
                        direction = cell->flags & 2u;
                    } else {
                        cell->start_x = cell->end_x = trailing;
                        cell->flags = direction;
                    }
                    if (j == hard_end && j < text_len) cell->flags |= 4u;
                }
            }
            if (align && (out_glyphs || cells)) {
                if (span_count >= span_cap) {
                    uint32_t ncap = span_cap * 2;
                    LineSpanInfo *grown = malloc((size_t)ncap * sizeof(*grown));
                    if (grown) {
                        memcpy(grown, line_spans, span_count * sizeof(*grown));
                        if (line_spans != stack_spans) free(line_spans);
                        line_spans = grown;
                        span_cap = ncap;
                    }
                }
                if (span_count < span_cap)
                    line_spans[span_count++] = (LineSpanInfo){ g0, glyph_count, lw, start, limit };
            }
            if (lw > max_line_w) max_line_w = lw;
            line_count++;
        } while (pos < hard_end && (!max_lines || line_count < max_lines));

        if (hard_end == text_len || pos < hard_end) break;
        pos = hard_end + 1;
    }

    float box_w = max_width > 0.0f ? max_width : max_line_w;
    for (uint32_t si = 0; si < span_count; si++) {
        LineSpanInfo span = line_spans[si];
        float dx = (box_w - span.width_logical) * (align == 1u ? 0.5f : 1.0f);
        dx = roundf(dx * scale) / scale;
        if (cells) {
            for (uint32_t j = span.byte_start; j < span.byte_end; ++j) {
                cells[j].start_x += dx;
                cells[j].end_x += dx;
            }
        } else {
            for (uint32_t gi = span.glyph_start; gi < span.glyph_end && gi < out_cap; ++gi)
                out_glyphs[gi].x += dx;
        }
    }
    if (cells && covered && covered <= text_len) {
        MosaicTextCell last = cells[covered - 1];
        last.start_x = last.end_x;
        last.flags &= 2u;
        for (uint32_t j = covered; j <= text_len; ++j) cells[j] = last;
    }

    if (line_spans != stack_spans) free(line_spans);
    if (line_count == 0) line_count = 1;
    out_metrics->width = max_line_w;
    out_metrics->height = ((float)line_count * line_step_px) / scale;
    out_metrics->ascent = line_ascent_px / scale;
    out_metrics->descent = descender_px / scale;
    out_metrics->line_step = line_step_px / scale;
    out_metrics->glyph_count = glyph_count;
    out_metrics->line_count = line_count;
}

void mosaic_text_shape_ex(
    uint64_t handle,
    uint32_t font_id,
    const char *text,
    uint32_t text_len,
    float font_size,
    float line_height,
    float letter_spacing,
    uint32_t align,
    uint32_t overflow,
    uint32_t max_lines,
    float scale,
    float max_width,
    MosaicShapedGlyph *out_glyphs,
    uint32_t out_cap,
    MosaicTextMetrics *out_metrics
) {
    shape_impl(handle, font_id, text, text_len, font_size, line_height, letter_spacing,
               align, overflow, max_lines, scale, max_width, out_glyphs, out_cap, out_metrics, NULL);
}

void mosaic_text_shape_cells(
    uint64_t handle,
    uint32_t font_id,
    const char *text,
    uint32_t text_len,
    float font_size,
    float line_height,
    float letter_spacing,
    uint32_t align,
    uint32_t overflow,
    uint32_t max_lines,
    float scale,
    float max_width,
    MosaicTextCell *out_cells,
    uint32_t out_cap,
    MosaicTextMetrics *out_metrics
) {
    if (!out_cells || out_cap <= text_len) {
        if (out_metrics) memset(out_metrics, 0, sizeof(*out_metrics));
        return;
    }
    memset(out_cells, 0, ((size_t)text_len + 1) * sizeof(*out_cells));
    shape_impl(handle, font_id, text, text_len, font_size, line_height, letter_spacing,
               align, overflow, max_lines, scale, max_width, NULL, 0, out_metrics, out_cells);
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
    uint32_t sub_x = (px_size >> 16) & 3u;
    uint32_t real_px = px_size & 0xFFFFu;
    set_font_px_size(font, real_px);

    FT_Vector sub_delta = { (FT_Pos)(sub_x * 16u), 0 };
    FT_Set_Transform(font->ft_face, NULL, &sub_delta);
    int rc = FT_Load_Glyph(font->ft_face, glyph_id, FT_LOAD_RENDER | FT_LOAD_TARGET_LIGHT);
    FT_Set_Transform(font->ft_face, NULL, NULL);
    if (rc != 0) {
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
