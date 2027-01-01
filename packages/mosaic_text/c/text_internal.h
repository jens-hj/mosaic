#ifndef MOSAIC_TEXT_INTERNAL_H
#define MOSAIC_TEXT_INTERNAL_H

#include "mosaic_text.h"
#include <ft2build.h>
#include FT_FREETYPE_H
#include <harfbuzz/hb-ft.h>

#if defined(__linux__) && !defined(__ANDROID__)
#define MOSAIC_USE_FONTCONFIG 1
#include <fontconfig/fontconfig.h>
#elif defined(__APPLE__) && __has_include(<CoreText/CoreText.h>)
#define MOSAIC_USE_CORETEXT 1
#include <CoreFoundation/CoreFoundation.h>
#include <CoreText/CoreText.h>
#if TARGET_OS_IOS
#define MOSAIC_IOS_FONTS 1
#include <harfbuzz/hb-coretext.h>
#endif
#endif

#ifdef _WIN32
#include <string.h>
#define strdup _strdup
#endif

typedef struct Face {
    uint32_t id, weight, italic;
    char *family, *path;
    int index, variable;
    uint8_t *bytes;
    uint32_t byte_len, px;
    FT_Face ft;
    hb_font_t *hb;
#ifdef MOSAIC_USE_FONTCONFIG
    FcFontSet *fallbacks;
#elif defined(MOSAIC_USE_CORETEXT)
    CTFontRef cascade_base;
#ifdef MOSAIC_IOS_FONTS
    CTFontRef native, sized;
#endif
#endif
} Face;

typedef struct Request {
    char *family;
    uint32_t weight, italic, id;
} Request;

typedef struct MosaicTextCtx {
    FT_Library ft;
#ifdef MOSAIC_USE_FONTCONFIG
    FcConfig *fc;
#elif defined(__ANDROID__) || defined(_WIN32)
    uint64_t missing_files;
#endif
    int system_fonts;
    Face *embedded;
    hb_buffer_t *buffer;
    Face **faces;
    uint32_t count, capacity;
    Request *requests;
    uint32_t request_count, request_capacity;
} MosaicTextCtx;

Face *mosaic_text_file_face(MosaicTextCtx *ctx, const char *path, int index, const char *family,
                            uint32_t weight, uint32_t italic);
Face *mosaic_text_system_face(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic);
Face *mosaic_text_system_fallback(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count);
int mosaic_text_covers(FT_Face ft, const uint32_t *chars, uint32_t count);
Face *mosaic_text_cluster_face(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count);
int mosaic_text_set_size(Face *face, uint32_t px);
FT_GlyphSlot mosaic_text_load_glyph(Face *face, uint32_t glyph, uint32_t sub_x);

typedef struct GlyphBounds {
    int left, top;
    uint32_t width, height;
} GlyphBounds;

GlyphBounds mosaic_text_glyph_bounds(Face *face, uint32_t glyph, uint32_t sub_x);
#ifdef MOSAIC_IOS_FONTS
int mosaic_text_native_covers(hb_font_t *font, const uint32_t *chars, uint32_t count);
Face *mosaic_text_native_fallback(MosaicTextCtx *ctx, CTFontRef font, const uint32_t *chars, uint32_t count);
#endif

#endif
