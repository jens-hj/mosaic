// Exercise the same CoreText cascade, HarfBuzz shaping and FreeType loading as the probe.
#include "text_internal.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    uint64_t handle = mosaic_text_create();
    MosaicTextCtx *ctx = (void *)(uintptr_t)handle;
    uint32_t base = mosaic_text_resolve_font(handle, "Helvetica", 400);
    assert(base && ctx->faces[base - 1]->cascade_base);
    const char *samples[] = {"日本語", "العربية", "🌍"};
    for (unsigned i = 0; i < 3; i++) {
        MosaicShapedGlyph glyphs[32];
        MosaicTextMetrics metrics;
        mosaic_text_shape(handle, base, samples[i], strlen(samples[i]), 32, 0, 1, 0, glyphs, 32, &metrics);
        assert(metrics.glyph_count > 0 && metrics.glyph_count <= 32);
        for (unsigned j = 0; j < metrics.glyph_count; j++) {
            MosaicShapedGlyph g = glyphs[j];
            assert(g.glyph_id && g.font_id && g.font_id != base);
            Face *face = ctx->faces[g.font_id - 1];
            assert(face->path);
            FT_GlyphSlot slot = mosaic_text_load_glyph(face, g.glyph_id, 0);
            assert(slot && slot->bitmap.buffer && slot->bitmap.width && slot->bitmap.rows);
            if (i == 2) assert(slot->bitmap.pixel_mode == FT_PIXEL_MODE_BGRA);
        }
        printf("ok CoreText %s via %s\n", samples[i], ctx->faces[glyphs[0].font_id - 1]->ft->family_name);
    }
    mosaic_text_destroy(handle);
}
