#ifndef MOSAIC_TEXT_INTERNAL_H
#define MOSAIC_TEXT_INTERNAL_H

#include "mosaic_text.h"
#include <ft2build.h>
#include FT_FREETYPE_H
#include <harfbuzz/hb-ft.h>
#include <fontconfig/fontconfig.h>

typedef struct Face {
    uint32_t id, weight, italic;
    char *family, *path;
    int index, variable;
    uint8_t *bytes;
    uint32_t byte_len, px;
    FT_Face ft;
    hb_font_t *hb;
    FcFontSet *fallbacks;
} Face;

typedef struct Request {
    char *family;
    uint32_t weight, italic, id;
} Request;

typedef struct MosaicTextCtx {
    FT_Library ft;
    FcConfig *fc;
    hb_buffer_t *buffer;
    Face **faces;
    uint32_t count, capacity;
    Request *requests;
    uint32_t request_count, request_capacity;
} MosaicTextCtx;

Face *mosaic_text_cluster_face(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count);
int mosaic_text_set_size(Face *face, uint32_t px);
FT_GlyphSlot mosaic_text_load_glyph(Face *face, uint32_t glyph, uint32_t sub_x);

#endif
