#ifndef MOSAIC_TEXT_H
#define MOSAIC_TEXT_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct MosaicShapedGlyph {
    uint64_t key;
    float x;
    float y;
    float width;
    float height;
    uint32_t font_id;
    uint32_t glyph_id;
    uint32_t px_size;
    uint32_t _pad;
} MosaicShapedGlyph;

typedef struct MosaicTextMetrics {
    float width;
    float height;
    float ascent;
    float descent;
    float line_step;
    uint32_t glyph_count;
    uint32_t line_count;
    union { uint32_t fragment_count; uint32_t _pad; };
} MosaicTextMetrics;

typedef struct MosaicGlyphBitmapInfo {
    uint32_t width;
    uint32_t height;
    uint32_t byte_len;
    uint32_t ok;
} MosaicGlyphBitmapInfo;

uint64_t mosaic_text_create(void);
/* Disable system font discovery. Registered fonts and the built-in sans remain available. */
uint64_t mosaic_text_create_embedded(void);
void mosaic_text_destroy(uint64_t handle);

/* Resolves and caches a registered, system or built-in face; returns 1-based font_id or 0. */
uint32_t mosaic_text_resolve_font(uint64_t handle, const char *family, uint32_t weight);
uint32_t mosaic_text_resolve_font_ex(uint64_t handle, const char *family, uint32_t weight, uint32_t italic);

/* Registers an in-memory TTF/OTF font face (`FT_New_Memory_Face`) under (family, weight, italic).
 * Copies `bytes` internally so caller may release its buffer immediately. Returns 1-based font_id or 0. */
uint32_t mosaic_text_load_font_bytes(
    uint64_t handle,
    const char *family,
    uint32_t weight,
    uint32_t italic,
    const uint8_t *bytes,
    uint32_t byte_len
);

/* Shapes UTF-8 text (with optional word wrapping if max_width > 0).
 * Writes up to `out_cap` glyphs into `out_glyphs` and always fills `out_metrics`. */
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
);

/* Extended shaping with letter_spacing (logical px), align (0=Left,1=Center,2=Right),
 * overflow (0=Clip,1=Ellipsis), and max_lines (0=unlimited). */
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
);

/* Editing geometry indexed by transformed UTF-8 byte offset, including the
 * terminal caret. Flags: 1 = cluster start, 2 = RTL, 4 = hard line break.
 * Repeated bytes inside a cluster carry its trailing caret. */
typedef struct MosaicTextCell {
    float start_x;
    float end_x;
    uint32_t line;
    uint32_t flags;
} MosaicTextCell;

/* Spans are contiguous UTF-8 byte ranges with exclusive ends. A grapheme
 * crossing a style boundary inherits the style of its first scalar. */
typedef struct MosaicTextSpan {
    uint32_t end, font_id;
    float size, line_height, spacing, pad_x, pad_y;
} MosaicTextSpan;

typedef struct MosaicParagraphOpts {
    float scale, max_width;
    uint32_t align, overflow, max_lines, emit_glyphs;
} MosaicParagraphOpts;

/* One contiguous visual piece of a style span on a line. Positions and
 * glyph rects are paragraph-local logical pixels, excluding chip padding. */
typedef struct MosaicLineFragment {
    uint32_t line, span, first_glyph, glyph_count;
    float x, y, width, height, ascent;
} MosaicLineFragment;

typedef MosaicTextMetrics MosaicParagraphMetrics;

/* Counts are independent of capacities. For editing supply len + 1 cells.
 * Clear emit_glyphs for measurement and editing to skip FreeType rendering. */
void mosaic_text_shape_paragraph(
    uint64_t handle, const char *text, uint32_t len,
    const MosaicTextSpan *spans, uint32_t n, const MosaicParagraphOpts *opts,
    MosaicShapedGlyph *glyphs, uint32_t glyph_cap,
    MosaicTextCell *cells, uint32_t cell_cap,
    MosaicLineFragment *fragments, uint32_t fragment_cap,
    MosaicParagraphMetrics *out
);

/* Composite into a zeroed width * height A8 mask and return tight x/y/w/h. */
void mosaic_text_raster_mask(uint64_t handle, const MosaicShapedGlyph *glyphs, uint32_t count,
                             uint32_t width, uint32_t height, uint8_t *alpha, uint32_t ink[4]);

void mosaic_text_rasterize_key(uint64_t handle, uint64_t key, uint8_t *buf,
                               uint32_t cap, MosaicGlyphBitmapInfo *out);

/* Uses the same line breaking, HarfBuzz advances and alignment as shape_ex.
 * Supply text_len + 1 cells. No bitmap rasterization is performed. */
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
);

/* Rasterizes a glyph into 8-bit grayscale coverage pixels.
 * Pass buf=NULL / buf_cap=0 to query required byte_len first. */
void mosaic_text_rasterize(
    uint64_t handle,
    uint32_t font_id,
    uint32_t glyph_id,
    uint32_t px_size,
    uint8_t *buf,
    uint32_t buf_cap,
    MosaicGlyphBitmapInfo *out_info
);

#ifdef __cplusplus
}
#endif

#endif /* MOSAIC_TEXT_H */
